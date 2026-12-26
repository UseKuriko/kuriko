// An install's access policy as a file (policy.yaml in the installs repo): who gets which role, which
// data sources exist, and who may use what. The file is the source of truth; `kuriko policy apply`
// makes the install match it. This module checks a parsed file and works out what applying it changes.
// Pure: reading the YAML is policy-yaml.ts, reading and writing the database is @kuriko/db.
import { checkApi } from "./api-source.ts";
import { DEFAULT_CLIENTS, SUPPORTED_CLIENTS, clientLabel, isClientDocumentUrl, knownClient } from "./clients.ts";
import { EVERYONE } from "./policy.ts";
import { checkRule, describeRule, type RowRule } from "./rows.ts";
import type { Access, Role } from "./types.ts";

/** An install's policy, normalized so two of them compare by value. */
export interface PolicyState {
  roles: { group: string; role: Role }[];
  connectors: PolicyConnector[];
  grants: PolicyGrant[];
  /** MCP clients people may sign in with: known names (claude-code, codex, …) or metadata document URLs. */
  clients: string[];
  /**
   * Whether a change everyone would see waits for an admin (security review S7): "org-wide" (the
   * default) for a non-admin publishing an org-wide tool or sharing a published one, or "off".
   */
  reviews: Reviews;
  /**
   * Who sees how a tool is used, on its Analytics page: "people" (the default: its owners and admins
   * see who, everyone else who can open it sees teams), "teams" (everyone sees only teams), or "off"
   * (no page, and nothing recorded).
   */
  analytics: Analytics;
  /**
   * Whether the install sends Kuriko the company its daily usage report, counts only
   * (docs/telemetry.md): "on" (the default) or "off".
   */
  usageReport: UsageReportSetting;
  /**
   * How many records one person may add through an AI app (MCP) in 24 hours, across every tool, and, counted
   * separately, how many they may change. 1,000 unless set.
   */
  maxRecordsPerDay: RecordsPerDay;
}

export type RecordsPerDay = number | "unlimited";
export const DEFAULT_MAX_RECORDS_PER_DAY = 1000;
export const isRecordsPerDay = (v: unknown): v is RecordsPerDay => v === "unlimited" || (Number.isSafeInteger(v) && (v as number) >= 0);

export type Reviews = "org-wide" | "off";
export const REVIEWS: readonly Reviews[] = ["org-wide", "off"];
export type UsageReportSetting = "on" | "off";
export type Analytics = "people" | "teams" | "off";
export const ANALYTICS: readonly Analytics[] = ["people", "teams", "off"];

export interface PolicyGrant {
  group: string;
  connector: string;
  resources: string[];
  access: Access;
  mask: string[];
  /** Only these rows (rows.ts); missing: every row. */
  rows?: RowRule;
}

/**
 * How Kuriko reaches a data source. service: one shared credential from Secret Manager. identity:
 * Kuriko's own cloud identity, given access to just that data (BigQuery), so no credential exists.
 * delegated: each person connects their own account, and the source's own permissions apply.
 */
export type CredentialMode = "service" | "identity" | "delegated";

export interface PolicyConnector {
  id: string;
  name: string;
  kind: string;
  mode: CredentialMode;
  /** The shared credential (service), the OAuth client's secret (delegated), or null (identity). */
  secretRef: string | null;
  config: Record<string, unknown>;
}

/** In a grant's resources: every table of a database or dataset, including ones added later. */
export const ALL_TABLES = "*";

