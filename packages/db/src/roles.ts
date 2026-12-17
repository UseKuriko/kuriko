// The gateway's and kuriko-web's own database roles. Both apps share one database, which holds
// kuriko-web's sign-in state (live sessions, the IdP's tokens, the encrypted signing key) and the
// gateway's per-person tokens. Each app signs in as a role that reaches only the tables it uses, by
// name: a table not listed for it is closed to it, including every table added later. Only the
// migrate job (and the admin tasks it runs) signs in as the owner.
//
// The migrate job applies these on every run, so the grants always match these lists.
import type { Sql } from "postgres";

type Privilege = "select" | "insert" | "update" | "delete";

/** What a role may do, table by table; `columns` limits a table to reading just those. */
export interface RoleSpec {
  tables: Readonly<Record<string, readonly Privilege[]>>;
  columns: Readonly<Record<string, readonly string[]>>;
}

/**
 * The gateway. Changes need a reason that holds for the gateway: it must never read sessions,
 * accounts, verifications, keys or OAuth tokens, nor rewrite the audit log.
 */
export const GATEWAY_ROLE: RoleSpec = {
  tables: {
    schema_migrations: ["select"],
    // Tools and their deploys. Never deleting one: an archived tool is removed by `kuriko tools remove`,
    // which removes it with the rights of whoever runs Kuriko (migrations/0026).
    tools: ["select", "insert", "update"],
    // Removed tools: their ids and addresses stay retired.
    removed_tools: ["select"],
    tool_needs: ["select", "insert", "delete"],
    // Who each tool is shared with (migrations/0021), set by its owner through the gateway.
    tool_shares: ["select", "insert", "update", "delete"],
    // Teams' members as kuriko-web last read them from the directory (migrations/0022).
    team_checks: ["select"],
    team_members: ["select"],
    deployments: ["select", "insert", "update"],
    publications: ["select", "insert"],
    // Feature requests and bug reports (migrations/0013, 0031): Claude reads them as the person
    // (read_requests), a deploy says which it fixes, and publishing that version closes them.
    tool_issues: ["select", "update"],
    tool_issue_events: ["select", "insert"],
    tool_issue_votes: ["select"],
    tool_issue_reads: ["select"],
    deployment_fixes: ["select", "insert"],
    tool_records: ["select", "insert", "update", "delete"],
    // What Claude's changes to records replaced, to take a batch back (migrations/0023).
    tool_record_changes: ["select", "insert", "update"],
    // Policy, as kuriko policy apply left it (applied by the migrate job, never the gateway).
    connectors: ["select"],
    access_groups: ["select"],
    grants: ["select"],
    idp_group_links: ["select"],
    role_rules: ["select"],
    access_requests: ["select", "insert"],
    // Per-person connections: only the gateway holds these tokens (sealed with the install's key).
    user_connections: ["select", "insert", "update", "delete"],
    connect_states: ["select", "insert", "delete"],
    // Who holds each email address (migrations/0016).
    people: ["select", "insert", "update"],
    // Whether changes everyone would see wait for an admin (policy.yaml's reviews).
    policy_settings: ["select"],
    // Reviews before a change reaches everyone (migrations/0017): asked for, and settled, by the gateway.
    publish_reviews: ["select", "insert", "update"],
    // How tools are used (migrations/0019): the gateway counts as requests pass through it.
    tool_activity: ["select", "insert", "update"],
    // Append-only for the gateway: what it did can't be changed or removed afterwards.
    audit_events: ["insert"],
  },
  // kuriko-web's people, for names in tools: these columns only, never anything about signing in.
  columns: { user: ["email", "name", "idpGroups"] },
};

/**
 * kuriko-web, besides Better Auth's own tables (all of them, worked out from its schema when the
 * migrate job runs: `betterAuthTables`). Its pages read Kuriko's state; they change only issues and
 * admin checks. Policy changes go through the migrate job (kuriko policy apply), deploys and
 * publishing through the gateway. It must never read people's connection tokens, nor change the
 * audit log or policy.
 */
export const WEB_ROLE: RoleSpec = {
  tables: {
    schema_migrations: ["select"],
    tools: ["select"],
    // Admin → Tools lists removed tools; archiving and deleting go through the gateway.
    removed_tools: ["select"],
    tool_needs: ["select"],
    tool_shares: ["select"],
    // It reads teams' members from the directory (it holds Groups Reader) for the gateway to use.
    team_checks: ["select", "insert", "update", "delete"],
    team_members: ["select", "insert", "delete"],
    deployments: ["select"],
    publications: ["select"],
    connectors: ["select"],
    access_groups: ["select"],
    grants: ["select"],
    idp_group_links: ["select"],
    role_rules: ["select"],
    mcp_clients: ["select"],
    policy_applies: ["select"],
    access_requests: ["select"],
    // The admin pages show it; nothing kuriko-web does writes to it.
    audit_events: ["select"],
    policy_settings: ["select"],
    // The admin page lists reviews; approving or turning one down goes through the gateway.
    publish_reviews: ["select"],
    // A tool's Analytics page.
    tool_activity: ["select"],
    // The daily usage report: what was sent, for the admin page (docs/telemetry.md).
    usage_reports: ["select", "insert", "update"],
    // Each admin page load goes back through the IdP (lib/admin.ts).
    admin_checks: ["select", "insert", "update", "delete"],
    // Feature requests and bug reports live here.
    tool_issues: ["select", "insert", "update"],
    tool_issue_events: ["select", "insert"],
    tool_issue_reads: ["select", "insert", "update"],
    tool_issue_votes: ["select", "insert", "delete"],
    // A request's page says which version fixes it; the gateway records that.
    deployment_fixes: ["select"],
  },
  // "Your data access" shows who someone is connected as; the token itself stays the gateway's.
  columns: {
    user_connections: ["email", "connector_id", "account", "workspace", "created_at", "updated_at"],
    // Analytics counts who added records and when; what's in them stays the gateway's.
    tool_records: ["tool_id", "collection", "created_by", "created_at"],
  },
};

