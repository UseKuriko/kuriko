// kuriko install, in the company's own AWS account, signing in with its own OIDC provider (Okta, Entra
// or another). The steps the Terraform-only guide (infra/terraform/aws/README.md) has a person do by
// hand, done here: Terraform's state bucket, Kuriko's secrets and access key, the sign-in app's
// secret; then the module, the database and the first policy. DNS is Route 53 only: names elsewhere
// need the module applied by hand (#282). Nothing is made before the plan is shown and accepted. Safe
// to run again: it picks up where it stopped.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// Just the tools-domain rule: the adapter's index reads files at load that the bundled CLI doesn't ship.
import { AwsAddresses, siteOf } from "@kuriko/adapter-aws/addresses";
import { DEFAULT_CLIENTS } from "@kuriko/access";
import {
  DATABASE_URL_SECRET, IDP_SECRET, awsStateBucket, entraIssuer, idpOrigins, isDomainName, isIssuer, isOidcClientId, readAwsDataSourceSecrets, renderAwsMain, renderAwsTfvars,
  type Answers, type AwsAnswers, type AwsRelease, type OidcIdp,
} from "./config.ts";
import * as aws from "./aws.ts";
import { isSubscriptionId } from "./azure.ts";
import { has, run, runJson } from "./exec.ts";
import { readIfExists } from "./files.ts";
import { offerCommit } from "./gitops.ts";
import { askUntil, chooseClients, connectLines } from "./install.ts";
import { shortPath } from "./installs.ts";
import { installWhere } from "./jobs.ts";
import { POLICY_FILE, applyInitialPolicy } from "./policy.ts";
import { RELEASE, RELEASE_REGISTRY, RELEASE_TOKEN_SECRET, isRelease, prepareModule } from "./release.ts";
import { ensureAwsSecrets } from "./secrets.ts";
import { IMAGES, applyPlan, applySettled, ensureAccessKey, job, requireTerraform, save, type KeyStore } from "./steps.ts";
import { ask, askSecret, bold, confirm, dim, done, manual, say, select, spinning, step, warn } from "./ui.ts";

export type AwsInstallAnswers = Answers & { aws: AwsAnswers; idp: OidcIdp };

/** Which images the install runs: a release's, copied in from Kuriko's registry, or (development) ones pushed by hand. */
export interface Images {
  version: string;
  pushed: boolean;
}

const PROVIDERS = { okta: "Okta", entra: "Microsoft Entra ID", other: "your identity provider" } as const;

/** Continues an AWS install from its answers, or starts one (no answers yet) in the installs folder. */
export async function installAws(installs: string, dir: string | null, existing: Answers | null) {
  await checkAwsMachine();
  const account = await aws.account();
  done(`Signed in to AWS ${dim(`(account ${account})`)}`);
  const images = await chooseImages();

  let a: AwsInstallAnswers;
  if (existing) {
    a = existing as AwsInstallAnswers;
    step(`Continuing the install ${a.project}`);
    if (a.aws.account !== account)
      throw new Error(`aws is signed in to account ${account}, but ${a.project} is in account ${a.aws.account}. Sign in to that one (AWS_PROFILE, or aws sso login), then run this again.`);
    done(`${a.project} in ${a.region} ${dim(`(${shortPath(dir!)})`)}`);
  } else {
    const fresh = await askWhere(installs, account, images);
    if (!fresh) return;
    a = fresh;
    dir = join(installs, a.project);
    mkdirSync(dir, { recursive: true });
    save(dir, a);
  }
  a.aws.pushedImages = images.pushed || undefined;
  await provisionAws(dir!, a, images);
}

async function checkAwsMachine() {
  step("Checking this machine");
  if (!(await has("aws", "--version"))) throw new Error("The AWS CLI (aws) isn't installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html");
  if (!(await has("terraform", "-version"))) throw new Error("terraform isn't installed (it creates the cloud resources: https://developer.hashicorp.com/terraform/install).");
  await requireTerraform();
  await aws.requireSignIn();
}