export class PolicyFileError extends Error {
  override name = "PolicyFileError";
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`policy.yaml has ${problems.length === 1 ? "a problem" : `${problems.length} problems`}:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.problems = problems;
  }
}

const ROLES = new Set<Role>(["Viewer", "Builder", "Admin"]);
const KINDS = new Set(["postgres", "bigquery", "snowflake", "api"]);
/** Kinds whose resources are named in the connector (not tables): grants list those names. */
export const NAMED_RESOURCE_KINDS = new Set(["api"]);
/** Data warehouses: tables by name, read-only, row rules by column. */
export const WAREHOUSE_KINDS = new Set(["bigquery", "snowflake"]);
const TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** BigQuery and Snowflake allow longer table and column names than Postgres. */
const LONG_TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BQ_DATASET = /^(?:([a-z][a-z0-9-]{4,28}[a-z0-9])[.:])?([A-Za-z0-9_]{1,1024})$/;
const SF_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,254}$/;
const SF_USER = /^[A-Za-z0-9_.@$-]{1,255}$/;
const SF_IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;
const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,30}$/;
const RESOURCE = /^[a-z][a-z0-9_-]{0,40}$/;
/**
 * A secret in the install's own store by name; or elsewhere by its full reference: in another
 * project as projects/<project>/secrets/<name>, or in another Key Vault by its address.
 */
export const SECRET_NAME =
  /^(?:(?:projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/)?[A-Za-z0-9_-]{1,255}|https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/secrets\/[A-Za-z0-9-]{1,127}|arn:aws(?:-cn|-us-gov)?:secretsmanager:[a-z]{2}(?:-[a-z]+)+-\d{1,2}:\d{12}:secret:[A-Za-z0-9/_+=.@-]{1,512})$/i;
/**
 * A credential pasted where a secret's name goes. Known token shapes (Notion, Anthropic, OpenAI,
 * GitHub, Slack, AWS, Stripe, Google API keys), or a long random-looking string.
 */
export const looksLikeCredential = (v: string) =>
  /^(ntn_|secret_|sk-|sk_live_|sk_test_|rk_live_|ghp_|gho_|github_pat_|xox[abpr]-|AKIA|ASIA|AIza|ya29\.)/.test(v) ||
  (v.length >= 32 && /[A-Z]/.test(v) && /[a-z]/.test(v) && /[0-9]/.test(v) && !/[-_].*[-_]/.test(v));

/**
 * Kuriko's own secrets (its database password, session key, sign-in client secret, registry token)
 * are named kuriko-*. A policy can't hand one to the gateway as a data source's credential.
 */
export const isKurikoSecret = (secret: string) => {
  // A Secrets Manager ARN's name comes after ":secret:" (and may have folders of its own).
  const name = secret.replace(AWS_SECRET_PREFIX, "").split("/").pop()!;
  return name.startsWith("kuriko-") && !name.startsWith("kuriko-connector-");
};
/** A Secrets Manager secret's ARN up to its name: arn:aws:secretsmanager:<region>:<account>:secret: */
const AWS_SECRET_PREFIX = /^arn:aws(?:-cn|-us-gov)?:secretsmanager:[a-z0-9-]+:\d{12}:secret:/;
const FILE_KEYS = new Set(["roles", "connectors", "access", "clients", "reviews", "analytics", "usage_report", "max_records_per_day"]);

/** How the file names a group: "everyone", or the group as the IdP sends it (emails are case-insensitive). */
export function idpGroup(name: string) {
  const g = name.trim();
  if (g.toLowerCase() === "everyone") return EVERYONE;
  return g.includes("@") ? g.toLowerCase() : g;
}
export const groupName = (g: string) => (g === EVERYONE ? "everyone" : g);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sorted = (xs: string[]) => [...new Set(xs)].sort();

/**
 * Checks a parsed policy file and normalizes it. `secretRef` turns a secret's name into the reference
 * stored for it (on GCP, projects/<p>/secrets/<name>). Throws PolicyFileError listing every problem.
 */
export function parsePolicy(raw: unknown, secretRef: (name: string) => string): PolicyState {
  const problems: string[] = [];
  const state: PolicyState = { roles: [], connectors: [], grants: [], clients: [], reviews: "org-wide", analytics: "people", usageReport: "on", maxRecordsPerDay: DEFAULT_MAX_RECORDS_PER_DAY };
  if (raw === null || raw === undefined) raw = {};
  if (!isObject(raw)) throw new PolicyFileError(["The file should be a map with roles, connectors, access, clients, reviews, analytics, usage_report and max_records_per_day."]);
  for (const k of Object.keys(raw)) if (!FILE_KEYS.has(k)) problems.push(`Unknown section "${k}" (expected roles, connectors, access, clients, reviews, analytics, usage_report, max_records_per_day).`);

  // roles: { <group>: Admin | Builder | Viewer }
  const roles = raw.roles ?? {};
  if (!isObject(roles)) problems.push("roles should map a group to Admin, Builder or Viewer.");
  else
    for (const [name, role] of Object.entries(roles)) {
      const group = idpGroup(name);
      if (group === EVERYONE) problems.push("roles: everyone can't be given a role (roles need a real group).");
      else if (typeof role !== "string" || !ROLES.has(role as Role)) problems.push(`roles: ${name} should be Admin, Builder or Viewer, not ${JSON.stringify(role)}.`);
      else if (state.roles.some((r) => r.group === group)) problems.push(`roles: ${name} is listed twice.`);
      else state.roles.push({ group, role: role as Role });
    }

  // connectors: { <id>: { name, kind, ... } }, by kind:
  //   postgres   secret (a connection URL), schema
  //   bigquery   dataset (in this project, or project.dataset), or dataset + project; no secret: Kuriko's own identity reads it
  //   snowflake  secret (a private key for key-pair sign-in), account, user, warehouse, database, schema, role?
  //   api        secret (the API's credential, or the OAuth client secret), base_url, auth?, headers?, resources (each with add?,
  //              update? and remove? to write rows), oauth (per-person); see api-source.ts
  const connectors = raw.connectors ?? {};
  const resourcesOf = new Map<string, Set<string> | null>(); // null: any table (postgres, bigquery, snowflake)
  const tableName = new Map<string, RegExp>();
  /** Per connector, the resources that take writes (add, update or remove); a connector not here takes none. */
  const writable = new Map<string, Set<string>>();
  if (!isObject(connectors)) problems.push("connectors should map an id (e.g. hubspot) to its settings.");
  else
    for (const [id, c] of Object.entries(connectors)) {
      const at = `connectors.${id}`;
      if (!CONNECTOR_ID.test(id)) problems.push(`${at}: the id should be lowercase letters, digits and dashes.`);
      if (!isObject(c)) {
        problems.push(`${at} should have a name and a kind.`);
        continue;
      }
      const kind = typeof c.kind === "string" && KINDS.has(c.kind) ? c.kind : null;
      if (!kind) problems.push(`${at}: kind should be one of ${[...KINDS].join(", ")}.`);
      const perPerson = c.credentials === "per-person";
      if (c.credentials !== undefined && c.credentials !== "shared" && !perPerson) problems.push(`${at}: credentials should be shared or per-person.`);
      if (perPerson && kind && kind !== "api") problems.push(`${at}: only api sources can be per-person so far.`);
      const allowed = new Set(
        kind === "postgres" ? ["name", "kind", "secret", "schema", "credentials"]
        : kind === "bigquery" ? ["name", "kind", "dataset", "project", "credentials"]
        : kind === "snowflake" ? ["name", "kind", "secret", "account", "user", "warehouse", "database", "schema", "role", "credentials"]
        : kind === "api" ? ["name", "kind", "secret", "credentials", "base_url", "auth", "headers", "resources", "oauth"]
        : ["name", "kind"],
      );
      for (const k of Object.keys(c))
        if (!allowed.has(k))
          problems.push(k === "secret" && kind === "bigquery" ? `${at}: BigQuery needs no secret: Kuriko's own identity is given access to the dataset.` : `${at}: unknown setting "${k}".`);
      const name = typeof c.name === "string" && c.name.trim() ? c.name.trim() : null;
      if (!name) problems.push(`${at}: needs a name.`);

