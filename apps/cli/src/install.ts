// kuriko install: puts Kuriko in the company's own cloud: Google Cloud with Google Workspace here,
// Azure (install-azure.ts) and AWS (install-aws.ts) in their own files. Installs Kuriko
// runs for a customer, in its own cloud, are kuriko managed (managed.ts), which shares provision().
// Written for someone doing it for the first time: every step it can't do itself is explained in
// full, then checked. Safe to re-run: each step notices what's already there, so a failed run
// picks up where it stopped.
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { findInstallDir, installsRoot, listInstallDirs, shortPath } from "./installs.ts";
import { ensureUpToDate, offerCommit } from "./gitops.ts";
import { DEFAULT_CLIENTS, KNOWN_CLIENTS } from "@kuriko/access";
import { POLICY_FILE, applyInitialPolicy, readPolicyFile } from "./policy.ts";
import { renderGroups, workspaceGroups } from "./groups.ts";
import { chooseWarehouse, type Warehouse } from "./warehouse.ts";
import { chooseInstallsFolder } from "./where.ts";
import { STATUS_TEXT, inspectAll, requireStateSignIn } from "./status.ts";
import {
  APIS, BOOTSTRAP, DB_INSTANCE, DEFAULT_REGION, IDP_SECRET, KMS, freeInstanceName, instanceNameTaken, stillPropagating, isClientId, isEmail, isProjectId, isRegion,
  matchGroups, nextInstanceName, renderImports, renderMain, suggestGroups, urls, SERVICE_ACCOUNTS, type Answers, type ServiceAccountKey,
} from "./config.ts";
import { CommandError, has, run } from "./exec.ts";
import {
  ANSWERS, applySettled, buildImages, loadAnswers, ensureEventsAgent, ensureRoleDatabaseUrls, requireTerraform, prepareOwnerSecrets, storeOwnerSecrets, ensureReleaseAccess, inState, job, save, topUpToolAddresses, useReleaseImages, versionTag, writeMain, writeVars,
} from "./steps.ts";
import { RELEASE } from "./release.ts";
import { installHosted } from "./hosted.ts";
import { installAzure } from "./install-azure.ts";
import { installAws } from "./install-aws.ts";
import * as gcp from "./gcp.ts";
import { ask, askSecret, bold, choose, confirm, select, selectMany, dim, done, elapsed, manual, say, setBackground, spinning, step, warn } from "./ui.ts";


