// Steps shared by install and upgrade: the install's files, its version, Terraform plans and applies,
// images, and one-off tasks in the cloud.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO } from "./installs.ts";
import { ADDRESSES_TOP_UP, APP_DB_ROLES, AUTH_SECRET, SQL_USER, ownerSecretsPlan, TERRAFORM_MIN, terraformNewEnough, DATABASE_URL_SECRET, ownerDatabaseUrl, passwordInUrl, roleDatabaseUrl, planChanges, planDeletes, awsStateBucket, isAzureName, isProjectId, renderMain, renderTfvars, stillPropagating, topUpAddressTags, type Answers, type PlanJson, type ReleaseImages } from "./config.ts";
import { randomBytes } from "node:crypto";
import { CommandError, run, runJson } from "./exec.ts";
import * as gcp from "./gcp.ts";
import { runJobIn, type Where } from "./jobs.ts";
import * as aws from "./aws.ts";
import { isResourceGroup, isSubscriptionId, isVaultName } from "./azure.ts";
import { RELEASE, RELEASE_REGISTRY, RELEASE_TOKEN_SECRET, VENDORED_MODULE, prepareModule, usageReportId } from "./release.ts";
import { askSecret, done, manual, select, spinning, warn, ask, bold, dim } from "./ui.ts";
import { createKey, signedIn } from "./keys.ts";

export { REPO } from "./installs.ts";
/** The admin's answers, next to the install's Terraform config. No secrets. */
export const ANSWERS = "kuriko.json";

/** Also told of every save (Kuriko's provisioner keeps answers in its database, not a folder). */
let saved: ((a: Answers) => void) | null = null;
export const onSave = (fn: ((a: Answers) => void) | null) => (saved = fn);

export function save(dir: string, a: Answers) {
  writeFileSync(join(dir, ANSWERS), JSON.stringify(a, null, 2) + "\n");
  saved?.(a);
}
/** `azure`, `aws`: the command works on an install there too (the others say they don't yet). */
export function loadAnswers(dir: string, opts: { azure?: boolean; aws?: boolean } = {}): Answers {
  let a: Answers;
  try {
    a = JSON.parse(readFileSync(join(dir, ANSWERS), "utf8")) as Answers;
  } catch {
    throw new Error(`${dir} has no ${ANSWERS}, so it wasn't made by kuriko install. Upgrade it by hand (terraform apply).`);
  }
  if (a.host === "azure" && !opts.azure)
    throw new Error(`${a.project} is in Azure, where this command doesn't work yet. On Azure: kuriko install, policy, migrate, addresses and secret set.`);
  if (a.host === "aws") {
    if (!opts.aws) throw new Error(`${a.project} is in AWS, where this command doesn't work yet. On AWS: kuriko install, upgrade, destroy, policy, migrate, secrets and secret set.`);
    // Its names go into aws's arguments and Terraform, so they're held to AWS's rules.
    const w = a.aws;
    if (!w || !aws.isPrefix(a.project) || !aws.isAwsRegion(a.region) || !/^\d{12}$/.test(w.account) || w.stateBucket !== awsStateBucket(a.project, w.account, a.region) || !/^[A-Z0-9]{1,32}$/.test(w.zones?.web ?? "") || !/^[A-Z0-9]{1,32}$/.test(w.zones?.tools ?? ""))
      throw new Error(`${join(dir, ANSWERS)} doesn't describe an AWS install kuriko install made.`);
    return a;
  }
  if (a.host === "azure") {
    // Its names go into Azure's API addresses, so they're held to Azure's rules.
    const z = a.azure;
    if (!z || !isAzureName(a.project) || !isSubscriptionId(z.subscription) || !isSubscriptionId(z.tenant) || ![z.resourceGroup, z.toolsResourceGroup].every(isResourceGroup) || !isVaultName(z.vault) || !/^[a-z0-9]{3,24}$/.test(z.stateAccount))
      throw new Error(`${join(dir, ANSWERS)} doesn't describe an Azure install kuriko install made.`);
    return a;
  }
  // It goes into Google's API addresses, so it's held to Google's rules for one.
  if (typeof a.project !== "string" || !isProjectId(a.project)) throw new Error(`${join(dir, ANSWERS)} has a project that isn't a Google Cloud project ID (${JSON.stringify(a.project).slice(0, 80)}).`);
  return a;
}