      let secret: string | null = null;
      if (kind === "postgres" || kind === "snowflake" || kind === "api") {
        const what = perPerson ? "the OAuth client secret"
          : kind === "postgres" ? "the connection URL"
          : kind === "snowflake" ? "the private key Kuriko signs in with"
          : "the API key or token";
        if (typeof c.secret !== "string" || !SECRET_NAME.test(c.secret))
          problems.push(`${at}: secret should name the secret holding ${what} (e.g. warehouse-readonly; elsewhere, projects/<project>/secrets/<name>, https://<vault>.vault.azure.net/secrets/<name> or a Secrets Manager ARN), never the secret itself.`);
        else if (looksLikeCredential(c.secret.replace(AWS_SECRET_PREFIX, "").split("/").pop()!))
          problems.push(`${at}: secret looks like a credential itself. Put it in Secret Manager, Key Vault or Secrets Manager and name the secret here instead (then rotate it: it's been in this file).`);
        else if (isKurikoSecret(c.secret)) problems.push(`${at}: ${c.secret} is one of Kuriko's own secrets; a data source needs its own credential.`);
        else secret = c.secret;
      }

      let config: Record<string, unknown> = {};
      if (kind === "postgres") {
        if (c.schema !== undefined && (typeof c.schema !== "string" || !c.schema)) problems.push(`${at}.schema should be a schema name.`);
        config = { schema: typeof c.schema === "string" && c.schema ? c.schema : "public" };
        resourcesOf.set(id, null);
      } else if (kind === "bigquery") {
        const m = typeof c.dataset === "string" ? BQ_DATASET.exec(c.dataset.trim()) : null;
        if (!m) problems.push(`${at}: dataset should be a BigQuery dataset, e.g. analytics (in this project) or other-project.analytics.`);
        else if (c.project !== undefined && (typeof c.project !== "string" || !GCP_PROJECT.test(c.project)))
          problems.push(`${at}: project should be the Google Cloud project the dataset is in, e.g. acme-data.`);
        else if (m[1] && c.project !== undefined && m[1] !== c.project) problems.push(`${at}: dataset says project ${m[1]} but project says ${c.project}; keep one.`);
        else {
          const project = m[1] ?? (c.project as string | undefined);
          config = { dataset: m[2], ...(project ? { project } : {}) };
        }
        resourcesOf.set(id, null);
        tableName.set(id, LONG_TABLE);
      } else if (kind === "snowflake") {
        const need = (k: string, re: RegExp, example: string, fallback?: string) => {
          const v = c[k] ?? fallback;
          if (typeof v !== "string" || !re.test(v.trim())) problems.push(`${at}: ${k} should be ${example}.`);
          else config[k] = v.trim();
        };
        need("account", SF_ACCOUNT, "your Snowflake account identifier, e.g. acme-analytics (orgname-accountname)");
        need("user", SF_USER, "the Snowflake user Kuriko signs in as, e.g. KURIKO_READER");
        need("warehouse", SF_IDENT, "the warehouse queries run on, e.g. COMPUTE_WH");
        need("database", SF_IDENT, "the database tools read, e.g. ANALYTICS");
        need("schema", SF_IDENT, "a schema in that database, e.g. PUBLIC", "PUBLIC");
        if (c.role !== undefined) need("role", SF_IDENT, "a Snowflake role the user has, e.g. KURIKO_READ");
        resourcesOf.set(id, null);
        tableName.set(id, LONG_TABLE);
      } else if (kind === "api") {
        const api = checkApi(c, at, perPerson);
        problems.push(...api.problems);
        config = api.config;
        resourcesOf.set(id, new Set(api.resources));
        writable.set(id, new Set(api.writable));
      }
      if (name && kind === "bigquery") state.connectors.push({ id, name, kind, config, mode: "identity", secretRef: null });
      else if (name && kind && secret) state.connectors.push({ id, name, kind, config, mode: perPerson ? "delegated" : "service", secretRef: secretRef(secret) });
    }

  // access: [{ group, connector, resources, access: read | write, mask?, rows? }]
  const access = raw.access ?? [];
  if (!Array.isArray(access)) problems.push("access should be a list of grants.");
  else
    access.forEach((g, i) => {
      const at = `access[${i + 1}]`;
      if (!isObject(g)) return void problems.push(`${at} should have group, connector, resources and access.`);
      for (const k of Object.keys(g)) if (!["group", "connector", "resources", "access", "mask", "rows"].includes(k)) problems.push(`${at}: unknown setting "${k}".`);
      const group = typeof g.group === "string" && g.group.trim() ? idpGroup(g.group) : null;
      if (!group) problems.push(`${at}: needs a group (a group email, or everyone).`);
      const connector = typeof g.connector === "string" ? g.connector : "";
      if (!resourcesOf.has(connector)) problems.push(`${at}: there's no connector "${connector}" in connectors.`);
      const resources = Array.isArray(g.resources) ? g.resources.filter((r): r is string => typeof r === "string") : typeof g.resources === "string" ? [g.resources] : [];
      if (!resources.length || (Array.isArray(g.resources) && resources.length !== g.resources.length)) problems.push(`${at}: resources should list what's granted, e.g. [interviews].`);
      const known = resourcesOf.get(connector);
      if (known) for (const r of resources) if (!known.has(r)) problems.push(`${at}: ${connector} has no resource "${r}" (it has: ${[...known].join(", ") || "none"}).`);
      const table = tableName.get(connector) ?? TABLE;
      if (known === null)
        for (const r of resources) if (r !== ALL_TABLES && !table.test(r)) problems.push(`${at}: "${r}" isn't a table name (or "*" for every table).`);
      if (g.access === "write" && resourcesOf.has(connector)) {
        const can = writable.get(connector) ?? new Set<string>();
        const not = resources.filter((r) => (known ? known.has(r) : true) && !can.has(r));
        if (not.length)
          problems.push(
            known
              ? `${at}: ${connector} can't take new rows in ${not.join(", ")} (read-only: no add, update or remove in its connector). Use access: read, or describe how under the resource's add, update or remove.`
              : `${at}: ${connector} is read-only in Kuriko; use access: read.`,
          );
      }
      if (g.access !== "read" && g.access !== "write") problems.push(`${at}: access should be read or write (write includes read).`);
      const mask = g.mask === undefined ? [] : Array.isArray(g.mask) && g.mask.every((m) => typeof m === "string") ? (g.mask as string[]) : null;
      if (!mask) problems.push(`${at}: mask should be a list of field names.`);
      // Database rows are filtered by column; an API source's by field name (dotted for nested fields).
      const rows = g.rows === undefined || g.rows === null ? { rule: undefined, problems: [] } : checkRule(g.rows, `${at}.rows`, known === null ? (f) => table.test(f) : undefined);
      problems.push(...rows.problems);
      if (!group || !connector || !resources.length || !mask || rows.rule === null || (g.access !== "read" && g.access !== "write")) return;
      // A group can have several grants on one source at one level (each table with its own row
      // rule), but a table is in only one of them.
      const same = state.grants.filter((x) => x.group === group && x.connector === connector && x.access === g.access);
      const twice = resources.filter((r) => same.some((x) => x.resources.includes(r)));
      if (twice.length) return void problems.push(`${at}: ${groupName(group)} already has ${g.access} on ${connector}: ${twice.join(", ")}. A table can be in one ${g.access} grant per group.`);
      if (same.some((x) => JSON.stringify(x.rows ? canonical(x.rows) : null) === JSON.stringify(rows.rule ? canonical(rows.rule) : null)))
        return void problems.push(`${at}: ${groupName(group)} already has ${g.access} on ${connector}${rows.rule ? " with the same rows" : ""}; put the resources in one grant.`);
      state.grants.push({ group, connector, resources: sorted(resources), access: g.access, mask: sorted(mask), ...(rows.rule ? { rows: rows.rule } : {}) });
    });

  // clients: [<known name> | <metadata document URL>]. No section: the clients installs always allowed.
  // An empty list is allowed, and means nobody can connect from an AI app.
  const clients = raw.clients === undefined || raw.clients === null ? [...DEFAULT_CLIENTS] : raw.clients;
  if (!Array.isArray(clients)) problems.push("clients should be a list, e.g. [claude-code, codex].");
  else
    clients.forEach((c, i) => {
      const at = `clients[${i + 1}]`;
      if (typeof c !== "string" || !c.trim()) return void problems.push(`${at} should be a client's name or its metadata document URL.`);
      const entry = c.trim();
      const known = knownClient(entry);
      if (known?.notYet) return void problems.push(`${at}: ${known.name} can't connect to Kuriko yet (${known.notYet}). Leave it commented out for now.`);
      if (!known && !isClientDocumentUrl(entry))
        return void problems.push(
          /^https?:/.test(entry)
            ? `${at}: ${entry} isn't a client metadata document URL (https, with a path).`
            : `${at}: Kuriko doesn't know a client called "${entry}". Use one of ${SUPPORTED_CLIENTS.map((k) => k.id).join(", ")}, or the client's metadata document URL.`,
        );
      if (state.clients.includes(entry)) return void problems.push(`${at}: ${entry} is listed twice.`);
      state.clients.push(entry);
    });

  // reviews: org-wide | off. No setting: org-wide, as before there was one.
  if (raw.reviews !== undefined && raw.reviews !== null) {
    if (typeof raw.reviews === "string" && (REVIEWS as readonly string[]).includes(raw.reviews)) state.reviews = raw.reviews as Reviews;
    else problems.push(`reviews should be org-wide or off (it's ${JSON.stringify(raw.reviews)}).`);
  }
  // analytics: people | teams | off. No setting: people.
  if (raw.analytics !== undefined && raw.analytics !== null) {
    if (typeof raw.analytics === "string" && (ANALYTICS as readonly string[]).includes(raw.analytics)) state.analytics = raw.analytics as Analytics;
    else problems.push(`analytics should be people, teams or off (it's ${JSON.stringify(raw.analytics)}).`);
  }

  // usage_report: on | off. No setting: on.
  if (raw.usage_report !== undefined && raw.usage_report !== null) {
    if (raw.usage_report === "on" || raw.usage_report === "off") state.usageReport = raw.usage_report;
    else problems.push(`usage_report should be on or off (it's ${JSON.stringify(raw.usage_report)}).`);
  }

  // max_records_per_day: a whole number, or unlimited. No setting: 1000.
  const perDay = raw.max_records_per_day;
  if (perDay !== undefined && perDay !== null) {
    if (isRecordsPerDay(perDay)) state.maxRecordsPerDay = perDay;
    else problems.push(`max_records_per_day should be a whole number (0 or more) or unlimited (it's ${JSON.stringify(perDay)}).`);
  }

  if (problems.length) throw new PolicyFileError(problems);
  return normalize(state);
}