export async function install(opts: { dir?: string; allowDirty?: boolean }) {
  say(`${bold("Kuriko install")}

This puts Kuriko in your own cloud. Your people sign in with the accounts they already have.

First a few questions; nothing is created until you've seen the plan and said yes. Then it takes
about 30 minutes, mostly waiting for the database. A few steps happen in your providers' admin
pages; this explains each one and checks it before moving on. If anything fails, run it again:
it picks up where it stopped.`);

  // ------------------------------------------------------------ where it runs
  // Managed by Kuriko (hosted.ts) is closed: shown greyed out, so anyone looking for it sees that it's gone.
  let where = "gcp";
  if (!opts.dir) {
    say("");
    where = await select("Where should Kuriko run?", [
      { label: "Your Google Cloud", value: "gcp", hint: "in a project of yours" },
      { label: "Your Azure", value: "azure", hint: "in a subscription of yours, signing in with Entra ID" },
      { label: "Your AWS", value: "aws", hint: "in an account of yours, signing in with Okta, Entra or another OIDC provider" },
      { label: "Managed by Kuriko", value: "managed", hint: "no longer available", disabled: true },
    ]);
    if (where === "managed") return installHosted();
  }

  // ------------------------------------------------------------ which install
  // First time here: ask where the installs folder goes (ideally the team's Terraform repo).
  const installs = installsRoot() ?? (await chooseInstallsFolder());
  await ensureUpToDate(installs);
  let dir = opts.dir ? findInstallDir(opts.dir) : await pickInstall();
  let a: Answers | null = dir && existsSync(join(dir, ANSWERS)) ? JSON.parse(readFileSync(join(dir, ANSWERS), "utf8")) : null;
  // An Azure install signs in with Entra ID, so there's nothing more to ask here.
  if (a?.host === "azure" || (!a && where === "azure")) return installAzure(installs, dir, a ? loadAnswers(dir!, { azure: true }) : null);
  // So does an AWS install, with the company's own OIDC provider: its questions are its own.
  if (a?.host === "aws" || (!a && where === "aws")) return installAws(installs, dir, a ? loadAnswers(dir!, { aws: true }) : null);

  // ------------------------------------------------------------ where, and how people sign in
  if (!a) {
    say("");
    await select("Where do your people sign in?", [
      { label: "Google Workspace", value: "google-workspace" },
      { label: "Okta", value: "okta", hint: "coming soon", disabled: true },
      { label: "Microsoft Entra ID", value: "entra", hint: "coming soon", disabled: true },
      { label: "Another OIDC or SAML provider", value: "other", hint: "coming soon", disabled: true },
    ]);
  }

  await checkMachine();
  const admin = await gcp.account();
  if (!admin) throw new Error("gcloud isn't signed in. Run: gcloud auth login");
  const domain = admin.split("@")[1] ?? "";
  if (/^(gmail|googlemail)\.com$/.test(domain))
    throw new Error(`gcloud is signed in as ${admin}. Sign in with your Google Workspace admin account instead: gcloud auth login`);
  await gcp.requireSignIn();
  done(`Signed in to Google Cloud as ${admin}`);

  let number: string;
  if (a) {
    // ---------------------------------------------------------- continuing
    step(`Continuing the install in ${a.project}`);
    const p = await gcp.project(a.project);
    if (!p || p.state !== "ACTIVE") throw new Error(`Project ${a.project} isn't available (deleted, or your account can't see it).`);
    number = p.number;
    done(`Project ${a.project} ${dim(`(${dir})`)}`);
  } else {
    // ---------------------------------------------------------- the project, as answers only
    step("Your Google Cloud project");
    say("  Kuriko should have a project to itself, so its permissions don't mix with anything else.");
    const fresh = await select("New project or existing?", [
      { label: "Create a new project", value: true, hint: "recommended" },
      { label: "Use an existing, empty project", value: false },
    ]);
    let id = "";
    let org: { id: string; name: string } | null = null;
    if (fresh) {
      const orgs = await spinning("Finding your organization", () => gcp.organizations());
      if (!orgs.length) throw new Error(`${admin} can't see any Google Cloud organization. Projects for Kuriko should live in your Workspace's organization.`);
      org = await choose("Organization:", orgs.map((o) => ({ label: o.name, value: o, hint: o.id })));
      id = await askUntil("Project ID (can't be changed later):", `kuriko-${randomInt(1000, 10000)}`, isProjectId,
        "6–30 characters, starting with a letter: lowercase letters, digits and hyphens.");
    } else {
      for (;;) {
        id = await ask("Project ID:");
        if (await spinning("Looking it up", () => gcp.project(id))) break;
        say(`  Can't find ${id}, or ${admin} can't see it.`);
      }
    }
    let billing: { id: string; name: string } | null = null;
    if (fresh || !(await spinning("Checking billing", () => gcp.billingEnabled(id)))) {
      const accounts = await spinning("Finding billing accounts", () => gcp.billingAccounts());
      if (!accounts.length) throw new Error("No open billing account. Create one at https://console.cloud.google.com/billing, then run this again.");
      billing = await choose("Billing account:", accounts.map((b) => ({ label: b.name, value: b, hint: b.id })));
      // Google limits how many projects one billing account can have linked at once, and doesn't
      // say what the limit is (new accounts often have 5). Say so before anything is created.
      const linked = await spinning("Checking the billing account has room", () => gcp.linkedProjects(billing!.id));
      if (linked && linked.length >= 5) {
        warn(`${billing.name} already has ${linked.length} projects linked (${linked.join(", ")}). New billing accounts are often limited to 5.`);
        say(dim("   If linking fails, unlink a project you don't use (gcloud billing projects unlink <project>), or ask Google"));
        say(dim("   for more: https://support.google.com/code/contact/billing_quota_increase"));
        if (!(await confirm("   Try anyway?", false))) {
          say("Nothing was created.");
          return;
        }
      }
    }
    const region = await chooseRegion();

    // ---------------------------------------------------------- the plan
    step("The plan");
    const row = (k: string, v: string) => say(`  ${dim(k.padEnd(10))}${v}`);
    row("Runs in", `Google Cloud · ${fresh ? `new project ${bold(id)}${org ? ` in ${org.name}` : ""}` : `existing project ${bold(id)}`} · ${region}`);
    if (billing) row("Billing", `${billing.name} ${dim(billing.id)}`);
    row("Sign-in", `Google Workspace · people at ${bold(domain)}`);
    row("Admins", `kuriko-admins@${domain}`);
    row("Builders", `kuriko-builders@${domain}`);
    row("Cost", "about $10–15 a month, almost all of it the database; the rest scales to zero when idle");
    say("");
    if (!(await confirm("Start?", true))) {
      say("Nothing was created.");
      return;
    }

    // ---------------------------------------------------------- first changes
    if (fresh) {
      for (;;) {
        try {
          await spinning(`Creating project ${id}`, () => gcp.createProject(id, org!.id));
          break;
        } catch (e) {
          if (!(e instanceof CommandError && /already (in use|exists)/i.test(e.stderr))) throw e;
          say(`  ${id} is taken (project IDs are unique across all of Google Cloud).`);
          id = await askUntil("Another project ID:", undefined, isProjectId, "6–30 characters, starting with a letter: lowercase letters, digits and hyphens.");
        }
      }
      done(`Created project ${id}`);
    }
    if (billing) {
      try {
        await spinning("Linking billing", () => gcp.linkBilling(id, billing!.id));
      } catch (e) {
        if (!gcp.isBillingQuota(e)) throw e;
        throw new Error(
          `${billing.name} is at Google's limit of linked projects, so billing couldn't be linked to ${id}.\n` +
            `  Free a slot (gcloud billing projects unlink <a project you don't use>) or ask Google for more:\n` +
            `  https://support.google.com/code/contact/billing_quota_increase\n` +
            `  Then run kuriko install again and choose "Use an existing, empty project": ${id}${fresh ? " (already created, so no new project is made)" : ""}.`,
        );
      }
      done("Billing linked");
    }
    number = (await gcp.project(id))!.number;
    a = {
      host: "gcp",
      sso: "google-workspace",
      project: id,
      region,
      domain,
      adminEmail: admin,
      adminsGroup: `kuriko-admins@${domain}`,
      buildersGroup: `kuriko-builders@${domain}`,
      dbInstanceName: "",
    };
    dir = join(installs, id);
    mkdirSync(dir, { recursive: true });
    save(dir, a);
  }
  await provision(dir!, a, number, { allowDirty: opts.allowDirty }, SELF_HOSTED);
}