/** How this run's install reaches Kuriko's images: set once (release installs), used by every write. */
let images: ReleaseImages | null = null;
export const useReleaseImages = (r: ReleaseImages | null) => (images = r);

/**
 * A release install's registry settings as they stand, for a development build to keep (it runs
 * images built from source, but mustn't remove the registry the release images come through).
 */
export function keptRelease(dir: string, a: Answers): ReleaseImages | null {
  if (!a.releaseUsername) return null;
  const tfvars = readFileSync(join(dir, "terraform.tfvars"), "utf8");
  const tokenVersion = /^release_token_version\s*=\s*"([^"]+)"/m.exec(tfvars)?.[1];
  if (!tokenVersion) return null;
  const reportId = /^release_report_id\s*=\s*"([0-9a-f]{64})"/m.exec(tfvars)?.[1];
  return { upstream: RELEASE_REGISTRY.upstream, owner: RELEASE_REGISTRY.owner, username: a.releaseUsername, tokenSecret: RELEASE_TOKEN_SECRET, tokenVersion, ...(reportId ? { reportId } : {}) };
}

/**
 * Pub/Sub's service agent signs the pushes that tell the gateway a deploy moved on. Google creates
 * it lazily, so Terraform can't grant it anything until this has run once.
 */
export async function ensureEventsAgent(a: Answers) {
  await spinning("Setting up deploy events", async () => {
    await gcp.enableApis(a.project, ["pubsub.googleapis.com"]);
    await gcp.ensureServiceIdentity(a.project, "pubsub.googleapis.com");
  });
}

/** Refuses a Terraform too old for the module (it would fail on write-only attributes, less clearly). */
export async function requireTerraform() {
  const { terraform_version: v } = await runJson<{ terraform_version: string }>("terraform", ["-version", "-json"]);
  if (!terraformNewEnough(v)) throw new Error(`Terraform ${v} is too old: Kuriko needs ${TERRAFORM_MIN} or newer (https://developer.hashicorp.com/terraform/install).`);
}

/**
 * What every terraform plan and apply gets in its environment: write-only values (the owner database
 * user's password), so they're never in a file, an argument, or Terraform state.
 */
let terraformEnv: Record<string, string> = {};

/** Sets what Terraform runs get in their environment, for an install whose secrets are made elsewhere (Azure). */
export const useTerraformEnv = (env: Record<string, string>) => (terraformEnv = env);

/** Kuriko's own secrets for this run (see prepareOwnerSecrets). */
export interface OwnerSecrets {
  /** Stored by storeOwnerSecrets once the admin has said yes, before Terraform: a new install's. */
  pending: { name: string; value: string }[];
  /** Stored by storeBeforeSwitch, just before the final apply: a new auth secret for kuriko-web. */
  beforeSwitch: { name: string; value: string }[];
  /** Give the database user a new password once the services have switched (finishOwnerSecrets). */
  rotateDbAfter: boolean;
  /** Old versions (and signing keys made with an old auth secret) to clear away at the end. */
  cleanup: boolean;
}

/** Whether this run rotates anything, for the warning before the admin says yes. */
export const rotates = (s: OwnerSecrets) => s.rotateDbAfter || s.beforeSwitch.length > 0;

const versionsOf = async (a: Answers, name: string) => ((await gcp.secretHasVersion(a.project, name)) === null ? [] : gcp.enabledSecretVersions(a.project, name));

/**
 * Kuriko's own secrets: the owner's database URL and kuriko-web's auth secret, made here and kept in
 * Secret Manager, never in Terraform (security review S17). Sets the database password Terraform
 * passes (write-only there), and decides what to make and when (ownerSecretsPlan). On an install from
 * before 0.12 the database keeps its current password through the switch, so the running services
 * keep working, and gets a new one after. Nothing is stored yet.
 */