/**
 * A parsed connector back in the file's own words (secret named by its full reference), so a policy
 * sent on as state can be checked again with parsePolicy and come out the same.
 */
export function fileConnector(c: PolicyConnector): Record<string, unknown> {
  return {
    name: c.name,
    kind: c.kind,
    ...(c.secretRef ? { secret: c.secretRef } : {}),
    ...(c.mode === "delegated" ? { credentials: "per-person" } : {}),
    ...c.config,
  };
}

/**
 * A policy back in the file's own words, so it can be sent to an install as a file (JSON is YAML too)
 * and come out the same. A setting at its default is left out: an install older than a setting then
 * only refuses it when someone actually uses it.
 */
export function policyToFile(s: PolicyState): Record<string, unknown> {
  return {
    roles: Object.fromEntries(s.roles.map((r) => [r.group, r.role])),
    connectors: Object.fromEntries(s.connectors.map((c) => [c.id, fileConnector(c)])),
    access: s.grants.map((g) => ({ ...g, group: g.group === EVERYONE ? "everyone" : g.group })),
    // Missing from CLIs older than the clients section: the file had none, so the defaults apply.
    clients: s.clients,
    ...(s.reviews && s.reviews !== "org-wide" ? { reviews: s.reviews } : {}),
    ...(s.analytics && s.analytics !== "people" ? { analytics: s.analytics } : {}),
    ...(s.usageReport && s.usageReport !== "on" ? { usage_report: s.usageReport } : {}),
    ...(s.maxRecordsPerDay !== undefined && s.maxRecordsPerDay !== DEFAULT_MAX_RECORDS_PER_DAY ? { max_records_per_day: s.maxRecordsPerDay } : {}),
  };
}