/**
 * A release runs its own images. From a checkout: a published release's, or, with KURIKO_AWS_DEV_IMAGES
 * set to a tag, images built from the checkout and pushed into the install by hand.
 */
export async function chooseImages(): Promise<Images> {
  if (RELEASE) return { version: RELEASE.version, pushed: false };
  const tag = process.env.KURIKO_AWS_DEV_IMAGES;
  const isTag = (v: string) => isRelease(v) || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v);
  if (tag) {
    if (!isTag(tag)) throw new Error(`KURIKO_AWS_DEV_IMAGES is an image tag, like aws-test (not ${tag}).`);
    say(dim(`\n  Development: the apps run images tagged ${tag}, which you push into the install's registry when asked.`));
    return { version: tag, pushed: true };
  }
  say(dim("\n  This is a development build. On AWS, Kuriko runs a published release's images, copied into the install."));
  say(dim("  (To run images built from this checkout instead, set KURIKO_AWS_DEV_IMAGES=<tag> and push them when asked.)"));
  return { version: await askUntil("Which release's images?", process.env.KURIKO_AWS_RELEASE, isTag, "A release version, like 0.19.0."), pushed: false };
}

/** The questions, then the plan. Returns the answers once the admin says start, or null. */
async function askWhere(installs: string, account: string, images: Images): Promise<AwsInstallAnswers | null> {
  step("Your AWS account");
  let region = await askUntil("Region:", (await aws.defaultRegion()) ?? "eu-west-2", aws.isAwsRegion, "A region's name, like eu-west-2.");
  // Kuriko's own secrets have fixed names, so one account and region hold one install (#285).
  for (;;) {
    const here = await spinning(`Checking ${region} has no Kuriko yet`, () => aws.secretState({ region }, DATABASE_URL_SECRET));
    if (here === "missing") break;
    warn(
      `This account already has Kuriko's secrets in ${region} (${DATABASE_URL_SECRET}${here === "deleted" ? ", scheduled for deletion" : ""}), and a region holds one install. ` +
        `To carry on with that install, run kuriko install from its folder. Otherwise choose another region.`,
    );
    region = await askUntil("Region:", undefined, aws.isAwsRegion, "A region's name, like eu-west-1.");
  }
  let prefix = "";
  for (;;) {
    prefix = await askUntil("A short name for this install (it starts the name of everything Kuriko makes):", "kuriko", aws.isPrefix, "3 to 20 lowercase letters, digits and hyphens, starting with a letter.");
    if (!existsSync(join(installs, prefix))) break;
    warn(`${shortPath(join(installs, prefix))} exists already. Choose another name, or run kuriko install --dir ${prefix} to carry on with it.`);
  }

  step("Kuriko's addresses");
  say(dim("  Three names, each in a Route 53 zone in this account (Kuriko adds the records and certificates)."));
  say(dim("  Tools get their own domain, apart from your company's site, so a tool's page can't set cookies for it."));
  const zones = await spinning("Reading your Route 53 zones", () => aws.hostedZones());
  if (!zones.length) throw new Error(NO_ZONE("Kuriko's names"));
  const inZone = async (question: string, example: string) => {
    for (;;) {
      const name = (await askUntil(question, undefined, isDomainName, `A domain name, like ${example}.`)).toLowerCase();
      const zone = aws.zoneFor(zones, name);
      if (zone) return { name, zone };
      warn(NO_ZONE(name));
    }
  };
  const web = await inZone("Where people sign in (e.g. kuriko.acme.com):", "kuriko.acme.com");
  let gateway = await inZone("Where Claude connects (e.g. kuriko-mcp.acme.com):", "kuriko-mcp.acme.com");
  while (gateway.name === web.name || gateway.zone.id !== web.zone.id) {
    warn(gateway.name === web.name ? "That's where people sign in. Claude connects at a name of its own." : `Put it in the same zone as ${web.name} (${web.zone.name}).`);
    gateway = await inZone("Where Claude connects:", `kuriko-mcp.${web.zone.name}`);
  }
  let tools: { name: string; zone: aws.HostedZone };
  for (;;) {
    tools = await inZone("The tools' own domain (each tool gets t-<8 hex>.<domain>; e.g. acme-tools.com):", "acme-tools.com");
    const problem = toolsDomainProblem(tools.name, web.name, gateway.name);
    if (!problem) break;
    warn(problem);
  }

  step("How people sign in");
  const provider = await select<OidcIdp["provider"]>("Where do your people sign in?", [
    { label: "Okta", value: "okta" },
    { label: "Microsoft Entra ID", value: "entra" },
    { label: "Another OIDC provider", value: "other", hint: "one that puts people's email and groups in the ID token" },
  ]);
  const redirect = `https://${web.name}/api/auth/sso/callback/idp`;
  manual(`Register Kuriko as an app in ${PROVIDERS[provider]}`, SETUP[provider](redirect));
  let issuer = "";
  let trustedOrigins: string[] = [];
  for (;;) {
    issuer =
      provider === "entra"
        ? entraIssuer(await askUntil("   Directory (tenant) ID, from the app's Overview page:", undefined, isSubscriptionId, "A GUID."))
        : (await askUntil(provider === "okta" ? "   Your Okta address (e.g. https://acme.okta.com):" : "   The issuer URL:", undefined, isIssuer, "An https address, like https://acme.okta.com.")).replace(/\/$/, "");
    try {
      trustedOrigins = await spinning("Reading its discovery document", async () => idpOrigins(issuer, await discovery(issuer)));
      break;
    } catch (e) {
      warn(e instanceof Error ? e.message : String(e));
    }
  }
  if (trustedOrigins.length) done(`Sign-in may also call ${trustedOrigins.join(", ")} ${dim("(where it keeps its endpoints)")}`);
  const clientId = await askUntil("   The app's client ID:", undefined, isOidcClientId, "From the app's settings: no spaces or quotes.");
  const groupsClaim = provider === "other" ? await askUntil("   Which ID token claim holds people's groups?", "groups", (s) => /^[A-Za-z0-9_:.\/-]{1,64}$/.test(s), "A claim's name, like groups.") : "groups";
  const domain = (
    await askUntil("Which email domain do your people sign in with? (several: separate with commas)", siteOf(web.name) ?? undefined, (s) => s.split(",").every((d) => isDomainName(d.trim().toLowerCase())), "A domain, like acme.com.")
  )
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .join(",");

  step("Who runs Kuriko");
  say(dim("  Kuriko's admins manage access and see the audit log; builders make tools. Everyone else at your company"));
  say(dim(`  who can sign in uses the tools shared with them. Name the groups as ${PROVIDERS[provider]} puts them in the token`));
  say(dim(`  (${provider === "entra" ? "Entra sends groups' object IDs" : "their names, usually"}); policy.yaml names them, and you can change them there later.`));
  const group = (role: string, fallback?: string) =>
    askUntil(`Kuriko's ${role}' group:`, fallback, provider === "entra" ? isSubscriptionId : isGroupName, provider === "entra" ? "The group's object ID, a GUID." : "Letters, digits, spaces and . _ @ / -");
  const adminsGroup = await group("admins", provider === "entra" ? undefined : "kuriko-admins");
  const buildersGroup = await group("builders", provider === "entra" ? undefined : "kuriko-builders");

  step("The plan");
  const row = (k: string, v: string) => say(`  ${dim(k.padEnd(10))}${v}`);
  row("Runs in", `AWS · account ${bold(account)} · ${region} · named ${bold(prefix)}`);
  row("Addresses", `${web.name} (sign in), ${gateway.name} (Claude), *.${tools.name} (tools)`);
  row("Sign-in", `${PROVIDERS[provider] === PROVIDERS.other ? new URL(issuer).host : PROVIDERS[provider]} · people at ${bold(domain)}`);
  row("Admins", `${adminsGroup}; builders ${buildersGroup}`);
  row("Images", images.pushed ? `tagged ${images.version}, pushed by hand (development)` : `Kuriko ${images.version}, copied into this account`);
  row("Cost", "about $90–100 a month when idle: the NAT gateway, load balancer, two app tasks and the database");
  say("");
  if (!(await confirm("Start?", true))) {
    say("Nothing was created.");
    return null;
  }
  return {
    host: "aws",
    sso: "oidc",
    idp: { provider, issuer, groupsClaim },
    project: prefix,
    region,
    domain,
    adminEmail: "",
    adminsGroup,
    buildersGroup,
    groupsChosen: true,
    dbInstanceName: prefix,
    idpClientId: clientId,
    aws: {
      account,
      stateBucket: awsStateBucket(prefix, account, region),
      domains: { web: web.name, gateway: gateway.name, tools: tools.name },
      zones: { web: web.zone.id, tools: tools.zone.id },
      trustedOrigins,
    },
  };
}