export async function prepareOwnerSecrets(a: Answers): Promise<OwnerSecrets> {
  const [dbUrl, auth] = await Promise.all([versionsOf(a, DATABASE_URL_SECRET), versionsOf(a, AUTH_SECRET)]);
  const plan = ownerSecretsPlan({ dbPasswordVersion: a.dbPasswordVersion, secretsRotated: a.secretsRotated, dbUrlVersions: dbUrl.length, authVersions: auth.length });
  const newAuth = () => ({ name: AUTH_SECRET, value: randomBytes(36).toString("base64url") });
  if (plan.kind === "fresh") {
    const password = randomBytes(20).toString("hex");
    terraformEnv = { TF_VAR_db_password: password };
    a.dbPasswordVersion = 1;
    a.secretsRotated = true;
    return { pending: [{ name: DATABASE_URL_SECRET, value: ownerDatabaseUrl(a, password) }, newAuth()], beforeSwitch: [], rotateDbAfter: false, cleanup: false };
  }
  // The password the database has now: passing it changes nothing, whatever Terraform sends.
  terraformEnv = { TF_VAR_db_password: passwordInUrl(await gcp.readSecret(a.project, DATABASE_URL_SECRET)) };
  if (plan.kind === "read") return { pending: [], beforeSwitch: [], rotateDbAfter: false, cleanup: plan.cleanup };
  a.dbPasswordVersion ??= 1;
  a.secretsRotated = false;
  return { pending: [], beforeSwitch: plan.storeAuth ? [newAuth()] : [], rotateDbAfter: true, cleanup: true };
}

/** Stores what prepareOwnerSecrets made for a new install (on stdin, never as an argument). */
export async function storeOwnerSecrets(a: Answers, s: OwnerSecrets) {
  if (!s.pending.length) return;
  await spinning("Storing Kuriko's own secrets in Secret Manager", async () => {
    for (const p of s.pending) await gcp.storeSecret(a.project, p.name, p.value, "managed-by=kuriko");
  });
  done(`Kuriko's own secrets ${dim(`(Secret Manager: ${s.pending.map((p) => p.name).join(", ")}; never in Terraform state)`)}`);
}

/**
 * The new auth secret, just before the final apply: the new kuriko-web starts with it, and only the
 * old one's instances started in the minute of the switch see it early (their sign-ins fail; nothing
 * else does).
 */
export async function storeBeforeSwitch(a: Answers, s: OwnerSecrets) {
  if (!s.beforeSwitch.length) return;
  await spinning("Storing kuriko-web's new auth secret", async () => {
    for (const p of s.beforeSwitch) await gcp.storeSecret(a.project, p.name, p.value, "managed-by=kuriko");
  });
  done(`New auth secret ${dim(`(Secret Manager: ${AUTH_SECRET}; never in Terraform state)`)}`);
}

/**
 * After the switch, when only the migrate job uses the owner's database URL: a new database password
 * (stored, then sent to Cloud SQL), then signing keys made with the old auth secret deleted and the
 * old versions of both secrets destroyed, so the copies left in Terraform state open nothing. Each
 * step is safe to repeat: a run that stops here carries on next time (ownerSecretsPlan).
 */
export async function finishOwnerSecrets(dir: string, a: Answers, s: OwnerSecrets) {
  if (s.rotateDbAfter) {
    const password = randomBytes(20).toString("hex");
    a.dbPasswordVersion = (a.dbPasswordVersion ?? 1) + 1;
    save(dir, a);
    writeMain(dir, a);
    await spinning("Giving the database a new password", async () => {
      await gcp.storeSecret(a.project, DATABASE_URL_SECRET, ownerDatabaseUrl(a, password), "managed-by=kuriko");
      terraformEnv = { TF_VAR_db_password: password };
      await applyPlan(dir, "rotate-db", [SQL_USER]);
    });
    a.secretsRotated = true;
    save(dir, a);
    done(`New database password ${dim(`(Secret Manager: ${DATABASE_URL_SECRET}; never in Terraform state)`)}`);
  }
  if (!s.cleanup) return;
  const keys = await taskResult<{ removed: number; kept: number }>(a, "Retiring signing keys made with the old auth secret", ["signing-keys"]);
  done(`Signing keys: ${keys.removed} made with the old auth secret deleted ${dim("(AI apps refresh their tokens or sign in again)")}`);
  await spinning("Destroying the old secret versions", async () => {
    for (const name of [DATABASE_URL_SECRET, AUTH_SECRET])
      for (const v of (await gcp.enabledSecretVersions(a.project, name)).slice(1)) await gcp.destroySecretVersion(a.project, name, v);
  });
  done("Old database password and auth secret destroyed (they were in Terraform state)");
}