/**
 * Where a secret named only by its name lives: a Google Cloud project's Secret Manager (the project's
 * id), an Azure install's own Key Vault (its address, https://<vault>.vault.azure.net), or an AWS
 * install's own account and region's Secrets Manager (arn:aws:secretsmanager:<region>:<account>:secret:).
 */
const inKeyVault = (home: string) => home.startsWith("https://");
const inSecretsManager = (home: string) => AWS_SECRET_PREFIX.test(home) && home.endsWith(":secret:");
/** A Key Vault secret's address: its vault, and its name. */
const KEY_VAULT_SECRET = /^(https:\/\/[a-z0-9-]+\.vault\.azure\.net)\/secrets\/([A-Za-z0-9-]+)$/i;

/**
 * A secret named in the file, as the reference stored for it. Its own name means the install's own
 * store (`home`); a full reference (projects/<p>/secrets/<name>, or a Key Vault secret's address)
 * is kept as it is.
 */
export const secretRefIn = (home: string) => (name: string) =>
  name.startsWith("projects/") || name.startsWith("https://") || name.startsWith("arn:") ? name
  : inKeyVault(home) ? `${home.replace(/\/$/, "")}/secrets/${name}`
  : inSecretsManager(home) ? `${home}${name}`
  : `projects/${home}/secrets/${name}`;