/** Group names go into policy.yaml as they are, so only ones that need no quoting there. */
export const isGroupName = (s: string) => /^[A-Za-z0-9_@/.-][A-Za-z0-9 _@/.-]{0,119}$/.test(s) && !s.endsWith(" ");

/** Why a tools domain won't do, by the gateway's own rule (the Public Suffix List), or null. */
export function toolsDomainProblem(tools: string, web: string, gateway: string): string | null {
  try {
    new AwsAddresses(tools, `https://${gateway}`);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (siteOf(web) === siteOf(tools)) return `The tools domain (${tools}) is part of the same site as ${web}. Use a domain of its own for tools.`;
  return null;
}

const NO_ZONE = (name: string) =>
  `No Route 53 zone in this account holds ${name}. kuriko install only sets up names in Route 53 (#282); with DNS elsewhere, apply the Terraform module yourself (infra/terraform/aws/README.md), or make a zone for a subdomain here and delegate it.`;

/** The IdP's discovery document, from this machine. */
async function discovery(issuer: string): Promise<Record<string, unknown>> {
  const url = `${issuer}/.well-known/openid-configuration`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
  } catch {
    throw new Error(`Couldn't reach ${url}. Check the address (and your connection).`);
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}: that isn't an OIDC issuer's address.`);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new Error(`${url} isn't a discovery document (not JSON).`);
  }
}