/**
 * The gateway's and kuriko-web's database URLs, in Secret Manager before Terraform needs them (the
 * module reads the secrets by name). Each password is made here and goes in on stdin, so it never
 * reaches Terraform state or disk; the migrate job sets each role's password from it. Kept if there.
 */
export async function ensureRoleDatabaseUrls(a: Answers) {
  for (const r of APP_DB_ROLES) {
    if (await gcp.secretHasVersion(a.project, r.secret)) continue;
    const password = randomBytes(20).toString("hex"); // 160 bits, and safe in a URL as it is
    await spinning(`Making ${r.who}'s own database sign-in`, () => gcp.storeSecret(a.project, r.secret, roleDatabaseUrl(a, r.role, password), "managed-by=kuriko"));
    done(`${r.who[0]!.toUpperCase()}${r.who.slice(1)}'s own database sign-in ${dim(`(Secret Manager: ${r.secret})`)}`);
  }
}

const RESULT_PREFIX = "KURIKO_RESULT ";

/** Runs an admin task in the migrate job and reads back its result line. */
async function taskResult<T>(a: Answers, what: string, args: string[]): Promise<T> {
  const r = await spinning(what, () => gcp.runJob(a.project, a.region, "kuriko-migrate", ["scripts/admin.ts", ...args]));
  const line = r.logs.find((l) => l.startsWith(RESULT_PREFIX));
  if (r.code !== 0 || !line) throw new Error(`${what} failed in the cloud:\n${r.logs.slice(-8).map((l) => `  ${l}`).join("\n")}`);
  return JSON.parse(line.slice(RESULT_PREFIX.length)) as T;
}

/**
 * Tops up the pool of tool addresses (Answers.toolAddressTags) so enough are free, asking the install
 * which ones tools hold. A fresh install, or one on a version from before the pool, holds none.
 * Returns how many were added.
 */
export async function topUpToolAddresses(a: Answers, opts: { fresh?: boolean } = {}): Promise<number> {
  let taken = new Set<string>();
  if (!opts.fresh && a.toolAddressTags?.length) {
    const r = await spinning("Checking which tool addresses are in use", () => gcp.runJob(a.project, a.region, "kuriko-migrate", ["scripts/admin.ts", "tool-addresses"]));
    const line = r.logs.find((l) => l.startsWith(RESULT_PREFIX));
    // A version from before tool addresses can't have given any out (the pool ships with the task).
    if (r.code !== 0 && r.logs.some((l) => l.includes("Unknown task"))) return topUp(a, taken);
    if (r.code !== 0 || !line) throw new Error(`Couldn't check which tool addresses ${a.project} uses:\n${r.logs.slice(-8).map((l) => `  ${l}`).join("\n")}`);
    taken = new Set((JSON.parse(line.slice(RESULT_PREFIX.length)) as { taken: string[] }).taken);
  }
  return topUp(a, taken);
}

function topUp(a: Answers, taken: ReadonlySet<string>): number {
  const before = a.toolAddressTags?.length ?? 0;
  a.toolAddressTags = topUpAddressTags(a.toolAddressTags ?? [], taken, () => `t-${randomBytes(4).toString("hex")}`);
  const added = a.toolAddressTags.length - before;
  if (added) done(`${added} new tool address${added === 1 ? "" : "es"} ${before ? "" : `(each tool gets its own; ${ADDRESSES_TOP_UP} to start)`}`.trim());
  return added;
}

export function writeVars(dir: string, a: Answers, version: string) {
  writeFileSync(join(dir, "terraform.tfvars"), renderTfvars(a, version, images));
}

/** Writes the install's Terraform root (and, for a release, the module it uses) from its answers. */
export function writeMain(dir: string, a: Answers) {
  writeFileSync(join(dir, "main.tf"), renderMain(a, prepareModule(dir), `${a.project}-tfstate`, images, !!RELEASE));
}
/** The version the install's config points at (what's deployed, once applied). Azure's is kuriko_version. */
export function configuredVersion(dir: string): string | null {
  try {
    return /^(?:version_tag|kuriko_version)\s*=\s*"([^"]+)"/m.exec(readFileSync(join(dir, "terraform.tfvars"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function inState(dir: string, address: string) {
  try {
    return (await run("terraform", ["state", "list"], { cwd: dir })).split("\n").includes(address);
  } catch {
    return false;
  }
}