/** The secrets a policy's data sources use. */
export const secretsOf = (s: PolicyState) => [...new Set(s.connectors.flatMap((c) => (c.secretRef ? [c.secretRef] : [])))].sort();

/**
 * The module setting that lets the gateway read these secrets: a secret in the install's project by its name,
 * one in another project by its full reference.
 */
export function secretsSetting(refs: readonly string[], project: string): string {
  if (inKeyVault(project)) {
    // The Azure module's form: a secret in Kuriko's own vault by its name; one elsewhere also needs its vault's resource id.
    const items = [...new Set(refs)].sort().map((r) => {
      const m = KEY_VAULT_SECRET.exec(r);
      if (m && m[1]!.toLowerCase() === project.replace(/\/$/, "").toLowerCase()) return `{ name = "${m[2]}" }`;
      return m ? `{ name = "${m[2]}", key_vault_id = "<${m[1]}'s resource id>" }` : `"${r}"`;
    });
    return `data_source_secrets = [${items.join(", ")}]`;
  }
  // The AWS module's form: a secret in the install's own account and region by its name, one elsewhere by its full ARN.
  const own = inSecretsManager(project) ? project : `projects/${project}/secrets/`;
  const items = [...new Set(refs)].sort().map((r) => `"${r.startsWith(own) ? r.slice(own.length) : r}"`);
  return `data_source_secrets = [${items.join(", ")}]`;
}

/** Objects with their keys in sorted order, all the way down, so equal values serialize identically. */
const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
  : v;

/**
 * Sorts everything, and rebuilds every entry with its fields in one fixed order, so equal policies
 * serialize identically wherever they came from (the file, or rows from the database).
 */
