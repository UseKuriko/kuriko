// kuriko policy plan|apply: an install's access (roles, data sources, who may use what) lives in
// policy.yaml beside its Terraform, in the installs repo. Plan shows what applying the file would
// change; apply makes the install match it. Both run inside the cloud, through the migrate job, so the
// admin's machine needs no database access. Secrets stay in Secret Manager (or Key Vault, on Azure); the
// file only names them.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readIfExists, writeNew } from "./files.ts";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  DEFAULT_CLIENTS, KNOWN_CLIENTS, clientLabel, knownClient, connectorChanges, describeChange, normalize, policyToFile, secretLabel, secretRefIn, secretsOf, secretsSetting,
  type PolicyChange, type PolicyState,
} from "@kuriko/access";
import { readPolicyFile } from "@kuriko/access/policy-yaml";
import { isKurikoRun, urls, type Answers, type AwsAnswers, type AzureAnswers, type KurikoRun } from "./config.ts";

type AzureInstallAnswers = Answers & { azure: AzureAnswers };
type AwsInstallAnswers = Answers & { aws: AwsAnswers };
import { remotePolicy, remoteTask } from "./kuriko-run.ts";
import * as aws from "./aws.ts";
import * as azure from "./azure.ts";
import * as gcp from "./gcp.ts";
import { chooseWhere, installWhere, isAws, isAzure, isGcp, nameOf, runJobIn, whereFlags, type GcpInstall, type Where } from "./jobs.ts";
import { offerCommit, ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { checkSecretName } from "./secret.ts";
import { chooseInstall } from "./status.ts";
import { inState, loadAnswers } from "./steps.ts";
import { applyDataSourceSecrets, ownVaultSecrets } from "./azure-secrets.ts";
import { applyAwsDataSourceSecrets, awsSourceSecrets } from "./aws-secrets.ts";
import { datasetGrantTerraform } from "./handoff.ts";
import { renderWarehouse, renderWarehouseGrant } from "./warehouse.ts";
import { bold, confirm, dim, done, green, red, say, spinning, step, warn, yellow } from "./ui.ts";

export const POLICY_FILE = "policy.yaml";
export { readPolicyFile, secretsSetting };

const RESULT_PREFIX = "KURIKO_RESULT ";

/**
 * The clients section: every client Kuriko knows, the chosen ones on and the rest commented out, so
 * turning one on later is deleting a #.
 */
export function renderClients(chosen: readonly string[]): string {
  const width = Math.max(...KNOWN_CLIENTS.map((c) => c.id.length));
  // Comments line up whether or not the entry is commented out.
  const about = (c: (typeof KNOWN_CLIENTS)[number]) => `# ${c.name}: ${c.where}${c.notYet ? ` (not yet: ${c.notYet})` : ""}`;
  const line = (c: (typeof KNOWN_CLIENTS)[number]) =>
    chosen.includes(c.id) && !c.notYet ? `  - ${c.id.padEnd(width + 2)}   ${about(c)}` : `  # - ${c.id.padEnd(width)}   ${about(c)}`;
  const others = chosen.filter((c) => !KNOWN_CLIENTS.some((k) => k.id === c));
  const body = [...KNOWN_CLIENTS.map(line), ...others.map((u) => `  - ${u}`)];
  return `# AI apps people may connect to Kuriko with, to build and use tools. Which data someone sees never
# depends on the app: their own access above applies either way. This only decides which apps may
# act on their behalf. Remove the # to allow one; take an app out and it stops working within an hour.
# Any other app that signs in with a client metadata document can be listed by that document's URL:
#   - https://example.com/oauth/client-metadata.json
${chosen.some((c) => !knownClient(c)?.notYet) ? "clients:" : "clients: []   # nobody can connect from an AI app yet"}
${body.join("\n")}
`;
}

/**
 * The policy a new install starts with: its two groups' roles, the chosen AI apps, and no data yet.
 * `groups`: the company's other groups, written in as comments to copy from.
 */
export function renderPolicyFile(a: Pick<Answers, "project" | "adminsGroup" | "buildersGroup" | "clients" | "warehouse" | "host">, groups = ""): string {
  if (a.host === "azure") return azurePolicyFile(renderPolicyFileGcp({ ...a, warehouse: { kind: "none" } }, groups), a);
  if (a.host === "aws") return awsPolicyFile(renderPolicyFileGcp({ ...a, warehouse: { kind: "none" } }, groups));
  return renderPolicyFileGcp(a, groups);
}

/**
 * An AWS install's: the same file, where credentials are in Secrets Manager, groups are as the company's
 * IdP sends them, and there's no BigQuery.
 */
function awsPolicyFile(text: string): string {
  return text
    .replace(/Secret Manager/g, "Secrets Manager")
    .replace(/#   warehouse: +# BigQuery[\s\S]*?#\n(?=#   snowflake:)/, "")
    .replace("is fine); Kuriko's gateway can read only the ones named here.", "is fine); Kuriko's gateway can read only the ones named here and in the\n# Terraform module's data_source_secrets.");
}

/**
 * An Azure install's: the same file, where credentials are in Kuriko's Key Vault, groups are Entra's (by
 * object ID, with their names alongside), and there's no BigQuery.
 */
function azurePolicyFile(text: string, a: Pick<Answers, "adminsGroup" | "buildersGroup"> & { azure?: { adminsName?: string; buildersName?: string } }): string {
  return text
    .replace(/Secret Manager/g, "Key Vault")
    .replace("# Groups (as your sign-in provider names them) -> Kuriko role.", "# Entra groups, by object ID -> Kuriko role.")
    .replace(`  ${a.adminsGroup}: Admin\n`, `  ${a.adminsGroup}: Admin${a.azure?.adminsName ? `     # ${a.azure.adminsName}` : ""}\n`)
    .replace(`  ${a.buildersGroup}: Builder\n`, `  ${a.buildersGroup}: Builder${a.azure?.buildersName ? `   # ${a.azure.buildersName}` : ""}\n`)
    .replace(/#   warehouse: +# BigQuery[\s\S]*?#\n(?=#   snowflake:)/, "")
    .replace("is fine); Kuriko's gateway can read only the ones named here.", "is fine); Kuriko's gateway can read only the ones named here and in the\n# Terraform module's data_source_secrets.");
}

function renderPolicyFileGcp(a: Pick<Answers, "project" | "adminsGroup" | "buildersGroup" | "clients" | "warehouse">, groups = ""): string {
  const warehouse = renderWarehouse(a.warehouse, a.project);
  return `# Who can do what in Kuriko (${a.project}). This file is the source of truth: change it here,
# then run  kuriko policy apply  (it shows the changes and asks first).
# Credentials never go in this file. They live in Secret Manager; a connector only names its secret.

# Groups (as your sign-in provider names them) -> Kuriko role. Admins manage access and see the audit
# log; builders make tools.
# Everyone else who can sign in is a Viewer: they use the tools shared with them.
roles:
  ${a.adminsGroup}: Admin
  ${a.buildersGroup}: Builder

${groups}# Data sources tools can use. Credentials stay in Secret Manager under any name (an existing secret
# is fine); Kuriko's gateway can read only the ones named here.
#
#   warehouse:                  # BigQuery: no credential at all. Whoever manages the dataset grants
#     name: Warehouse           # Kuriko read access; kuriko policy plan prints the Terraform for it
#     kind: bigquery
#     dataset: analytics        # or other-project.analytics
#
#   snowflake:                  # Snowflake: key-pair sign-in, the private key in Secret Manager
#     name: Snowflake
#     kind: snowflake
#     secret: snowflake-kuriko-key
#     account: acme-analytics   # orgname-accountname
#     user: KURIKO_READER
#     role: KURIKO_READ
#     warehouse: COMPUTE_WH
#     database: ANALYTICS
#     schema: PUBLIC
#
#   app-db:                     # Postgres: a read-only user's connection URL, in Secret Manager
#     name: Warehouse
#     kind: postgres
#     secret: warehouse-readonly
#     schema: public
#
#   hubspot:                    # Any JSON API, described here instead of coded. The credential
#     name: HubSpot (company)   # only ever goes to base_url. "(company)" only because the per-person
#                               # HubSpot below sits next to it; with just one, call it plain HubSpot.
#     kind: api
#     base_url: https://api.hubapi.com
#     secret: hubspot-private-app-token
#     auth: bearer              # or basic (the secret is user:password), or header X-Api-Key
#     resources:
#       contacts:
#         path: /crm/v3/objects/contacts?limit=100&properties=email,firstname,lastname
#         rows: results                                   # where the list is in the answer
#         next: { cursor: paging.next.after, param: after }   # or link, { url: ... }, { page: page }
#         fields: { id: id, email: properties.email, name: properties.firstname }   # optional: plain names (tools get only these)
#         add: { path: /crm/v3/objects/contacts, body: { properties: { email: $row.email, firstname: $row.name } } }   # optional: lets tools add rows ($row alone sends every value)
#         item: /crm/v3/objects/contacts/{id}                       # optional: one row, so a row rule can be checked before a change
#         update: { path: /crm/v3/objects/contacts/{id}, body: { properties: $row } }   # optional: lets tools change rows (PATCH)
#         remove: /crm/v3/objects/contacts/{id}                     # optional: lets tools remove rows (DELETE)
#         params: { id: "[0-9]{1,20}" }                             # {id} must match this
#
#   hubspot-personal:           # The same, each person signing in with their own HubSpot account
#     name: HubSpot             # plain: Kuriko already says it uses each person's own account
#     kind: api
#     credentials: per-person
#     base_url: https://api.hubapi.com
#     secret: hubspot-oauth-client-secret     # the OAuth app's client secret
#     oauth:
#       authorize_url: https://app.hubspot.com/oauth/authorize
#       token_url: https://api.hubapi.com/oauth/v1/token
#       client_id: 1a2b3c4d-...
#       scopes: [crm.objects.contacts.read]
#     resources:
#       contacts: { path: /crm/v3/objects/contacts, rows: results, next: { cursor: paging.next.after, param: after } }
${warehouse ? `connectors:\n${warehouse}` : "connectors: {}\n"}
# Who may use which data. group is a Google group email, or everyone (anyone with an email at this
# install's domains whom the IdP lets sign in; guests and partners from elsewhere never can). write includes read.
# A tool only ever gets what its viewer is granted here AND what the tool declared it needs.
# For a per-person source, this says who may use it at all; the source decides what each person sees.
#
#   - group: everyone
#     connector: hubspot
#     resources: [contacts]     # for a database or warehouse: table names, or ["*"] for every table
#     access: write             # only on resources that take new rows (add)
#     mask: []                  # fields that come back hidden
#
# rows limits a grant to some rows: every field must match, a list means any of these, and $me is
# the email of whoever is using the tool. The same tool then shows each person their own rows.
#
#   - group: sales@example.com
#     connector: warehouse
#     resources: [deals]
#     access: read
#     rows:
#       rep_email: $me          # each rep sees only their own deals
#   - group: finance@example.com
#     connector: warehouse
#     resources: [deals]
#     access: read
#     rows:
#       stage: [won, lost]      # finance sees closed deals,
#     mask: [rep_email]         # without who closed them
${renderWarehouseGrant(a.warehouse)}access: []

${renderClients(a.clients ?? DEFAULT_CLIENTS)}
# Whether a change everyone would see waits for a Kuriko admin's review: someone who isn't an admin
# publishing a new version of a tool shared with everyone, or sharing a published one with everyone.
# A tool's pages run with each viewer's own data access, so reviews are where someone looks before
# new code reaches everyone. Admins' own changes, sharing with people and teams, private tools, and
# making a tool private never wait.
#   off        owners publish and share without review (new installs start here)
#   org-wide   reviews on: change this when you want an admin to look first
reviews: off

# Who sees how each tool is used, on its Analytics page. Kuriko counts opens, active minutes and
# changes made through a tool, never what's inside it.
#   people     a tool's owners and Kuriko admins see who uses it; everyone else sees teams (the default)
#   teams      everyone sees teams only (teams are the groups in access above; small ones are combined)
#   off        no Analytics pages, and nothing recorded
analytics: people

# Once a day Kuriko sends the company that makes it a usage report: your Kuriko version, and how many
# people deployed tools, how many tools are published and how many people opened one. Counts only,
# never names or data; admins see each one under Admin > Usage report. On installs running Kuriko's
# released images. Set it to off to send nothing.
usage_report: on

# How many records one person can add through an AI app (over MCP) in 24 hours, across every tool, and, counted
# separately, how many they can change. It limits how much a mistake, or text steering the app, can
# write before someone notices. Adding in a tool's own pages doesn't count. A whole number (0 turns both off), or unlimited. 1000 if left out.
max_records_per_day: 1000
`;
}

const SYMBOL = { add: green("+"), change: yellow("~"), remove: red("-") } as const;

function show(changes: PolicyChange[]) {
  for (const c of changes) say(`    ${SYMBOL[c.op]} ${c.op === "remove" ? red(describeChange(c)) : describeChange(c)}`);
}

/** Runs an admin task in the migrate job and reads back its result line. */
export async function task<T>(a: Where, what: string, args: string[], tooOld = "policy files"): Promise<T> {
  const r = await spinning(what, () => runJobIn(a, "kuriko-migrate", ["scripts/admin.ts", ...args]));
  return jobResult<T>(a, what, r, tooOld);
}

function jobResult<T>(a: Where, what: string, r: { code: number | null; logs: string[] }, tooOld: string): T {
  const line = r.logs.find((l) => l.startsWith(RESULT_PREFIX));
  if (r.code === 0 && line) return JSON.parse(line.slice(RESULT_PREFIX.length)) as T;
  if (r.logs.some((l) => l.includes("Unknown task")))
    throw new Error(`${nameOf(a)} is on a Kuriko version without ${tooOld}. Upgrade it first${isGcp(a) ? ": kuriko upgrade" : ""}`);
  const tail = r.logs.filter((l) => !l.startsWith(RESULT_PREFIX)).slice(-8);
  throw new Error(`${what} failed in the cloud${tail.length ? `:\n${tail.map((l) => `  ${l}`).join("\n")}` : " (no logs yet; try again)"}`);
}

/** What one run's argument can hold: Cloud Run takes more, and then the container fails to start. Azure takes this too. */
const MAX_PAYLOAD = 100_000;

/**
 * Plans or applies a policy inside the install (scripts/policy.ts in the migrate job, which is sent the
 * file), falling back to the admin tasks of installs older than it. The CLI looks after secret access
 * itself, so the job isn't asked to check it.
 */
async function policyJob<T>(a: Where, what: string, want: PolicyState, apply?: { hash: string; by: string }): Promise<T> {
  // Written back out from what was read, so comments in the file never leave this machine.
  const payload = gzipSync(JSON.stringify(policyToFile(want))).toString("base64");
  if (payload.length > MAX_PAYLOAD) throw new Error(`${POLICY_FILE} is too big to send to ${nameOf(a)} (${payload.length} characters compressed, at most ${MAX_PAYLOAD}).`);
  const args = ["scripts/policy.ts", apply ? "apply" : "plan", payload, ...(apply ? [apply.hash, `--by=${apply.by}`] : []), "--access-checked"];
  // ECS takes far less in one run than the other clouds: about 30 KB of policy.yaml.
  if (isAws(a) && aws.overridesSize(args) > aws.MAX_OVERRIDES)
    throw new Error(`${POLICY_FILE} is too big to send to ${nameOf(a)}'s migrate task: ECS takes at most ${aws.MAX_OVERRIDES} characters, and this is ${aws.overridesSize(args)} (compressed).`);
  const state = Buffer.from(JSON.stringify(want)).toString("base64");
  const older = apply ? ["policy-apply", state, apply.by, apply.hash] : ["policy-plan", state];
  const r = await spinning(what, async () => {
    const first = await runJobIn(a, "kuriko-migrate", args);
    // The image has no such script: nothing ran, so asking the old way is safe.
    if (!first.logs.some((l) => /Cannot find module '[^']*scripts\/policy\.ts'/.test(l))) return first;
    return runJobIn(a, "kuriko-migrate", ["scripts/admin.ts", ...older]);
  });
  return jobResult<T>(a, what, r, "policy files");
}

/**
 * kuriko policy pull: for an install Kuriko runs, the policy.yaml it has applied, into its folder, to
 * change and apply. (For an install in your own cloud, the file in the installs repo is already it.)
 */
export async function pullPolicy(opts: { dir?: string; yes?: boolean }) {
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install's policy?", ["installed"]);
  const a = loadAnswers(dir);
  if (!isKurikoRun(a)) throw new Error(`${a.project} runs in your own cloud, so ${shortPath(join(dir, POLICY_FILE))} already is its policy: change it there, then kuriko policy apply.`);
  await gcp.requireSignIn({ gcloudOnly: true });
  const applied = await spinning(`Getting ${a.project}'s ${POLICY_FILE} from Kuriko`, () => remotePolicy(a));
  if (!applied) throw new Error(`${a.project} hasn't applied a ${POLICY_FILE} yet.`);
  const file = join(dir, POLICY_FILE);
  const mine = readIfExists(file);
  if (mine === applied) return done(`${shortPath(file)} is what ${a.project} has applied`);
  if (mine !== null && !opts.yes && !(await confirm(`${shortPath(file)} differs from what ${a.project} has applied. Replace it (your changes there are lost unless they're committed)?`, false))) {
    say("Left as it was.");
    return;
  }
  // Not over changes made while this asked.
  if (readIfExists(file) !== mine) throw new Error(`${shortPath(file)} changed while this asked, so it was left as it is. Run kuriko policy pull again.`);
  writeFileSync(file, applied);
  done(`${shortPath(file)} is what ${a.project} has applied. Change it, then: kuriko policy plan`);
  await offerCommit([file], `Policy for ${a.project}, as applied`);
}

/**
 * `project`, or `cloud: "azure"` with `subscription` and `resourceGroup`: act on an install by where it is,
 * with no install folder (a team that applies the Terraform module itself).
 */
export interface PolicyOptions {
  dir?: string;
  yes?: boolean;
  cloud?: string;
  project?: string;
  region?: string;
  subscription?: string;
  resourceGroup?: string;
  prefix?: string;
  file?: string;
}

/** The install's folder in the installs repo, kept up to date with the team's git. */
async function chooseOwnInstall(dir?: string) {
  await ensureUpToDate(requireInstallsRoot(process.cwd(), dir));
  return chooseInstall(dir, `Which install's policy?`, ["installed"], { partial: "finish it with kuriko install" }, { azure: true, aws: true });
}

export async function policy(mode: "plan" | "apply", opts: PolicyOptions) {
  const byProject = opts.project !== undefined || opts.cloud !== undefined || opts.subscription !== undefined || opts.resourceGroup !== undefined || opts.prefix !== undefined;
  if (byProject && opts.dir) throw new Error("Say which install by where it is (--project, or --cloud azure or aws) or by --dir, not both.");
  if (!byProject && (opts.region || opts.file)) throw new Error("--region and --file go with --project: kuriko policy plan --project <project-id> --file policy.yaml");
  const where = byProject ? chooseWhere(opts, `policy ${mode}`) : null;
  if (byProject && !existsSync(resolve(opts.file ?? POLICY_FILE))) throw new Error(`There's no policy file at ${shortPath(resolve(opts.file ?? POLICY_FILE))}. Say where it is: --file <path>`);

  step("Checking this machine");
  // The install's folder and answers, or just where it is. With a folder Kuriko can also be the one running it.
  const dir = byProject ? null : await chooseOwnInstall(opts.dir);
  const full = dir ? loadAnswers(dir, { azure: true, aws: true }) : null;
  const a: Where = full ? installWhere(full) : where!;
  const remote = full && isKurikoRun(full) ? full : null;
  if (isAzure(a)) await azure.requireSignIn();
  else if (isAws(a)) await aws.requireSignIn();
  else await gcp.requireSignIn(remote || byProject ? { gcloudOnly: true } : {});
  // Where secrets named by their name alone are: the install's project, its Key Vault, or its account and region.
  let store = isGcp(a) ? a.project : "";
  if (isAzure(a)) store = (await azureSecrets(a)).vault;
  else if (isAws(a)) store = (await awsSecrets(a)).store;
  else if (byProject) {
    if (!(await gcp.jobExists(a.project, a.region, "kuriko-migrate"))) throw new Error(`${a.project} has no kuriko-migrate job in ${a.region}. Is Kuriko applied there yet, and is --region the module's region?`);
  } else if (!remote && !(await inState(dir!, "module.kuriko.google_cloud_run_v2_job.migrate"))) throw new Error(`${a.project} isn't fully installed yet. Finish it with kuriko install`);
  const file = byProject ? resolve(opts.file ?? POLICY_FILE) : join(dir!, POLICY_FILE);
  done(`Install ${bold(nameOf(a))} ${dim(byProject ? `(no install folder; ${shortPath(file)})` : `(${shortPath(dir!)}${remote ? ", run by Kuriko" : ""})`)}`);

  let text = readIfExists(file);
  if (text === null) {
    if (byProject) throw new Error(`There's no policy file at ${shortPath(file)}. Say where it is: --file <path>`);
    if (remote) throw new Error(`There's no ${POLICY_FILE} in ${shortPath(dir!)}. Get the one ${nameOf(a)} has applied first: kuriko policy pull --dir ${nameOf(a)}`);
    if (writeNew(file, renderPolicyFile(full!)))
      throw new Error(
        `${nameOf(a)} had no ${POLICY_FILE}, so one was started at ${shortPath(file)} with just the two roles.\n` +
          "  Add any data sources and access this install already has (the plan would remove them otherwise), then run this again.",
      );
    // Made by something else just now: read that one.
    text = readFileSync(file, "utf8");
  }

  step(`Reading ${POLICY_FILE}`);
  const want = readPolicyFile(text, store);
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  done(`${n(want.roles.length, "role rule")}, ${n(want.connectors.length, "data source")}, ${n(want.grants.length, "grant")}, ${n(want.clients.length, "AI app")}`);
  if (!want.clients.length) warn("clients is empty: nobody can connect to Kuriko from an AI app (Claude Code, Codex, …).");

  step("What changes");
  // Inside the install: in your cloud, as you; for one Kuriko runs, at Kuriko, once it's checked you're an admin there.
  const planned = remote
    ? await remoteTask<CloudPlan>(remote, "policy-plan", { file: text }, "Comparing with the install")
    : await planInCloud(a, want);
  const { plan, missing } = planned;
  // With no install folder, the team's Terraform grants secret access (the module's data_source_secrets), so
  // here it's only checked: nothing to give or take away, and what's missing is shown instead. On Azure the
  // module is always what grants it, folder or not.
  // With an Azure install's folder, the list in its main.tf is changed here, for secrets in Kuriko's own vault.
  const ownList = isAzure(a) && full && !remote ? ownVaultSecrets(secretsOf(want), store) : null;
  // On AWS the list takes names and ARNs alike, so with a folder it can always be changed here.
  const awsList = isAws(a) && full ? awsSourceSecrets(secretsOf(want), store) : null;
  const moduleGrants = byProject || (isAzure(a) && !ownList);
  const access: SourceAccess = moduleGrants ? { allow: [], disallow: [] } : planned.access;
  if (missing.length) {
    const own = missing.map((s) => secretLabel(s, store));
    const names = own.join(", ");
    // In the install's own store (named by their name alone), kuriko secret set stores them, on any OS. Not
    // the names it refuses: Kuriko's own (kuriko-*), and full ARNs or paths to secrets kept elsewhere.
    const cloud = isAzure(a) ? "azure" : isAws(a) ? "aws" : "gcp";
    if (full && own.every((n) => checkSecretName(n, cloud) === null))
      throw new Error(`${nameOf(a)} has no secret ${names} yet. Store ${missing.length > 1 ? "each one" : "it"} first (it goes straight to the install's secret store):\n${own.map((n) => `  kuriko secret set ${n} --dir ${full.project}`).join("\n")}`);
    if (isAzure(a)) {
      const [, vault, name] = /^https:\/\/([^.]+)\.vault\.azure\.net\/secrets\/(.+)$/.exec(missing[0]!) ?? [];
      throw new Error(
        `Key Vault has no ${names} (or your account can't see ${missing.length > 1 ? "them" : "it"}). Whoever manages credentials stores it, e.g.:\n` +
          `  read -s TOKEN && printf '%s' "$TOKEN" | az keyvault secret set --vault-name ${vault} --name ${name} --file /dev/stdin -o none && unset TOKEN`,
      );
    }
    if (isAws(a)) {
      const name = missing[0]!.replace(/^arn:[^:]+:secretsmanager:[^:]+:[^:]+:secret:/, "");
      throw new Error(
        `Secrets Manager has no ${names} (or your account can't see ${missing.length > 1 ? "them" : "it"}). Whoever manages credentials creates it, e.g.:\n` +
          `  read -s TOKEN && printf '%s' "$TOKEN" | aws secretsmanager create-secret --region ${a.region} --name ${name} --secret-string file:///dev/stdin --query Name --output text && unset TOKEN`,
      );
    }
    if (!isGcp(a)) throw new Error(`Unreachable: ${nameOf(a)}`);
    if (remote) throw new Error(`${a.project} has no secret ${names} yet. Store ${missing.length > 1 ? "each one" : "it"} first (it goes straight to your install's Secret Manager):\n${missing.map((s) => `  kuriko secret set ${s.split("/").pop()} --dir ${a.project}`).join("\n")}`);
    const [project, name] = missing[0]!.split("/").filter((_, i) => i % 2 === 1);
    throw new Error(
      `Secret Manager has no ${names} (or your account can't see ${missing.length > 1 ? "them" : "it"}). Whoever manages credentials creates it, e.g.:\n` +
        `  read -s TOKEN && printf '%s' "$TOKEN" | gcloud secrets create ${name} --project ${project} --data-file=- && unset TOKEN`,
    );
  }
  const secrets = secretsOf(want);
  if (secrets.length) done(`Secrets exist: ${secrets.map((s) => secretLabel(s, store)).join(", ")}`);
  const have: PolicyState = { roles: [], grants: [], clients: [], reviews: want.reviews, analytics: want.analytics, usageReport: want.usageReport, maxRecordsPerDay: want.maxRecordsPerDay, connectors: plan.connectors };
  // BigQuery datasets are the company's own, so they're checked as you, from here, either way.
  const datasets = !isGcp(a) ? null : await spinning("Checking which BigQuery datasets the gateway can read", () => datasetAccess(a, have, want));
  if (plan.lastApply) say(dim(`  Last applied ${new Date(plan.lastApply.at).toLocaleString()} by ${plan.lastApply.appliedBy}`));
  else say(dim("  This would be the first apply. After it, access changes only go through this file."));
  if (moduleGrants) showSecretAccess(store, secrets, planned.access.allow, planned.access.disallow, dir ? join(dir, "main.tf") : null);
  const nothing = !plan.changes.length && !access.allow.length && !access.disallow.length;
  if (nothing) {
    done(`${nameOf(a)} already matches ${POLICY_FILE}.`);
    if (mode === "plan" || plan.lastApply) return;
  }
  // Say exactly what differs in a changed data source (worked out here, from the live settings the plan sent back).
  show(plan.changes);
  // Only Kuriko's gateway is ever given a data source's secret, and only the ones in the file.
  for (const s of access.allow) say(`    ${SYMBOL.add} the gateway can read secret ${secretLabel(s, store)}`);
  for (const s of access.disallow) say(`    ${SYMBOL.remove} ${red(`the gateway can no longer read secret ${secretLabel(s, store)}`)}`);
  // Per-person sources: the source's OAuth app must send people back here.
  const perPerson = want.connectors.filter((c) => c.mode === "delegated");
  if (perPerson.length) {
    const at = isAzure(a) ? await azureUrls(a) : isAws(a) ? await awsUrls(a) : await gcpUrls(a, remote);
    if (at) {
      const gw = at.mcp.replace(/\/mcp$/, "");
      for (const c of perPerson) say(dim(`  ${c.id}: set the OAuth redirect URI to ${gw}/connect/callback; people connect at ${at.web}/connect/${c.id}`));
    }
  }
  const removals = plan.changes.filter((c) => c.op === "remove").length + access.disallow.length;
  const lost = plan.changes.filter((c) => c.op === "remove" && (c.kind === "role" || c.kind === "grant")).length; // people lose something
  const gone = plan.changes.filter((c) => c.op === "remove" && c.kind === "connector").length;
  if (lost) warn(`${lost} role${lost === 1 ? " or grant is" : "s or grants are"} removed: people lose that access on their next request.`);
  if (gone) warn(`${gone} data source${gone === 1 ? " is" : "s are"} removed: tools using ${gone === 1 ? "it" : "them"} stop getting its data, and everyone's own connections to ${gone === 1 ? "it" : "them"} are deleted.`);
  const apps = plan.changes.filter((c): c is Extract<PolicyChange, { kind: "client" }> => c.kind === "client" && c.op === "remove");
  if (apps.length)
    warn(`${apps.map((c) => clientLabel(c.client)).join(", ")} can't sign anyone in any more, and ${apps.length === 1 ? "its" : "their"} current sessions stop within an hour. People's access is unchanged in the apps that remain.`);
  if (access.disallow.length) warn(`Kuriko gives up ${access.disallow.length === 1 ? "a secret" : "secrets"} the file no longer names. Nobody loses access; the secret${access.disallow.length === 1 ? " itself is" : "s themselves are"} kept.`);
  if (datasets && isGcp(a)) showDatasetAccess(a, datasets);
  if (mode === "plan") {
    const again = byProject ? ` ${whereFlags(a, opts.region)} --file ${shortPath(file)}` : "";
    say(`\n${dim(`Plan only: nothing was changed. Apply with: kuriko policy apply${again}`)}`);
    return;
  }
  if (!opts.yes && !(await confirm(`\nApply ${nothing ? `${POLICY_FILE} (no changes; records it as the source of truth)` : "these changes"}?`, !removals))) {
    say("Nothing was changed.");
    return;
  }

  // Grants come before the apply that uses them (a secret the file no longer names goes in the same step).
  if (ownList && (access.allow.length || access.disallow.length)) {
    await spinning(`Changing data_source_secrets in ${shortPath(join(dir!, "main.tf"))} and applying it`, () => applyDataSourceSecrets(dir!, full as AzureInstallAnswers, ownList));
    done(`The gateway reads exactly the secrets ${POLICY_FILE} names ${dim("(new access can take a few minutes to reach it)")}`);
  }
  if (awsList && (access.allow.length || access.disallow.length)) {
    await spinning(`Changing data_source_secrets in ${shortPath(join(dir!, "main.tf"))} and applying it`, () => applyAwsDataSourceSecrets(dir!, full as AwsInstallAnswers, awsList));
    done(`The gateway reads exactly the secrets ${POLICY_FILE} names ${dim("(the gateway restarts with the new list)")}`);
  }
  if (isAws(a)) say(dim("  The apply waits for CloudTrail to show who started it: usually a few minutes, at most twenty."));
  const { changes: applied, by } = remote
    ? await remoteTask<{ changes: PolicyChange[]; by: string }>(remote, "policy-apply", { file: text, hash: plan.hash }, "Applying")
    : await applyInCloud(a, want, plan.hash, isAzure(a) ? await azure.account() : isAws(a) ? await aws.callerArn() : await gcp.account(), access);
  const result = { changes: applied };
  const total = result.changes.length + access.allow.length + access.disallow.length;
  done(`${nameOf(a)} matches ${POLICY_FILE} (${total} change${total === 1 ? "" : "s"}, recorded in the audit log as ${by})`);
  if (access.allow.length && isGcp(a)) say(dim("  New secret access can take a minute or two to reach Google's servers."));
  if (!byProject) await offerCommit([file], `Policy for ${nameOf(a)}: ${result.changes.length ? result.changes.map(describeChange).slice(0, 3).join("; ") + (result.changes.length > 3 ? "; …" : "") : "first apply"}`);
}

interface Plan {
  hash: string;
  changes: PolicyChange[];
  /** The install's current data sources. */
  connectors: PolicyState["connectors"];
  lastApply: { at: string; appliedBy: string } | null;
}

/** What planning found inside the install: the plan, the gateway's secret access to change, secrets that don't exist. */
export interface CloudPlan {
  plan: Plan;
  access: SourceAccess;
  missing: string[];
}

/**
 * The parts of a plan that run inside the install: the secrets the file names exist, the install's
 * own comparison (policy-plan), and which secrets the gateway must be let read or stop reading. Runs
 * as whoever can act in the install's project: an admin in their own cloud, or Kuriko's provisioner.
 */
export async function planInCloud(a: Where, want: PolicyState): Promise<CloudPlan> {
  const missing: string[] = [];
  await spinning("Checking the secrets it names exist", async () => {
    const exists = isAzure(a) ? keyVaultSecretExists() : isAws(a) ? async (s: string) => (await aws.secretState(a, s)) === "exists" : gcp.secretExists;
    for (const s of secretsOf(want)) if (!(await exists(s))) missing.push(s);
  });
  const empty: SourceAccess = { allow: [], disallow: [] };
  if (missing.length) return { plan: { hash: "", changes: [], connectors: [], lastApply: null }, access: empty, missing };
  const plan = await policyJob<Plan>(a, "Comparing with the install, in the cloud", want);
  // Older installs compared field order too, so an identical data source could look changed: drop those.
  plan.changes = plan.changes.filter((c) => {
    if (c.kind !== "connector" || c.op !== "change") return true;
    const h = plan.connectors.find((x) => x.id === c.id);
    const w = want.connectors.find((x) => x.id === c.id);
    if (!h || !w) return true;
    const only = (c: PolicyState["connectors"][number]) => normalize({ roles: [], grants: [], clients: [], reviews: "org-wide", analytics: "people", usageReport: "on", maxRecordsPerDay: 1000, connectors: [c] }).connectors[0]!;
    const diff = connectorChanges(only(h), only(w));
    if (diff[0] === "(settings differ only in form)") return false;
    c.summary = `${w.name}: ${diff.join("; ")}`;
    return true;
  });
  const have: PolicyState = { roles: [], grants: [], clients: [], reviews: want.reviews, analytics: want.analytics, usageReport: want.usageReport, maxRecordsPerDay: want.maxRecordsPerDay, connectors: plan.connectors };
  const access = await spinning("Checking which secrets the gateway can read", () =>
    isAzure(a)
      ? azureSecrets(a).then((s) => listedAccess(s.listed, secretsOf(want)))
      : isAws(a)
        ? awsSecrets(a).then((s) => listedAccess(s.listed, secretsOf(want), true))
        : sourceAccess(a, have, want),
  );
  return { plan, access, missing };
}

/**
 * Applies the file inside the install: new secret access first, then the install's own apply (which
 * refuses if anything changed since the plan with `hash`), then old access taken away. Without
 * `access` (Kuriko's provisioner, which never takes a plan's word for it) it plans again first.
 */
export async function applyInCloud(a: Where, want: PolicyState, hash: string, by: string, access?: SourceAccess): Promise<{ changes: PolicyChange[]; by: string }> {
  if (!access) {
    const fresh = await planInCloud(a, want);
    if (fresh.missing.length) throw new Error(`The install has no secret ${fresh.missing.join(", ")} any more.`);
    if (fresh.plan.hash !== hash) throw new Error("The install changed since that plan (someone else applied, or the file differs). Run kuriko policy plan again.");
    access = fresh.access;
  }
  // On Azure and AWS only the module grants secret access, so there's never any to give or take here.
  if (isGcp(a)) await giveAccess(a, access);
  const result = await policyJob<{ changes: PolicyChange[]; appliedBy?: string }>(a, "Applying, in the cloud", want, { hash, by });
  if (isGcp(a)) await takeAccess(a, access);
  // What the audit log says: the install's own account of who, where it gives one.
  return { changes: result.changes, by: result.appliedBy ?? by };
}

export const gatewayEmail = (a: Pick<Answers, "project">) => `kuriko-gateway@${a.project}.iam.gserviceaccount.com`;
export const gatewayMember = (a: Pick<Answers, "project">) => `serviceAccount:${gatewayEmail(a)}`;

/** BigQuery datasets a policy names, as project.dataset (datasets named without a project are the install's). */
export const datasetsOf = (s: PolicyState, project: string) =>
  [...new Set(s.connectors.filter((c) => c.kind === "bigquery").map((c) => `${(c.config.project as string | undefined) ?? project}.${c.config.dataset}`))].sort();
const splitDataset = (d: string) => d.split(".") as [string, string];

export type SourceAccess = { allow: string[]; disallow: string[] };

/**
 * Which secrets the gateway must be let read, and which it should no longer read because the file
 * stopped naming them. Only ever about the gateway's own identity.
 */
async function sourceAccess(a: GcpInstall, have: PolicyState, want: PolicyState): Promise<SourceAccess> {
  const wantSecrets = secretsOf(want);
  const allow: string[] = [];
  for (const s of wantSecrets) if (!(await gcp.canReadSecret(s, gatewayMember(a)))) allow.push(s);
  const disallow: string[] = [];
  for (const s of secretsOf(have))
    if (s.startsWith("projects/") && !wantSecrets.includes(s) && (await gcp.secretExists(s)) && (await gcp.canReadSecret(s, gatewayMember(a)))) disallow.push(s);
  return { allow, disallow };
}

type DatasetAccess = { waiting: string[]; unknown: string[]; unused: string[] };

/**
 * BigQuery datasets the file names that the gateway can't read yet (or that the admin can't see
 * enough to tell), and ones it no longer names. Changes nothing: whoever manages the data grants it.
 */
async function datasetAccess(a: GcpInstall, have: PolicyState, want: PolicyState): Promise<DatasetAccess> {
  const wanted = datasetsOf(want, a.project);
  const out: DatasetAccess = { waiting: [], unknown: [], unused: datasetsOf(have, a.project).filter((d) => !wanted.includes(d)) };
  for (const d of wanted) {
    const state = await gcp.datasetAccess(...splitDataset(d), gatewayEmail(a), { quotaProject: a.project });
    if (state === "missing") throw new Error(`BigQuery has no dataset ${d} (or your account can't see it). Check the dataset in ${POLICY_FILE}.`);
    if (state === "not-readable") out.waiting.push(d);
    if (state === "unknown") out.unknown.push(d);
  }
  return out;
}

/** What the data's owners need to add, as Terraform for their own config. */
function showDatasetAccess(a: GcpInstall, d: DatasetAccess) {
  const need = [...d.waiting, ...d.unknown];
  if (d.waiting.length) warn(`Kuriko can't read ${d.waiting.join(", ")} yet. Tools get "no access yet" from ${d.waiting.length === 1 ? "it" : "them"} until it's granted.`);
  if (d.unknown.length) warn(`Couldn't check who can read ${d.unknown.join(", ")} (your account can't see ${d.unknown.length === 1 ? "its" : "their"} access). If reads fail, it needs this grant.`);
  if (need.length) {
    say(dim(`  Whoever manages ${need.length === 1 ? "that dataset" : "those datasets"} adds this to their Terraform (Kuriko never changes data it doesn't own):\n`));
    say(datasetGrantTerraform(need, gatewayEmail(a)).split("\n").map((l) => `    ${l}`).join("\n"));
    say("");
  }
  if (d.unused.length) say(dim(`  No longer named here, so their grant to Kuriko can be removed: ${d.unused.join(", ")}`));
}

/**
 * For an install whose secret access is in the team's own Terraform: secrets the file names that the gateway
 * can't read yet, and ones it no longer names. Changes nothing, like datasets: the module's list is what grants.
 */
function showSecretAccess(store: string, wanted: readonly string[], waiting: readonly string[], unused: readonly string[], mainTf: string | null = null) {
  if (waiting.length) {
    const names = waiting.map((s) => secretLabel(s, store)).join(", ");
    warn(`Kuriko can't read ${names} yet. Data sources using ${waiting.length === 1 ? "it" : "them"} get "no access yet" until it's granted.`);
    say(dim(`  Add this to the Kuriko module in ${mainTf ? shortPath(mainTf) : "your Terraform"} (it lets the gateway read exactly the secrets the file names)${mainTf ? ", then apply it" : ""}:\n`));
    say(`    ${secretsSetting(wanted, store)}`);
    say("");
  }
  if (unused.length) say(dim(`  No longer named here, so the module's data_source_secrets can drop: ${unused.map((s) => secretLabel(s, store)).join(", ")}`));
}

/** As applyInitialPolicy, for an Azure or AWS install: its data sources' secret access is the module's, never given here. */
async function applyInitialModulePolicy(a: Answers, file: string) {
  const at = installWhere(a);
  const store = isAzure(at) ? (await azureSecrets(at)).vault : isAws(at) ? (await awsSecrets(at)).store : "";
  const want = readPolicyFile(readFileSync(file, "utf8"), store);
  const plan = await policyJob<Plan>(at, "Reading the install's access, in the cloud", want);
  if (plan.lastApply) return done(`Access comes from ${POLICY_FILE} (change it with kuriko policy apply)`);
  if (isAws(at)) say(dim("  The apply waits for CloudTrail to show who started it: usually a few minutes, at most twenty."));
  await policyJob(at, `Applying ${POLICY_FILE}, in the cloud`, want, { hash: plan.hash, by: isAws(at) ? await aws.callerArn() : await azure.account() });
  done(`Roles for your two groups, from ${POLICY_FILE}`);
}

/** Where people connect to per-person sources, and where those sources send them back: the gateway's and kuriko-web's addresses. */
async function gcpUrls(a: GcpInstall, remote: KurikoRun | null): Promise<{ mcp: string; web: string } | null> {
  if (remote?.managed.mcp && remote.managed.web) return { mcp: remote.managed.mcp, web: remote.managed.web };
  const number = remote ? null : (await gcp.project(a.project))?.number;
  return number ? urls(a, number) : null;
}
async function azureUrls(a: azure.AzureInstall): Promise<{ mcp: string; web: string } | null> {
  const fqdn = async (app: string) => (await azure.containerApp(a, app)).properties?.configuration?.ingress?.fqdn;
  const [gateway, web] = [await fqdn("kuriko-gateway"), await fqdn("kuriko-web")];
  return gateway && web ? { mcp: `https://${gateway}/mcp`, web: `https://${web}` } : null;
}

async function awsUrls(a: aws.AwsInstall): Promise<{ mcp: string; web: string } | null> {
  const d = await aws.taskDefinition(a, "migrate");
  const [mcp, web] = d ? [aws.taskSetting(d, "KURIKO_GATEWAY_RESOURCE"), aws.taskSetting(d, "BETTER_AUTH_URL")] : [];
  return mcp && web ? { mcp, web } : null;
}

/**
 * An AWS install's secrets, from its migrate task's definition, as the module set it up: where a secret
 * named by its name alone is (the install's account and region, as a partial ARN), and the secrets
 * data_source_secrets lets the gateway read, in the same form as the file's.
 */
export async function awsSecrets(a: aws.AwsInstall): Promise<{ store: string; listed: string[] }> {
  const d = await aws.taskDefinition(a, "migrate");
  if (!d) throw new Error(`${a.prefix} has no migrate task in ${a.region}. Is Kuriko applied there yet, and are --prefix and --region the module's?`);
  const region = aws.taskSetting(d, "KURIKO_AWS_REGION");
  const account = aws.taskSetting(d, "KURIKO_AWS_ACCOUNT");
  if (!region || !account) throw new Error(`${a.prefix}'s migrate task doesn't say which account it's in. Apply a newer version of the module first.`);
  const store = aws.secretArnPrefix(region, account);
  const listed = (JSON.parse(aws.taskSetting(d, "KURIKO_DATA_SOURCE_SECRETS") ?? "[]") as string[]).map(secretRefIn(store));
  return { store, listed };
}

/**
 * An Azure install's secrets, from its migrate job, as the module set it up: Kuriko's own vault, and the
 * secrets data_source_secrets lets the gateway read (the module gives the job the same list).
 */
export async function azureSecrets(a: azure.AzureInstall): Promise<{ vault: string; listed: string[] }> {
  const j = await azure.job(a, "kuriko-migrate");
  if (!j) throw new Error(`${a.resourceGroup} has no kuriko-migrate job. Is Kuriko applied there yet, and is it the module's resource group?`);
  const vault = azure.jobSetting(j, "KURIKO_AZURE_KEY_VAULT")?.replace(/\/$/, "");
  if (!vault) throw new Error(`${a.resourceGroup}'s kuriko-migrate job doesn't say which Key Vault is Kuriko's. Apply a newer version of the module first.`);
  const listed = JSON.parse(azure.jobSetting(j, "KURIKO_DATA_SOURCE_SECRETS") ?? "[]") as string[];
  return { vault, listed };
}

/**
 * On Azure and AWS, the gateway reads exactly the secrets the module's data_source_secrets lists, so access is
 * that list compared with the file's: which to add, and which it can drop. Key Vault addresses ignore case;
 * Secrets Manager's names don't.
 */
export function listedAccess(listed: readonly string[], wanted: readonly string[], caseMatters = false): SourceAccess {
  const key = (s: string) => (caseMatters ? s : s.toLowerCase()).replace(/\/$/, "");
  const has = new Set(listed.map(key));
  const named = new Set(wanted.map(key));
  return { allow: wanted.filter((s) => !has.has(key(s))), disallow: listed.filter((s) => !named.has(key(s))) };
}

/**
 * Whether a Key Vault secret exists, by its address, reading each vault's list of names once (names
 * only: never a value). One the person can't list counts as missing, as with Secret Manager.
 */
function keyVaultSecretExists() {
  const vaults = new Map<string, Promise<string[]>>();
  return async (ref: string) => {
    const m = /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net\/secrets\/([A-Za-z0-9-]+)$/i.exec(ref);
    if (!m) return false;
    const vault = m[1]!.toLowerCase();
    if (!vaults.has(vault)) vaults.set(vault, azure.secretNames(vault).catch(() => []));
    return (await vaults.get(vault)!).some((n) => n.toLowerCase() === m[2]!.toLowerCase());
  };
}

/** New secret access first, so nothing is briefly unreadable... */
async function giveAccess(a: GcpInstall, access: SourceAccess) {
  if (access.allow.length)
    await spinning("Letting the gateway read the new secrets", async () => {
      for (const s of access.allow) await gcp.allowSecret(s, gatewayMember(a));
    });
}
/** ...and old access taken away only once nothing uses it. */
async function takeAccess(a: GcpInstall, access: SourceAccess) {
  if (access.disallow.length)
    await spinning("Taking away the gateway's access to secrets no longer used", async () => {
      for (const s of access.disallow) await gcp.disallowSecret(s, gatewayMember(a));
    });
}

/**
 * For kuriko upgrade: the gateway reads exactly the secrets policy.yaml names, granted one by one
 * (older versions read any kuriko-connector-* secret). Only adds access; apply takes it away.
 */
export async function ensureSecretAccess(a: Answers, dir: string) {
  const file = join(dir, POLICY_FILE);
  if (!existsSync(file)) return [];
  const want = secretsOf(readPolicyFile(readFileSync(file, "utf8"), a.project));
  const added: string[] = [];
  for (const s of want)
    if ((await gcp.secretExists(s)) && !(await gcp.canReadSecret(s, gatewayMember(a)))) {
      await gcp.allowSecret(s, gatewayMember(a));
      added.push(s);
    }
  return added;
}

/**
 * For kuriko install: starts the install's policy.yaml (its two roles) and applies it, so the file is
 * the source of truth from day 0. Re-running install leaves a policy that's been applied alone.
 */
export async function applyInitialPolicy(a: Answers, dir: string, groups = "") {
  const file = join(dir, POLICY_FILE);
  writeNew(file, renderPolicyFile(a, groups));
  if (a.host === "azure" || a.host === "aws") return applyInitialModulePolicy(a, file);
  const want = readPolicyFile(readFileSync(file, "utf8"), a.project);
  const plan = await policyJob<Plan>(a, "Reading the install's access, in the cloud", want);
  if (plan.lastApply) return done(`Access comes from ${POLICY_FILE} (change it with kuriko policy apply)`);
  // A warehouse chosen at install is in the file already: Snowflake's key is in this project, so the
  // gateway is let read it; BigQuery datasets are granted by whoever manages them (shown, not changed).
  const have: PolicyState = { roles: [], grants: [], clients: [], reviews: want.reviews, analytics: want.analytics, usageReport: want.usageReport, maxRecordsPerDay: want.maxRecordsPerDay, connectors: plan.connectors };
  await giveAccess(a, await spinning("Checking which secrets the gateway can read", () => sourceAccess(a, have, want)));
  const datasets = await spinning("Checking which BigQuery datasets the gateway can read", () => datasetAccess(a, have, want));
  await policyJob(a, `Applying ${POLICY_FILE}, in the cloud`, want, { hash: plan.hash, by: await gcp.account() });
  done(`Roles for your two groups${want.connectors.length ? `, and ${want.connectors.map((c) => c.name).join(", ")}` : ""}, from ${POLICY_FILE}`);
  showDatasetAccess(a, datasets);
}