type Urls = ReturnType<typeof urls>;

/**
 * The steps that differ between an install in the company's own cloud and one Kuriko runs for them
 * (managed.ts): how people sign in, where groups come from, and what's said at the end. Everything
 * else (the project's services, database, secrets, images and policy) is the same: provision().
 */
export interface Setup {
  /** The IdP's client: its ID in the answers, its secret in Secret Manager (IDP_SECRET). */
  signIn(dir: string, a: Answers, u: Urls): Promise<void>;
  /** The admins and builders groups chosen and ready, and Kuriko able to read membership if it needs to. */
  people(dir: string, a: Answers, u: Urls): Promise<void>;
  /** The warehouse for a new policy.yaml. */
  warehouse(a: Answers): Promise<Warehouse>;
  /** The company's other groups, as comments for a new policy.yaml ("" if they can't be listed). */
  groupComments(a: Answers): Promise<string>;
  /** After the policy is applied: checks that people will get their roles when they sign in. */
  verify(a: Answers, u: Urls): Promise<void>;
  /** The closing summary. */
  finish(dir: string, a: Answers, u: Urls, info: { bucket: string; version: string }): Promise<void>;
}

/** Tools install needs on this machine; development builds also need git and Docker. */
export async function checkMachine() {
  step("Checking this machine");
  for (const [cmd, why, arg] of [
    ["gcloud", "Google Cloud's CLI: https://cloud.google.com/sdk/docs/install", "--version"],
    ["terraform", "creates the cloud resources: https://developer.hashicorp.com/terraform/install", "-version"],
  ] as const)
    if (!(await has(cmd, arg))) throw new Error(`${cmd} isn't installed (${why}).`);
  await requireTerraform();
  // From a checkout (development), images are built here, and the version is the commit.
  if (!RELEASE) {
    if (!(await has("git", "--version"))) throw new Error("git isn't installed (it identifies the Kuriko version).");
    try {
      await run("docker", ["info", "--format", "{{.ServerVersion}}"]);
    } catch {
      throw new Error("Docker isn't running. Start Docker Desktop (it builds Kuriko's images), then run this again.");
    }
  }
}

/**
 * Everything after the project exists: its services, Terraform, the database (in the background),
 * images, sign-in and groups (from `setup`), secrets, the schema and the first policy. Safe to re-run.
 */