export function normalize(s: PolicyState): PolicyState {
  // Policies made before clients were in the file allowed exactly the default clients.
  const by = <T>(key: (x: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));
  return {
    roles: s.roles.map(({ group, role }) => ({ group, role })).sort(by((r) => r.group)),
    connectors: s.connectors
      .map(({ id, name, kind, mode, secretRef, config }) => ({ id, name, kind, mode, secretRef, config: canonical(config) as Record<string, unknown> }))
      .sort(by((c) => c.id)),
    grants: s.grants
      .map(({ group, connector, resources, access, mask, rows }) => ({
        group, connector, resources: sorted(resources), access, mask: sorted(mask), ...(rows ? { rows: canonical(rows) as RowRule } : {}),
      }))
      .sort(by(grantKey)),
    clients: sorted(s.clients ?? [...DEFAULT_CLIENTS]),
    // Policies made before the setting existed had reviews on.
    reviews: s.reviews ?? "org-wide",
    // And analytics as they came: owners and admins see people.
    analytics: s.analytics ?? "people",
    usageReport: s.usageReport ?? "on",
    maxRecordsPerDay: s.maxRecordsPerDay ?? DEFAULT_MAX_RECORDS_PER_DAY,
  };
}

export type PolicyChange =
  | { kind: "role"; op: "add" | "change" | "remove"; group: string; from?: Role; to?: Role }
  | { kind: "connector"; op: "add" | "change" | "remove"; id: string; summary: string }
  | { kind: "grant"; op: "add" | "change" | "remove"; group: string; connector: string; access: Access; summary: string }
  | { kind: "client"; op: "add" | "remove"; client: string }
  | { kind: "reviews"; op: "change"; from: Reviews; to: Reviews }
  | { kind: "analytics"; op: "change"; from: Analytics; to: Analytics }
  | { kind: "usage_report"; op: "change"; from: UsageReportSetting; to: UsageReportSetting }
  | { kind: "max_records_per_day"; op: "change"; from: RecordsPerDay; to: RecordsPerDay };

/** A grant is one group's access at one level on one source, for one row rule. */
const grantKey = (g: PolicyGrant) => `${g.connector}\0${g.group}\0${g.access}\0${JSON.stringify(g.rows ? canonical(g.rows) : null)}`;

const grantSummary = (g: PolicyGrant) =>
  `${g.access} on ${g.connector}: ${g.resources.join(", ")}${g.rows ? ` (rows where ${describeRule(g.rows)})` : ""}${g.mask.length ? ` (masked: ${g.mask.join(", ")})` : ""}`;
const connectorSummary = (c: PolicyState["connectors"][number]) => {
  const res = NAMED_RESOURCE_KINDS.has(c.kind) ? Object.keys((c.config.resources as Record<string, string>) ?? {}) : null;
  const how =
    c.mode === "identity" ? `dataset ${c.config.project ? `${c.config.project}.` : ""}${c.config.dataset}, read with Kuriko's own identity`
    : c.mode === "delegated" ? `each person's own account, OAuth secret ${secretLabel(c.secretRef!)}`
    : c.kind === "api" ? `${c.config.base_url}, ${c.config.auth ?? "bearer"} credential in secret ${secretLabel(c.secretRef!)}`
    : c.kind === "snowflake" ? `${c.config.account} as ${c.config.user}, ${c.config.database}.${c.config.schema}, key in secret ${secretLabel(c.secretRef!)}`
    : `secret ${secretLabel(c.secretRef!)}`;
  return `${c.name} (${c.kind}, ${how}${res ? `; ${res.length ? res.join(", ") : "no resources"}` : ""})`;
};

/** Exactly which settings differ, old → new, so a plan never shows a change it can't explain. */
export function connectorChanges(h: PolicyConnector, c: PolicyConnector): string[] {
  const out: string[] = [];
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  for (const k of ["name", "kind", "mode", "secretRef"] as const) if (h[k] !== c[k]) out.push(`${k} ${show(h[k])} → ${show(c[k])}`);
  const flat = (o: Record<string, unknown>, at = ""): [string, unknown][] =>
    Object.entries(o).flatMap(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? flat(v as Record<string, unknown>, `${at}${k}.`) : [[`${at}${k}`, v] as [string, unknown]]));
  const hf = new Map(flat(h.config));
  const cf = new Map(flat(c.config));
  for (const k of new Set([...hf.keys(), ...cf.keys()]))
    if (JSON.stringify(hf.get(k)) !== JSON.stringify(cf.get(k))) out.push(`${k} ${hf.has(k) ? show(hf.get(k)) : "(none)"} → ${cf.has(k) ? show(cf.get(k)) : "(none)"}`);
  return out.length ? out : ["(settings differ only in form)"];
}

/** A secret as the file names it: just its name in the install's own project or vault, else the full reference. */
export const secretLabel = (ref: string, project?: string) => {
  const kv = KEY_VAULT_SECRET.exec(ref);
  if (kv) return !project || kv[1]!.toLowerCase() === project.replace(/\/$/, "").toLowerCase() ? kv[2]! : ref;
  const aws = AWS_SECRET_PREFIX.exec(ref);
  if (aws) return !project || project === aws[0] ? ref.slice(aws[0].length) : ref;
  const m = /^projects\/([^/]+)\/secrets\/(.+)$/.exec(ref);
  return m && (!project || m[1] === project) ? m[2]! : ref;
};