/** What to do in each provider's admin pages, with the redirect URI known up front. */
const SETUP: Record<OidcIdp["provider"], (redirect: string) => string[]> = {
  okta: (redirect) => [
    "Okta admin console → Applications → Create App Integration → OIDC - OpenID Connect → Web Application.",
    `  Sign-in redirect URI: ${bold(redirect)}`,
    "  Assignments: everyone at your company who uses Kuriko (or everyone).",
    "Then, in the app's Sign On tab → OpenID Connect ID Token → Edit:",
    '  Groups claim type: Filter; Groups claim filter: groups, Matches regex, .* (or just Kuriko\'s groups)',
    "Keep the Client ID and Client secret for the next questions (the secret goes straight into Secrets Manager).",
  ],
  entra: (redirect) => [
    "Entra admin center → App registrations → New registration. Name: Kuriko. Accounts in this organizational directory only.",
    `  Redirect URI: Web, ${bold(redirect)}`,
    "Then, in the app:",
    "  Token configuration → Add optional claim → ID → email",
    "  Token configuration → Add groups claim → Security groups (Entra sends their object IDs)",
    "  Certificates & secrets → New client secret: keep its value for later (it goes straight into Secrets Manager)",
  ],
  other: (redirect) => [
    "Register a web app (OpenID Connect, authorization code flow) with:",
    `  Redirect URI: ${bold(redirect)}`,
    "  Scopes: openid, email, profile. The ID token must hold the person's email and their groups.",
    "Keep its client ID and client secret for the next questions (the secret goes straight into Secrets Manager).",
  ],
};