export async function provision(installDir: string, a: Answers, number: string, opts: { allowDirty?: boolean; unattended?: boolean }, setup: Setup) {
  const u = urls(a, number);

  // ------------------------------------------------------------ cloud basics
  step("Turning on the Google Cloud services Kuriko uses");
  await spinning("Enabling APIs", () => gcp.enableApis(a.project, APIS));
  await ensureEventsAgent(a);
  done("Cloud Run, Cloud SQL, Secret Manager, KMS, Artifact Registry, Cloud Build, Pub/Sub, IAM, Cloud Identity");

  step("Somewhere to keep Kuriko's Terraform state");
  const bucket = `${a.project}-tfstate`;
  const made = await spinning("Creating the state bucket", () => gcp.ensureBucket(bucket, a.project, a.region));
  done(`gs://${bucket} ${dim(`(${made}; versioned, private)`)}`);

  const instances = await gcp.sqlInstances(a.project);
  if (!a.dbInstanceName) {
    a.dbInstanceName = freeInstanceName(instances.map((i) => i.name));
    save(installDir, a);
  }
  const version = await versionTag(opts.allowDirty);
  if (RELEASE) {
    step(`Kuriko ${version}`);
    useReleaseImages(await ensureReleaseAccess(a, version));
    save(installDir, a);
  }
  // Each tool gets its own address from this pool; upgrades top it up.
  if (await topUpToolAddresses(a, { fresh: true })) save(installDir, a); // no tools hold one before the install finishes
  writeMain(installDir, a);
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false"], { cwd: installDir }));
  const adopt: Parameters<typeof renderImports>[1] = {};
  const writeImports = () => writeFileSync(join(installDir, "imports.tf"), renderImports(a, adopt));
  if (!(await inState(installDir, "module.kuriko.google_kms_key_ring.kuriko"))) {
    Object.assign(adopt, await gcp.kmsLeftovers(a.project, a.region, KMS.ring, KMS.key));
    if (adopt.ring) done("Found a KMS key from an earlier install; this one will reuse it");
  }
  // Service accounts left by an earlier install (or a run stopped before Terraform recorded them).
  const tracked = (await run("terraform", ["state", "list"], { cwd: installDir }).catch(() => "")).split("\n");
  const untracked = (Object.keys(SERVICE_ACCOUNTS) as ServiceAccountKey[]).filter((k) => !tracked.includes(`module.kuriko.google_service_account.${k}`));
  if (untracked.length) {
    const found = await spinning("Looking for service accounts from an earlier install", () => gcp.existingServiceAccounts(a.project, untracked.map((k) => SERVICE_ACCOUNTS[k])));
    adopt.accounts = untracked.filter((k) => found.includes(SERVICE_ACCOUNTS[k]));
    if (adopt.accounts.length) done(`Found ${found.join(", ")} from an earlier install; this one takes ${found.length === 1 ? "it" : "them"} over`);
  }
  writeImports();
  done(`Install config in ${installDir}`);

  // ------------------------------------------------------------ accounts and image registry
  step("Kuriko's service accounts and image registry");
  writeVars(installDir, a, version);
  await spinning("Creating service accounts and the image registry", () => applySettled(installDir, "bootstrap", BOOTSTRAP));
  done("kuriko-web, kuriko-gateway and kuriko-tools service accounts; image registry");

  // ------------------------------------------------------------ the database, in the background
  // Cloud SQL takes 10–15 minutes to create. Nothing between here and the final apply uses
  // Terraform (images, and the steps in the IdP's and Google's pages), so it runs alongside them.
  step("Kuriko's database");
  const db = { started: Date.now(), state: "creating" as "creating" | "ready" | "failed", note: "" };
  let dbDone: Promise<unknown> = Promise.resolve();
  if (await inState(installDir, DB_INSTANCE)) {
    db.state = "ready";
    done(`Database ${a.dbInstanceName} ${dim("(already created)")}`);
  } else {
    const leftover = instances.find((i) => i.name === a.dbInstanceName && i.kuriko);
    if (leftover) {
      // An earlier run started creating it and was stopped before Terraform recorded it.
      adopt.sqlInstance = leftover.name;
      writeImports();
      done(`Found database ${leftover.name} from an earlier run; picking it up`);
    } else {
      say("  Cloud SQL takes 10–15 minutes to create, so it starts now and carries on while you do the next steps.");
      say(`  It's most of Kuriko's cost: about $10–15 a month. The rest scales to zero when nobody's using it.`);
      if (!opts.unattended && !(await confirm("  Start creating it?", true))) throw new Error("Stopped before creating the database. Run install again to continue.");
    }
    dbDone = createDatabase(installDir, a, version, db).then(
      () => (db.state = "ready"),
      (e: unknown) => {
        db.state = "failed";
        return e;
      },
    );
    setBackground(() =>
      db.state === "creating" ? `database: ${db.note || "creating"} (${elapsed(db.started)})` : db.state === "ready" ? "database: ready" : "database: failed",
    );
    done("Started; it'll be ready in about 10–15 minutes");
  }

  // ------------------------------------------------------------ images
  if (!RELEASE) {
    step(`Kuriko's images (version ${version})`);
    say(dim("  Built from this checkout (development). Released versions pull Kuriko's published images instead."));
    await buildImages(a.region, u.registry, version);
  }

  // ------------------------------------------------------------ sign-in, groups, AI apps, warehouse
  await setup.signIn(installDir, a, u);
  await setup.people(installDir, a, u);
  if (!a.clients) {
    a.clients = await chooseClients(installDir);
    save(installDir, a);
  }
  // Only for a new policy.yaml: one that exists (an earlier run, or edited by hand) already says.
  if (!a.warehouse && !existsSync(join(installDir, POLICY_FILE))) {
    a.warehouse = await setup.warehouse(a);
    save(installDir, a);
  }

  // ------------------------------------------------------------ everything else
  step("Creating Kuriko");
  const failed = await spinning("Waiting for the database", () => dbDone);
  setBackground(null);
  if (db.state === "failed") throw failed;
  done(`Database ${a.dbInstanceName} ${dim(`(${elapsed(db.started)} in all)`)}`);
  // Sign-in may have changed what the config says (a managed install's issuer is only known then).
  writeMain(installDir, a);
  writeVars(installDir, a, version);
  // Before Terraform, which reads them by name: Kuriko's own secrets and the gateway's database
  // sign-in, made here and kept in Secret Manager, never in Terraform state.
  const owner = await prepareOwnerSecrets(a);
  if (owner.pending.length) save(installDir, a);
  await storeOwnerSecrets(a, owner);
  await ensureRoleDatabaseUrls(a);
  await spinning("Creating Kuriko's secrets, key and services", () => applySettled(installDir, "install", null));
  // Everything adopted is now in state; the imports have done their job.
  for (const k of Object.keys(adopt) as (keyof typeof adopt)[]) delete adopt[k];
  writeImports();
  done("Kuriko's secrets, key and services");

  step("Setting up Kuriko's database");
  await job(a, "kuriko-migrate", undefined, "Database schema");
  // A new policy.yaml lists the company's groups (as comments), to name in access later.
  const groupList = existsSync(join(installDir, POLICY_FILE)) ? "" : await setup.groupComments(a);
  await applyInitialPolicy(a, installDir, groupList);

  await setup.verify(a, u);
  await setup.finish(installDir, a, u, { bucket, version });
}