/** The role and password in a connection URL (postgres://role:password@/db?host=…). */
export function roleFromUrl(url: string): { name: string; password: string } {
  // Not new URL(): it refuses Cloud SQL's socket form, which has no host (postgres://r:p@/db?host=/cloudsql/…).
  const m = /^postgres(?:ql)?:\/\/([^:@/]+):([^@/]*)@/.exec(url);
  if (!m) throw new Error("A role's database URL needs a role and password (postgres://role:password@…)");
  const name = decodeURIComponent(m[1]!);
  const password = decodeURIComponent(m[2]!);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error("A role's database URL needs a plain role name");
  if (password.length < 24) throw new Error("A role's database URL needs a password of at least 24 characters");
  return { name, password };
}

/**
 * Makes a role (or sets its password, to rotate it) and gives it exactly `spec`, plus every
 * privilege on `fullTables`: everything else it might have held is revoked first. Tables that don't
 * exist yet are skipped and granted on the next run.
 */
export async function applyRole(sql: Sql, url: string, spec: RoleSpec, fullTables: readonly string[] = []) {
  const { name, password } = roleFromUrl(url);
  // Identifiers and the password are quoted by Postgres itself (format %I and %L), on the
  // transaction's own connection: the migrate job has just one, so asking the pool would wait forever.
  let tx!: Sql;
  const quote = async (template: string, ...args: string[]) => {
    const placeholders = args.map((_, i) => `$${i + 1}::text`).join(", ");
    const [row] = await tx.unsafe<{ q: string }[]>(`select format(${literal(template)}${args.length ? `, ${placeholders}` : ""}) as q`, args);
    return row!.q;
  };
  const tables: Record<string, readonly Privilege[]> = { ...spec.tables };
  for (const t of fullTables) {
    if (t in spec.tables || t in spec.columns) throw new Error(`${t} is listed for ${name} twice`);
    tables[t] = ["select", "insert", "update", "delete"];
  }
  await sql.begin(async (t) => {
    tx = t as unknown as Sql;
    const [exists] = await tx`select 1 from pg_roles where rolname = ${name}`;
    await tx.unsafe(await quote(exists ? "alter role %I with login password %L" : "create role %I with login password %L", name, password));
    // Nothing it doesn't need: not the owner's tables, nor creating its own.
    await tx.unsafe(await quote("revoke all on all tables in schema public from %I", name));
    await tx.unsafe(await quote("revoke all on all sequences in schema public from %I", name));
    await tx.unsafe(await quote("revoke create on schema public from %I", name));
    await tx.unsafe(await quote("grant usage on schema public to %I", name));
    const present = new Set(
      (await tx<{ t: string }[]>`select table_name as t from information_schema.tables where table_schema = 'public'`).map((r) => r.t),
    );
    for (const [table, privileges] of Object.entries(tables)) {
      if (!present.has(table)) continue;
      await tx.unsafe(await quote(`grant ${privileges.join(", ")} on table %I to %I`, table, name));
    }
    for (const [table, columns] of Object.entries(spec.columns)) {
      if (!present.has(table)) continue;
      await tx.unsafe(await quote(`grant select (${columns.map(() => "%I").join(", ")}) on table %I to %I`, ...columns, table, name));
    }
    // Serial ids on the tables it adds rows to.
    for (const table of Object.keys(tables).filter((t) => present.has(t) && tables[t]!.includes("insert"))) {
      const seqs = await tx<{ s: string }[]>`
        select s.relname as s from pg_class s
        join pg_depend d on d.objid = s.oid and d.deptype in ('a', 'i')
        join pg_class t on t.oid = d.refobjid
        where s.relkind = 'S' and t.relname = ${table} and t.relnamespace = 'public'::regnamespace`;
      for (const { s } of seqs) await tx.unsafe(await quote("grant usage on sequence %I to %I", s, name));
    }
  });
  return name;
}

/** The gateway's role (see GATEWAY_ROLE). */
export const applyGatewayRole = (sql: Sql, url: string) => applyRole(sql, url, GATEWAY_ROLE);

/**
 * kuriko-web's role (see WEB_ROLE), with every privilege on Better Auth's tables. Refuses a Better
 * Auth table that's also one of Kuriko's (a name clash would hand kuriko-web more than its list).
 */
export const applyWebRole = async (sql: Sql, url: string, betterAuthTables: readonly string[]) => {
  const ours = new Set([...Object.keys(GATEWAY_ROLE.tables), ...Object.keys(WEB_ROLE.tables), ...Object.keys(WEB_ROLE.columns), "tool_records", "tool_record_changes", "user_connections", "connect_states", "people"]);
  const clash = betterAuthTables.filter((t) => ours.has(t));
  if (clash.length) throw new Error(`Better Auth's tables clash with Kuriko's: ${clash.join(", ")}`);
  return applyRole(sql, url, WEB_ROLE, betterAuthTables);
};

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;