/** Everything after the answers. Each step checks what's there first, so a run that stopped carries on. */
async function provisionAws(dir: string, a: AwsInstallAnswers, images: Images) {
  const w = a.aws;
  const at = installWhere(a) as aws.AwsInstall;

  step("Terraform's state");
  await spinning("Creating the S3 bucket for Terraform's state", () => aws.ensureStateBucket(at, w.stateBucket, w.account));
  done(`${w.stateBucket} ${dim("(private, versioned, encrypted)")}`);

  step(images.pushed ? `Kuriko, from images tagged ${images.version}` : `Kuriko ${images.version}`);
  let reportId: string | undefined;
  if (!images.pushed) ({ reportId } = await ensureAccessKey(a, images.version, secretsManagerKeys(at)));
  save(dir, a);
  const made = await spinning("Kuriko's own secrets (database sign-ins, auth secret)", () => ensureAwsSecrets(at));
  done(`Kuriko's secrets ${dim(made.made.length ? `(made ${made.made.join(", ")})` : "(already there)")}`);
  await idpSecret(at, a);
  if (!a.clients) {
    a.clients = await chooseClients(dir);
    save(dir, a);
  }

  step("Creating Kuriko");
  writeAwsConfig(dir, a, images.version, images.pushed ? null : awsRelease(reportId));
  await spinning("Preparing Terraform", () => run("terraform", ["init", "-input=false", "-reconfigure"], { cwd: dir }));
  if (images.pushed) await waitForPushedImages(dir, at, w.account, images.version);
  say(dim("  About 20–30 minutes: the database, and CloudFront sending Kuriko's addresses around the world."));
  await spinning("Creating Kuriko's network, database, load balancer and apps", () => applySettled(dir, "install", null));
  const out = await outputs(dir);
  done(`Kuriko's apps ${dim(`(${out.web_url})`)}`);
  say(dim(`  Your sign-in app sends people back to ${out.idp_redirect_uri}: the redirect URI you registered.`));

  step("Setting up Kuriko's database");
  await job(at, "kuriko-migrate", undefined, "Database schema");
  await applyInitialPolicy(a, dir);
  finish(dir, a, out, images.version);
  await offerCommit([dir], `Install ${a.project} in AWS (Kuriko ${images.version})`);
}

/** Where an AWS install keeps its Kuriko access key: Secrets Manager, read only by the image copy. */
export function secretsManagerKeys(at: aws.AwsInstall): KeyStore {
  return {
    name: "Secrets Manager",
    readers: "only this install's image copy (a CodeBuild run) reads it, never Terraform",
    has: async () => (await aws.secretState(at, RELEASE_TOKEN_SECRET)) === "exists",
    read: () => aws.readSecret(at, RELEASE_TOKEN_SECRET),
    store: async (key) => {
      const state = await aws.secretState(at, RELEASE_TOKEN_SECRET);
      if (state === "deleted") throw new Error(`${RELEASE_TOKEN_SECRET} is scheduled for deletion. Restore it (aws secretsmanager restore-secret --secret-id ${RELEASE_TOKEN_SECRET}), then run this again.`);
      if (state === "missing") await aws.createSecret(at, RELEASE_TOKEN_SECRET, key);
      else await aws.putSecret(at, RELEASE_TOKEN_SECRET, key);
    },
  };
}

export const awsRelease = (reportId: string | undefined): AwsRelease => ({
  registry: RELEASE_REGISTRY.host,
  repository: RELEASE_REGISTRY.owner,
  username: RELEASE_REGISTRY.username,
  ...(reportId ? { reportId } : {}),
});