/** Kuriko's version is the checkout's commit: images, config and module all come from it. */
export async function versionTag(allowDirty?: boolean) {
  if (RELEASE) return RELEASE.version;
  const sha = (await run("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO })).trim();
  const dirty = (await run("git", ["status", "--porcelain"], { cwd: REPO })).trim();
  if (!dirty) return sha;
  if (!allowDirty) throw new Error("The Kuriko checkout has uncommitted changes, so its version isn't a commit. Commit them, or pass --allow-dirty.");
  return `${sha}-dirty-${Date.now().toString(36)}`;
}

/** One line per commit from one version to another, newest first (empty if git can't tell). */
export async function commitsBetween(from: string, to: string): Promise<string[]> {
  const clean = (v: string) => v.replace(/-dirty-.*$/, "");
  try {
    const out = await run("git", ["log", "--oneline", "--no-decorate", `${clean(from)}..${clean(to)}`], { cwd: REPO });
    return out.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Plans into a saved file, refusing anything that would delete or replace an existing resource, and
 * hands it to `use`. The file is removed afterwards, whatever happens: a saved plan can hold
 * sensitive values, and the install folder is committed whole (offerCommit).
 */
async function withPlan<T>(dir: string, name: string, targets: string[] | null, use: (file: string, plan: PlanJson) => Promise<T>): Promise<T> {
  const file = `.kuriko-${name}.plan`;
  try {
    await run("terraform", ["plan", "-input=false", ...(targets ?? []).map((t) => `-target=${t}`), `-out=${file}`], { cwd: dir, env: terraformEnv });
    const plan = await runJson<PlanJson>("terraform", ["show", "-json", file], { cwd: dir });
    const deletes = planDeletes(plan);
    if (deletes.length)
      throw new Error(`This would delete or replace existing resources, which Kuriko never does on its own:\n${deletes.map((d) => `  ${d}`).join("\n")}\nNothing was changed.`);
    return await use(file, plan);
  } finally {
    rmSync(join(dir, file), { force: true });
  }
}

/** Plans (see withPlan), to show what would change. Nothing is changed, and no plan is left behind. */
export const makePlan = (dir: string, name: string, targets: string[] | null): Promise<{ plan: PlanJson }> =>
  withPlan(dir, name, targets, async (_file, plan) => ({ plan }));

/** Plans and applies (see withPlan). The caller has already shown the admin what this does. */
export async function applyPlan(dir: string, name: string, targets: string[] | null) {
  await withPlan(dir, name, targets, async (file, plan) => {
    // Ephemeral values aren't kept in the plan file, so the apply gets them again.
    if (planChanges(plan).length) await run("terraform", ["apply", "-input=false", file], { cwd: dir, env: terraformEnv });
  });
}

/** applyPlan, waiting out the minute or two a new project or newly enabled API takes to settle. */
export async function applySettled(dir: string, name: string, targets: string[] | null) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await applyPlan(dir, name, targets);
    } catch (e) {
      if (!(e instanceof CommandError && stillPropagating(e.stderr)) || attempt >= 8) throw e;
      // Not printed: this can run in the background while the admin is typing.
      await new Promise((r) => setTimeout(r, 20_000));
    }
  }
}

/** Runs the migrate job (optionally with other arguments) in the cloud, as kuriko-migrate. */
export async function job(a: Where, name: string, args: string[] | undefined, what: string) {
  let r = await spinning(`${what}, in the cloud`, () => runJobIn(a, name, args));
  // A job that never started ran nothing, so trying again is safe. The usual reason is a grant made
  // moments before (a new identity's secret or database access) that hasn't reached the job yet.
  // One that ran out of time did start, and would only run out again: that's reported, not retried.
  const neverStarted = () => r.code === null && !r.logs.some((l) => /timeout/i.test(l));
  for (let attempt = 1; neverStarted() && attempt <= 3; attempt++) {
    warn(`${what} didn't start (${r.logs[0] ?? "no reason given"}); trying again in a minute.`);
    await new Promise((res) => setTimeout(res, 60_000));
    r = await spinning(`${what}, in the cloud (again)`, () => runJobIn(a, name, args));
  }
  if (r.code !== 0) throw new Error(`${what} failed in the cloud:\n${r.logs.slice(-10).map((l) => `  ${l}`).join("\n")}`);
  done(what);
}

export const IMAGES = [
  ["gateway", "apps/gateway/Dockerfile", null],
  ["web", "apps/web/Dockerfile", null],
  ["web-migrate", "apps/web/Dockerfile", "migrate"],
] as const;

/** Builds and pushes Kuriko's images for `version`, skipping any already in the registry. */
export async function buildImages(region: string, registry: string, version: string) {
  await run("gcloud", ["auth", "configure-docker", `${region}-docker.pkg.dev`, "--quiet"]);
  for (const [name, file, target] of IMAGES) {
    const ref = `${registry}/${name}:${version}`;
    if (await gcp.imageExists(ref)) {
      done(`${name} (already pushed)`);
      continue;
    }
    await spinning(`Building and pushing ${name}`, () =>
      run("docker", ["buildx", "build", "--platform", "linux/amd64", "-f", file, ...(target ? ["--target", target] : []), "-t", ref, "--push", "."], { cwd: REPO }),
    );
    done(name);
  }
}

/**
 * Release installs pull Kuriko's private images through their own Artifact Registry, with an access
 * key for the install: a free one made here after signing in (keys.ts), or one pasted. The key goes straight into the install's Secret
 * Manager, where only Artifact Registry's service account can read it. Checked every run, so a
 * revoked key is caught before anything changes.
 */
export async function ensureReleaseAccess(a: Answers, version: string): Promise<ReleaseImages> {
  const store: KeyStore = {
    name: "Secret Manager",
    readers: "only Artifact Registry can read it",
    has: async () => !!(await gcp.secretHasVersion(a.project, RELEASE_TOKEN_SECRET)),
    read: () => gcp.readSecret(a.project, RELEASE_TOKEN_SECRET),
    store: (key) => gcp.storeSecret(a.project, RELEASE_TOKEN_SECRET, key),
  };
  const { reportId } = await ensureAccessKey(a, version, store);
  await spinning("Setting up Artifact Registry's service account", () => gcp.ensureServiceIdentity(a.project, "artifactregistry.googleapis.com"));
  const tokenVersion = await gcp.latestSecretVersion(a.project, RELEASE_TOKEN_SECRET);
  if (!tokenVersion) throw new Error(`${RELEASE_TOKEN_SECRET} has no enabled version.`);
  return {
    upstream: RELEASE_REGISTRY.upstream,
    owner: RELEASE_REGISTRY.owner,
    username: a.releaseUsername!,
    tokenSecret: RELEASE_TOKEN_SECRET,
    tokenVersion,
    reportId,
  };
}

/** Where an install keeps its access key (RELEASE_TOKEN_SECRET): Secret Manager, or Kuriko's Key Vault. */
export interface KeyStore {
  name: string;
  /** Who can read it there, for the explanation. */
  readers: string;
  has(): Promise<boolean>;
  read(): Promise<string>;
  store(key: string): Promise<void>;
}

/**
 * The install's access key to Kuriko's images: the stored one if it still works for `version`, or a new
 * one (made, or pasted) checked and stored. Sets a.releaseUsername. Returns the usage report's ID.
 */
export async function ensureAccessKey(a: Answers, version: string, keys: KeyStore): Promise<{ reportId: string }> {
  const check = (secret: string) =>
    spinning("Checking access to Kuriko's images", () => gcp.registryAccess(RELEASE_REGISTRY, RELEASE_REGISTRY.username, secret, "gateway", version));
  const stored = await keys.has();
  let ok = false;
  /** The usage report's ID, from whichever key this run ends up with. */
  let reportId = "";
  if (stored && a.releaseUsername === RELEASE_REGISTRY.username) {
    const current = await keys.read();
    const result = await check(current);
    if (result === "ok") {
      ok = true;
      reportId = usageReportId(current);
    }
    else if (result === "missing") throw new Error(`Kuriko ${version} isn't published on ${RELEASE_REGISTRY.host} yet. Use an earlier CLI version, or ask your Kuriko contact.`);
    else if (result === "denied") warn("This install's access key no longer works: it has been revoked. Make a new one, or paste one.");
    else throw new Error(`Couldn't reach ${RELEASE_REGISTRY.host} to check this install's access key. Check your connection and run this again.`);
  } else if (stored && a.releaseUsername) {
    // Installed while Kuriko's images were on ghcr.io, with a registry token Kuriko issued by hand.
    warn(`Kuriko's images now come from ${RELEASE_REGISTRY.host}, which takes an access key instead of the registry token this install has.`);
  }
  if (!ok) {
    manual("Kuriko access key", [
      "Kuriko's images are private. This install pulls them with an access key, one per install.",
      `Keys are free: sign in with GitHub or Google and one is made for ${bold(a.project)}, or paste one you have.`,
      "",
      `It goes straight into this install's ${keys.name} (${RELEASE_TOKEN_SECRET}), where ${keys.readers}.`,
      "It never goes into a file or the installs repo. The key says which install this is; it never stops",
      "a running install. See and revoke your keys with kuriko keys.",
      "",
      "Kuriko sends us a usage report once a day: your Kuriko version, and how many people built tools,",
      "how many tools are published, and how many people opened one. Counts only, never names or data.",
      "Your admins see every report exactly as sent, in Kuriko's admin pages. To send nothing, set",
      "usage_report: off in policy.yaml. The first report waits a day after installing.",
    ]);
    const how = await select("How do you want to get the key?", [
      { label: "Make a free key", value: "make" as const, hint: "sign in with GitHub or Google" },
      { label: "Paste a key I already have", value: "paste" as const, hint: "kuriko_ and 64 letters and digits" },
    ]);
    for (;;) {
      let secret: string;
      if (how === "make") {
        await signedIn(RELEASE_REGISTRY.upstream);
        const made = await spinning(`Making a key for ${a.project}`, () => createKey(RELEASE_REGISTRY.upstream, a.project));
        secret = made.result.key;
      } else {
        secret = (await askSecret("\n   Access key (hidden as you type or paste):")).trim();
        if (!secret) continue;
        // A test registry (KURIKO_REGISTRY_HOST) may use another kind of key.
        if (!RELEASE_REGISTRY.test && !/^kuriko_[0-9a-f]{64}$/.test(secret)) {
          warn("That isn't an access key: they start with kuriko_ and have 64 letters and digits after it. Paste the whole key.");
          continue;
        }
      }
      const result = await check(secret);
      if (result === "denied") {
        if (how === "make") throw new Error(`Kuriko's registry made a key but then refused it. Try again; if it happens again, tell Kuriko.`);
        warn("Kuriko doesn't recognise that key, or it has been revoked. Check you pasted the key for this install, or make a new one with kuriko keys create.");
        continue;
      }
      if (result === "missing") throw new Error(`The key works, but Kuriko ${version} isn't published on ${RELEASE_REGISTRY.host} yet. Use an earlier CLI version, or ask your Kuriko contact.`);
      if (result === "unreachable") {
        warn(`Couldn't reach ${RELEASE_REGISTRY.host} to check the key. Check your connection and try again.`);
        if (how === "make") throw new Error(`Couldn't reach ${RELEASE_REGISTRY.host}. Run kuriko install again; the key it made is listed in kuriko keys (revoke it if you like).`);
        continue;
      }
      await spinning("Storing the access key", () => keys.store(secret));
      a.releaseUsername = RELEASE_REGISTRY.username;
      reportId = usageReportId(secret);
      done(`Access key works and is stored in ${keys.name} (${RELEASE_TOKEN_SECRET})`);
      break;
    }
  } else done(`Kuriko's images ${version}: access checked`);
  return { reportId };
}

/**
 * Remembers an install's config (answers, Terraform root, vendored module) so a dry run or a "no"
 * leaves the installs repo exactly as it was. Returns the function that puts it back.
 */
export function snapshotConfig(dir: string): () => void {
  const files = ["main.tf", "terraform.tfvars", ANSWERS].map((f) => join(dir, f));
  const saved = files.map((f) => (existsSync(f) ? readFileSync(f) : null));
  const module = join(dir, VENDORED_MODULE);
  const backup = existsSync(module) ? mkdtempSync(join(tmpdir(), "kuriko-module-")) : null;
  if (backup) cpSync(module, backup, { recursive: true });
  return () => {
    files.forEach((f, i) => (saved[i] ? writeFileSync(f, saved[i]!) : rmSync(f, { force: true })));
    rmSync(module, { recursive: true, force: true });
    if (backup) cpSync(backup, module, { recursive: true });
  };
}