/** Install in the company's own Google Cloud, signing in with their Google Workspace. */
const SELF_HOSTED: Setup = {
  signIn: (dir, a, u) => googleSignIn(dir, a, u, "internal"),
  async people(dir, a, u) {
    if (!a.groupsChosen) {
      // Installs from before this was asked already have their groups.
      const before = await Promise.all([a.adminsGroup, a.buildersGroup].map((g) => gcp.groupStatus(a.project, g, a.adminEmail).catch(() => null)));
      if (!before.every((g) => g?.exists)) await chooseGroups(a);
      a.groupsChosen = true;
      save(dir, a);
    }
    await readyGroups(a);
    // Groups Reader takes a while to take effect, so it's set up now and checked at the end.
    manual("Let Kuriko see group membership (Groups Reader role, in the Google Admin console)", groupsReaderSteps(u));
    await ask("   Press Enter when you've assigned it.");
  },
  warehouse: (a) => chooseWarehouse(a),
  async groupComments(a) {
    const found = await spinning("Reading your Workspace's groups for policy.yaml", () => workspaceGroups(a));
    return found ? renderGroups(found, a) : "";
  },
  verify: (a, u) => checkGroupsReader(a, u, "your"),
  async finish(installDir, a, u, { bucket, version }) {
    say(`
${bold("Kuriko is installed.")}

  Sign in:      ${bold(u.web)}
  MCP server:   ${bold(u.mcp)}
${connectLines(a.clients ?? DEFAULT_CLIENTS, u.mcp)}

To let someone build: add them to ${a.buildersGroup} and send them the MCP server address.
${a.warehouse && a.warehouse.kind !== "none" ? `Your ${a.warehouse.kind === "bigquery" ? "BigQuery datasets are" : "Snowflake database is"} connected; nobody can read ${a.warehouse.kind === "bigquery" && a.warehouse.datasets.length > 1 ? "them" : "it"} until you grant a group
access in ${a.project}/${POLICY_FILE} (there's an example in it).
` : ""}Data sources, who may use them, and which AI apps can connect go in ${a.project}/${POLICY_FILE};
apply with kuriko policy apply.
Their first sign-in is their setup; they never need Google Cloud access.

Install config: ${shortPath(installDir)} ${dim("(no secrets in it; state is in gs://" + bucket + ")")}`);
    await offerCommit([installDir], `Install ${a.project} (Kuriko ${version})`);
  },
};

/**
 * Sign-in with Google: an OAuth client in the install's project, made in Google's console (there's no
 * API for it). `internal` when the project is in the company's own organization (only its people can
 * sign in); `external` for a project Kuriko runs, where Kuriko's email-domain check keeps everyone
 * else out. Only openid, email and profile are asked for, so an external app needs no Google review.
 */
export async function googleSignIn(installDir: string, a: Answers, u: Urls, audience: "internal" | "external") {
  manual("Let people sign in with Google (an OAuth app, in Google Cloud)", [
    "Kuriko signs people in with their Google accounts. Google needs an OAuth app in this project for that.",
    "",
    `1. Open ${bold(u.newClient)}`,
    `   If Google first asks you to set up the app (${bold("Get started")}): App name ${bold("Kuriko")}, support email: you,`,
    audience === "internal"
      ? `   Audience: ${bold("Internal")} (only people in ${a.domain} can sign in), contact email: you. Agree, ${bold("Create")},`
      : `   Audience: ${bold("External")} (the project isn't in ${a.domain}'s organization; Kuriko only lets ${a.domain} in), contact email: you. Agree, ${bold("Create")},`,
    `   then open the link again. If it goes straight to a form for a new client, skip this.`,
    ...(audience === "external"
      ? [`   Then under ${bold("Audience")}, ${bold("Publish app")} (In production): it asks only for name and email, so Google needn't review it.`]
      : []),
    "",
    `2. Application type: ${bold("Web application")}. Name: ${bold("Kuriko")}.`,
    `   Under Authorized redirect URIs, ${bold("Add URI")} and paste exactly:`,
    `   ${bold(u.redirect)}`,
    `   Then ${bold("Create")}. A dialog shows the Client ID and Client secret: keep it open.`,
  ]);
  for (;;) {
    const clientId = await askUntil("\n   Client ID:", a.idpClientId, isClientId, "It looks like 1234567890-abc123.apps.googleusercontent.com.");
    if (await storeClientSecret(installDir, a, clientId, (secret) => gcp.oauthClientWorks(clientId, secret, u.redirect))) break;
  }
}

/**
 * Saves the client ID and puts its secret in Secret Manager, after the IdP has accepted the pair
 * (`check`: true, false, or null when it can't tell). False when they should be typed again.
 */
export async function storeClientSecret(installDir: string, a: Answers, clientId: string, check: (secret: string) => Promise<boolean | null>): Promise<boolean> {
  const changed = clientId !== a.idpClientId;
  a.idpClientId = clientId;
  save(installDir, a);
  const stored = await gcp.secretHasVersion(a.project, IDP_SECRET);
  if (stored && !changed && !(await confirm(`   A client secret is already in Secret Manager (${IDP_SECRET}). Replace it?`))) {
    done("Keeping the stored client secret");
    return true;
  }
  say(dim(`   The secret goes straight into Secret Manager as ${IDP_SECRET}. It isn't shown or saved anywhere else.`));
  const secret = await askSecret("   Client secret (hidden as you type or paste):");
  if (!secret) return false;
  const works = await spinning("Checking them with the sign-in provider", () => check(secret));
  if (works === false) {
    warn("The sign-in provider doesn't accept that client ID and secret together. Copy both again from the same app.");
    return false;
  }
  await spinning("Storing the secret", () => gcp.storeSecret(a.project, IDP_SECRET, secret));
  done(`Client secret stored in Secret Manager${works ? ", and the sign-in provider accepts it" : ""}`);
  return true;
}

/** How a Workspace admin lets kuriko-web read group membership. */
export function groupsReaderSteps(u: Pick<Urls, "webServiceAccount">): string[] {
  return [
    "Google doesn't tell apps which groups someone is in when they sign in, so Kuriko asks Google",
    "directly. It needs the Groups Reader admin role for that: it can read group membership and nothing else.",
    "",
    `1. Open ${bold("https://admin.google.com/ac/roles")} and click ${bold("Groups Reader")}.`,
    `2. Open ${bold("Admins")} (or "Assign role"), then ${bold("Assign service accounts")}.`,
    `3. Paste ${bold(u.webServiceAccount)}, click ${bold("Add")}, then ${bold("Assign role")}.`,
    "",
    "It can take a few minutes to take effect. Kuriko checks it at the end.",
  ];
}

/** Checks, as kuriko-web in the cloud, that it sees the first admin in the admins group (Groups Reader). */
export async function checkGroupsReader(a: Answers, u: Urls, whose: string, onWait?: () => void) {
  step("Checking Kuriko can see group membership");
  for (;;) {
    const r = await spinning("Checking as kuriko-web, in the cloud", () =>
      gcp.runJob(a.project, a.region, "kuriko-migrate", ["scripts/admin.ts", "check-groups", a.adminEmail, a.adminsGroup]),
    );
    if (r.code === 0) {
      done(`Kuriko sees ${a.adminEmail} in ${a.adminsGroup}`);
      break;
    }
    for (const l of r.logs.slice(-3)) say(dim(`   ${l.trim()}`));
    if (r.code === 3) warn(`Kuriko can read groups, but doesn't see ${a.adminEmail} in ${a.adminsGroup}.`);
    else warn(`Kuriko can't read ${whose} group membership yet. Check ${u.webServiceAccount} has Groups Reader (above); it can take a few minutes.`);
    onWait?.();
    await ask("   Press Enter to check again.");
  }
}

/** The two groups exist (created now if the admin says so) and the admin is in the admins group. */
export async function readyGroups(a: Answers) {
  manual("Decide who runs Kuriko (Google Groups)", [
    "Kuriko gives roles by Google Group, so access is managed where you already manage people:",
    `  ${bold(a.adminsGroup)}    Admin: manages who can use which data, sees the audit log.`,
    `  ${bold(a.buildersGroup)}  Builder: builds tools.`,
    `  Everyone else in ${a.domain} can sign in and use tools shared with them. Groups inside these groups count too.`,
  ]);
  const groupStatus = () =>
    spinning("Looking for the groups", () =>
      Promise.all([gcp.groupStatus(a.project, a.adminsGroup, a.adminEmail), gcp.groupStatus(a.project, a.buildersGroup, a.adminEmail)]),
    );
  let [admins, builders] = await groupStatus();
  const missing = [!admins.exists && a.adminsGroup, !builders.exists && a.buildersGroup].filter((g): g is string => !!g);
  let created = false;
  if (missing.length && (await confirm(`\n   Create ${missing.join(" and ")} now${!admins.exists ? `, with you in ${a.adminsGroup}` : ""}?`, true))) {
    const orgs = await gcp.organizations();
    const customerId = (orgs.find((o) => o.name === a.domain) ?? orgs[0])?.customerId;
    if (!customerId) throw new Error("Couldn't find your Workspace's customer ID to create the groups. Create them in the Admin console instead.");
    for (const [email, name, description, owner] of [
      [a.adminsGroup, "Kuriko admins", "Kuriko Admin role: manages who can use which data, sees the audit log.", true],
      [a.buildersGroup, "Kuriko builders", "Kuriko Builder role: builds tools on Kuriko.", false],
    ] as const) {
      if (!missing.includes(email)) continue;
      await spinning(`Creating ${email}`, () => gcp.createGroup(a.project, { customerId, email, name, description, owner }));
      done(`Created ${email}${owner ? " (you're its owner)" : ""}`);
    }
    created = true;
    if (!builders.exists) {
      const others = (await ask(`   Who should build? Their ${a.domain} emails, comma-separated (Enter to add people later):`))
        .split(/[\s,]+/)
        .filter(Boolean);
      for (const email of others) {
        if (!isEmail(email)) {
          warn(`Skipped ${email}: not an email address.`);
          continue;
        }
        try {
          await spinning(`Adding ${email}`, () => gcp.addMember(a.project, a.buildersGroup, email));
          done(`Added ${email} to ${a.buildersGroup}`);
        } catch (e) {
          warn(`Couldn't add ${email}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  } else if (missing.length) {
    manual("Create the groups in the Google Admin console", [
      `${bold("https://admin.google.com/ac/groups")} → ${bold("Create group")}, once for each group email above.`,
      `Under access settings choose ${bold("Restricted")} (only members see the member list) and no external members.`,
      `Add yourself to ${a.adminsGroup}, and the people who'll build to ${a.buildersGroup}.`,
    ]);
  }
  for (let tries = 0; ; tries++) {
    if (tries) [admins, builders] = await groupStatus();
    if (admins.exists && builders.exists && admins.isMember) {
      done(`${a.adminsGroup} (you're in it) and ${a.buildersGroup} are ready`);
      break;
    }
    // New groups can take a few seconds to show up.
    if (created && tries < 6) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (admins.exists && !admins.isMember) {
      if (await confirm(`   You're not in ${a.adminsGroup}, so you wouldn't be a Kuriko admin. Add you?`, true)) {
        await spinning("Adding you", () => gcp.addMember(a.project, a.adminsGroup, a.adminEmail));
        created = true; // wait for it to show up, as for new groups
        tries = 0;
        continue;
      }
    }
    const still = [!admins.exists && a.adminsGroup, !builders.exists && a.buildersGroup].filter(Boolean);
    if (still.length) warn(`Not found yet: ${still.join(", ")} (or ${a.adminEmail} can't see ${still.length > 1 ? "them" : "it"}).`);
    else warn(`${a.adminEmail} isn't in ${a.adminsGroup}. Add yourself, or you won't be an admin.`);
    await ask("   Press Enter to check again.");
  }
}

// ---------------------------------------------------------------- helpers

/**
 * Which AI apps people may connect to Kuriko with. Written into policy.yaml with every other known
 * app commented out, so allowing one later is a one-line change there.
 */
export async function chooseClients(installDir: string): Promise<string[]> {
  step("Choosing which AI apps can connect");
  // A policy.yaml from an earlier run (or edited by hand) already says; don't ask over it.
  const file = join(installDir, POLICY_FILE);
  if (existsSync(file)) {
    const { clients } = readPolicyFile(readFileSync(file, "utf8"), basename(installDir));
    done(`From ${POLICY_FILE}: ${clients.length ? clients.join(", ") : "none"}`);
    return clients;
  }
  say(dim("   People connect Kuriko to the AI app they build in. Data access is the same whichever app they use;"));
  say(dim(`   this only decides which apps may act for them. Change it any time in ${POLICY_FILE}.`));
  const picked = await selectMany(
    "\nWhich AI apps can people connect with?",
    KNOWN_CLIENTS.map((c) => ({ label: c.name, value: c.id, hint: c.notYet ? "not yet" : c.where, disabled: !!c.notYet })),
    (id) => DEFAULT_CLIENTS.includes(id),
  );
  if (!picked.length) warn(`Nobody will be able to connect from an AI app until you allow one in ${POLICY_FILE}.`);
  else done(`AI apps: ${picked.map((id) => KNOWN_CLIENTS.find((c) => c.id === id)!.name).join(", ")}`);
  return picked;
}

/** How to connect each chosen app, for the install's closing summary. */
export function connectLines(clients: readonly string[], mcp: string): string {
  const how: Record<string, string> = {
    "claude-code": `claude mcp add --transport http kuriko ${mcp}  (then /mcp to sign in)`,
    claude: "Settings → Connectors → Add custom connector, with the MCP server address",
    codex: `codex mcp add kuriko --url ${mcp}  (then codex mcp login kuriko)`,
    vscode: "Command Palette → MCP: Add Server → HTTP, with the MCP server address",
    cursor: "Settings → MCP → Add new MCP server, with the MCP server address",
    lovable: "Connectors → Add custom, with the MCP server address",
  };
  const lines = clients.map((id) => {
    const name = KNOWN_CLIENTS.find((c) => c.id === id)?.name ?? id;
    return `  ${`${name}:`.padEnd(14)}${how[id] ?? "add the MCP server address as a remote MCP server"}`;
  });
  return lines.length ? lines.join("\n") : `  ${dim(`No AI apps can connect yet: allow one in ${POLICY_FILE}.`)}`;
}

/**
 * Creates the Cloud SQL instance on its own. If Cloud SQL refuses the name (taken, or deleted in the
 * last week), moves to the next one. Reports progress through `db.note`, not by printing: it runs
 * while the admin may be typing.
 */
async function createDatabase(dir: string, a: Answers, version: string, db: { note: string }) {
  for (;;) {
    try {
      await applySettled(dir, "database", [DB_INSTANCE]);
      return;
    } catch (e) {
      if (!(e instanceof CommandError && instanceNameTaken(e.stderr))) throw e;
      const next = nextInstanceName(a.dbInstanceName);
      db.note = `${a.dbInstanceName} was taken, creating ${next}`;
      a.dbInstanceName = next;
      save(dir, a);
      writeVars(dir, a, version);
    }
  }
}

const REGIONS = [
  ["europe-west2", "London"],
  ["europe-west1", "Belgium"],
  ["europe-west3", "Frankfurt"],
  ["us-central1", "Iowa"],
  ["us-east1", "South Carolina"],
  ["us-west1", "Oregon"],
  ["asia-southeast1", "Singapore"],
  ["australia-southeast1", "Sydney"],
] as const;

/** Where Kuriko (and its data) lives. */
export async function chooseRegion(): Promise<string> {
  const picked = await select("Region (where Kuriko and its data live):", [
    ...REGIONS.map(([id, place]) => ({ label: id, value: id as string, hint: place })),
    { label: "Another region…", value: "" },
  ]);
  return picked || askUntil("Region:", undefined, isRegion, "Like europe-west2 or us-central1: https://cloud.google.com/run/docs/locations");
}

/** An existing unfinished or finished install to continue, or null for a new one. */
async function pickInstall(): Promise<string | null> {
  const dirs = listInstallDirs().filter((d) => existsSync(join(d, ANSWERS)));
  if (!dirs.length) return null;
  await requireStateSignIn(dirs);
  const infos = await inspectAll(dirs);
  return select("Continue an install, or start a new one?", [
    { label: "Start a new install", value: null as string | null },
    ...infos.map((i) => {
      const s = STATUS_TEXT[i.status];
      const gone = i.status === "gone";
      return { label: `Continue ${i.project}`, value: i.dir as string | null, disabled: gone, hint: `${i.region}  ${s.mark} ${s.text}` };
    }),
  ]);
}

export async function askUntil(question: string, fallback: string | undefined, valid: (s: string) => boolean, hint: string) {
  for (;;) {
    const v = await ask(question, fallback);
    if (valid(v)) return v;
    say(`  ${hint}`);
  }
}

/**
 * Kuriko's two roles come from Google Groups. A company usually has the right ones already (platform@,
 * eng@), so offer those first, ranked by name; creating new kuriko-* groups stays an option.
 */
export async function chooseGroups(a: Answers) {
  step("Choosing who runs Kuriko");
  const orgs = await gcp.organizations().catch(() => []);
  const customerId = (orgs.find((o) => o.name === a.domain) ?? orgs[0])?.customerId;
  const all = customerId ? await spinning("Reading your Workspace's groups", () => gcp.listGroups(a.project, customerId)).catch(() => null) : null;
  if (all) done(`${all.length} group${all.length === 1 ? "" : "s"} in ${a.domain}`);
  else warn("Couldn't list your Workspace's groups (your account may not be allowed to). Type the group emails instead.");
  say(dim("   Admins manage who can use which data and see the audit log. Builders make tools and deploy them into this project."));
  say(dim("   Everyone else who can sign in uses the tools shared with them. More groups can be given roles later, in policy.yaml."));
  a.adminsGroup = await pickGroup("admins", all, `kuriko-admins@${a.domain}`);
  a.buildersGroup = await pickGroup("builders", all?.filter((g) => g.email !== a.adminsGroup) ?? null, `kuriko-builders@${a.domain}`);
  a.groupsChosen = true;
  done(`Admins: ${bold(a.adminsGroup)}  Builders: ${bold(a.buildersGroup)}`);
}

async function pickGroup(role: "admins" | "builders", all: gcp.WorkspaceGroup[] | null, fresh: string): Promise<string> {
  const question = role === "admins" ? "\nWhich group are Kuriko's admins?" : "\nWhich group can build tools?";
  const typed = async (): Promise<string> => {
    for (;;) {
      const t = (await ask(all ? "   Group email, or part of its name:" : "   Group email:", all ? undefined : fresh)).toLowerCase();
      if (!all) {
        if (isEmail(t)) return t;
        warn(`${t} isn't an email address.`);
        continue;
      }
      const exact = all.find((g) => g.email === t);
      if (exact) return exact.email;
      const found = matchGroups(all, t);
      if (found.length === 1 && (await confirm(`   ${found[0]!.email}${found[0]!.name ? ` (${found[0]!.name})` : ""}?`, true))) return found[0]!.email;
      if (found.length > 1 && found.length <= 9) {
        const v = await select("   Which one?", [...found.map((g) => ({ label: g.email, value: g.email, hint: g.name })), { label: "None of these", value: "" }]);
        if (v) return v;
      } else if (found.length > 9) warn(`${found.length} groups match "${t}"; type more of it.`);
      else if (!found.length) {
        if (isEmail(t) && (await confirm(`   No group ${t} yet. Create it?`, false))) return t;
        warn(`No group matches "${t}".`);
      }
    }
  };
  if (!all?.length) return typed();
  const suggested = suggestGroups(all, role);
  const create = { label: `Create ${fresh}`, value: fresh, hint: "(a new, empty group)" };
  const options = [
    ...(suggested.length ? [] : [create]),
    ...suggested.map((g) => ({ label: g.email, value: g.email, hint: g.name && g.name.toLowerCase() !== g.email.split("@")[0] ? g.name : undefined })),
    { label: "Another existing group…", value: "?", hint: `(search all ${all.length})` },
    ...(suggested.length ? [create] : []),
  ];
  const v = await select(question, options);
  return v === "?" ? typed() : v;
}