/** The sign-in app's client secret: asked for (hidden) and put straight into Secrets Manager, once. */
async function idpSecret(at: aws.AwsInstall, a: AwsInstallAnswers) {
  const state = await aws.secretState(at, IDP_SECRET);
  if (state === "deleted") throw new Error(`${IDP_SECRET} is scheduled for deletion. Restore it (aws secretsmanager restore-secret --secret-id ${IDP_SECRET}), then run this again.`);
  if (state === "missing") {
    let secret = "";
    while (!secret) secret = (await askSecret(`   Your sign-in app's client secret, from ${PROVIDERS[a.idp.provider]} (hidden as you type or paste):`)).trim();
    await spinning("Storing it in Secrets Manager", () => aws.createSecret(at, IDP_SECRET, secret));
  }
  done(`Sign-in app ${a.idpClientId} ${dim(`(its secret is in Secrets Manager as ${IDP_SECRET})`)}`);
}

/**
 * The install's Terraform root, from its answers, with this CLI's module vendored beside it. The
 * data_source_secrets already in main.tf are kept (someone may have added them by hand).
 */
export function writeAwsConfig(dir: string, a: AwsInstallAnswers, version: string, release: AwsRelease | null, migrateVersion?: string) {
  const main = join(dir, "main.tf");
  const before = readIfExists(main);
  const listed = before === null ? null : readAwsDataSourceSecrets(before);
  if (listed && !a.aws.dataSourceSecrets) a.aws.dataSourceSecrets = listed;
  writeFileSync(main, renderAwsMain(a, prepareModule(dir, "aws"), release));
  writeFileSync(join(dir, "terraform.tfvars"), renderAwsTfvars(a, version, release, migrateVersion));
}

/**
 * Development: makes the image repositories, then waits while the images built from the checkout are
 * pushed into them (the module doesn't copy any). The apps can't start without them.
 */
export async function waitForPushedImages(dir: string, at: aws.AwsInstall, account: string, tag: string) {
  await spinning("Creating Kuriko's image repositories", () => applyPlan(dir, "repositories", ["module.kuriko.aws_ecr_repository.kuriko"]));
  const registry = `${account}.dkr.ecr.${at.region}.amazonaws.com`;
  for (;;) {
    const missing: (typeof IMAGES)[number][] = [];
    for (const image of IMAGES) if (!(await aws.imageExists(at, `${at.prefix}/${image[0]}`, tag))) missing.push(image);
    if (!missing.length) return done(`Images tagged ${tag} are in ${registry}/${at.prefix}`);
    manual("Push Kuriko's images (development), from the Kuriko checkout", [
      `aws ecr get-login-password --region ${at.region} | docker login ${registry} -u AWS --password-stdin`,
      ...missing.map(([name, file, target]) => `docker buildx build --platform linux/amd64 -f ${file}${target ? ` --target ${target}` : ""} -t ${registry}/${at.prefix}/${name}:${tag} --push .`),
    ]);
    await ask("   Press Enter when they're pushed.");
  }
}

export interface Outputs {
  web_url: string;
  mcp_url: string;
  idp_redirect_uri: string;
}
export async function outputs(dir: string): Promise<Outputs> {
  const raw = await runJson<Record<string, { value: unknown }>>("terraform", ["output", "-json"], { cwd: dir });
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.value])) as unknown as Outputs;
}

function finish(dir: string, a: AwsInstallAnswers, out: Outputs, version: string) {
  say(`
${bold("Kuriko is installed.")}

  Sign in:      ${bold(out.web_url)}
  MCP server:   ${bold(out.mcp_url)}
${connectLines(a.clients ?? DEFAULT_CLIENTS, out.mcp_url)}

People sign in with their ${PROVIDERS[a.idp.provider] === PROVIDERS.other ? "company" : PROVIDERS[a.idp.provider]} accounts at ${a.domain}. To let someone build: add them to
${a.buildersGroup} and send them the MCP server address. New group members get their role at their next sign-in.
Data sources, who may use them, and which AI apps can connect go in ${a.project}/${POLICY_FILE};
apply with kuriko policy apply.

Install config: ${shortPath(dir)} ${dim(`(Kuriko ${version}; no secrets in it; state is in s3://${a.aws.stateBucket})`)}`);
}