/** What applying `want` to an install currently at `have` changes, in reading order. */
export function diffPolicy(have: PolicyState, want: PolicyState): PolicyChange[] {
  const out: PolicyChange[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  const hr = new Map(have.roles.map((r) => [r.group, r.role]));
  const wr = new Map(want.roles.map((r) => [r.group, r.role]));
  for (const [group, to] of wr) {
    const from = hr.get(group);
    if (!from) out.push({ kind: "role", op: "add", group, to });
    else if (from !== to) out.push({ kind: "role", op: "change", group, from, to });
  }
  for (const [group, from] of hr) if (!wr.has(group)) out.push({ kind: "role", op: "remove", group, from });

  have = normalize(have);
  want = normalize(want);
  const hc = new Map(have.connectors.map((c) => [c.id, c]));
  const wc = new Map(want.connectors.map((c) => [c.id, c]));
  for (const [id, c] of wc) {
    const h = hc.get(id);
    if (!h) out.push({ kind: "connector", op: "add", id, summary: connectorSummary(c) });
    else if (!same(h, c))
      out.push({ kind: "connector", op: "change", id, summary: `${c.name}: ${connectorChanges(h, c).join("; ")}` });
  }
  for (const [id, c] of hc) if (!wc.has(id)) out.push({ kind: "connector", op: "remove", id, summary: connectorSummary(c) });

  const hg = new Map(have.grants.map((g) => [grantKey(g), g]));
  const wg = new Map(want.grants.map((g) => [grantKey(g), g]));
  for (const [k, g] of wg) {
    const h = hg.get(k);
    const base = { kind: "grant" as const, group: g.group, connector: g.connector, access: g.access };
    if (!h) out.push({ ...base, op: "add", summary: grantSummary(g) });
    else if (!same(h, g)) out.push({ ...base, op: "change", summary: `${grantSummary(h)} → ${grantSummary(g)}` });
  }
  for (const [k, g] of hg) if (!wg.has(k)) out.push({ kind: "grant", op: "remove", group: g.group, connector: g.connector, access: g.access, summary: grantSummary(g) });

  for (const client of want.clients) if (!have.clients.includes(client)) out.push({ kind: "client", op: "add", client });
  for (const client of have.clients) if (!want.clients.includes(client)) out.push({ kind: "client", op: "remove", client });
  if (want.reviews !== have.reviews) out.push({ kind: "reviews", op: "change", from: have.reviews, to: want.reviews });
  if (want.analytics !== have.analytics) out.push({ kind: "analytics", op: "change", from: have.analytics, to: want.analytics });
  if (want.usageReport !== have.usageReport) out.push({ kind: "usage_report", op: "change", from: have.usageReport, to: want.usageReport });
  if (want.maxRecordsPerDay !== have.maxRecordsPerDay)
    out.push({ kind: "max_records_per_day", op: "change", from: have.maxRecordsPerDay, to: want.maxRecordsPerDay });
  return out;
}

/** One line per change, for plans and the audit log. */
export function describeChange(c: PolicyChange): string {
  switch (c.kind) {
    case "role":
      return c.op === "add" ? `${c.group} becomes ${c.to}` : c.op === "change" ? `${c.group}: ${c.from} → ${c.to}` : `${c.group} is no longer ${c.from}`;
    case "connector":
      return `data source ${c.id}: ${c.summary}`;
    case "grant":
      return `${groupName(c.group)}: ${c.summary}`;
    case "client":
      return c.op === "add" ? `people can connect with ${clientLabel(c.client)}` : `people can no longer connect with ${clientLabel(c.client)}`;
    case "reviews":
      return c.to === "off"
        ? "reviews off: owners publish and share org-wide tools without an admin's review"
        : "reviews on: an admin reviews changes everyone would see (publishing an org-wide tool, sharing a published one)";
    case "analytics":
      return c.to === "off"
        ? "analytics off: no usage pages, and Kuriko stops recording how tools are used"
        : c.to === "teams"
          ? "analytics by team: everyone sees how each team uses a tool, nobody sees individuals"
          : "analytics by person: owners and admins see who uses their tools, everyone else sees teams";
    case "usage_report":
      return c.to === "off" ? "usage report off: nothing about this install's use is sent to Kuriko" : "usage report on: Kuriko is sent counts of this install's use once a day (docs/telemetry.md)";
    case "max_records_per_day":
      return `records each person can add, or change, through an AI app (MCP) in 24 hours: ${c.from} → ${c.to}`;
  }
}
