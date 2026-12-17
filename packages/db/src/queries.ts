import { withTeams, type Access, type AccessGroup, type Need, type PolicyConfig, type Principal, type Role, type EveryoneRole, type ShareRole, type ToolShare } from "@kuriko/access";
import type { PendingQuery, Row, Sql, TransactionSql } from "postgres";

/** Everything resolvePrincipal needs, in two queries. */
export async function loadPolicy(sql: Sql): Promise<PolicyConfig> {
  const [groups, roleRules] = await Promise.all([
    sql<AccessGroup[]>`
      select g.id, g.name,
        coalesce((select array_agg(l.idp_group order by l.idp_group) from idp_group_links l where l.access_group_id = g.id), '{}') as "idpGroups",
        coalesce((
          select json_agg(json_build_object('connector', gr.connector_id, 'resources', gr.resources, 'access', gr.access, 'mask', gr.mask, 'rows', gr.rows) order by gr.id)
          from grants gr where gr.access_group_id = g.id
        ), '[]') as grants
      from access_groups g
      order by g.id`,
    sql<{ idpGroup: string; role: Role }[]>`select idp_group as "idpGroup", role from role_rules order by idp_group`,
  ]);
  return { groups: [...groups], roleRules: [...roleRules] };
}

export interface Connector {
  id: string;
  name: string;
  kind: string;
  credentialMode: "service" | "identity" | "delegated";
  secretRef: string | null;
  config: Record<string, unknown>;
}

export async function getConnector(sql: Sql, id: string): Promise<Connector | null> {
  const [c] = await sql<Connector[]>`
    select id, name, kind, credential_mode as "credentialMode", secret_ref as "secretRef", config
    from connectors where id = ${id}`;
  return c ?? null;
}

/** A collection field's kind, or the only values it may take. */
export type FieldType = "string" | "number" | "boolean" | "date" | "list" | string[];
export interface CollectionSchema {
  fields: Record<string, FieldType>;
  required?: string[];
}
export type CollectionSchemas = Record<string, CollectionSchema>;

export interface Tool {
  id: string;
  kind: "app" | "skill";
  name: string;
  description: string;
  ownerEmail: string;
  visibility: "private" | "org";
  needs: Need[];
  /** What everyone may do when it's shared with everyone (visibility org), and who else it's shared with (migrations/0021). */
  everyoneRole: EveryoneRole;
  shares: (ToolShare & { addedBy: string; addedAt: Date })[];
  /** The fields its collections hold, where its owner declared them (migrations/0020). */
  collections: CollectionSchemas;
  /** The published revision and the address that serves it; null until first published. */
  liveRevision: string | null;
  liveUrl: string | null;
  /** The tool's own address (e.g. https://t-1a2b3c4d---kuriko-gateway-….run.app); null until made. */
  origin: string | null;
  originTag: string | null;
  /** Archived: nobody can open or change it until its owner or an admin restores it, or `kuriko tools remove` removes it. migrations/0026. */
  status: "active" | "archived";
  archivedAt: Date | null;
  archivedBy: string | null;
  /** Its address belonged to a tool that was removed: browsers' storage there is cleared first (tools-proxy.ts). */
  originReused: boolean;
  createdAt: Date;
}

const toolSelect = (sql: Sql) => sql`
  select t.id, t.kind, t.name, t.description, t.owner_email as "ownerEmail", t.visibility,
    t.status, t.archived_at as "archivedAt", t.archived_by as "archivedBy",
    exists (select 1 from removed_tools d where d.origin_tag = t.origin_tag) as "originReused",
    t.live_revision as "liveRevision", t.live_url as "liveUrl", t.origin, t.origin_tag as "originTag", t.collections, t.everyone_role as "everyoneRole",
    t.created_at as "createdAt",
    coalesce((
      select json_agg(json_build_object('kind', s.kind, 'who', s.who, 'role', s.role, 'addedBy', s.added_by, 'addedAt', s.added_at)
                      order by s.kind, s.who)
      from tool_shares s where s.tool_id = t.id
    ), '[]') as shares,
    coalesce((
      select json_agg(json_build_object('connector', n.connector_id, 'resource', n.resource, 'access', n.access)
                      order by n.connector_id, n.resource, n.access)
      from tool_needs n where n.tool_id = t.id
    ), '[]') as needs
  from tools t`;

export async function listTools(sql: Sql): Promise<Tool[]> {
  return [...(await sql<Tool[]>`${toolSelect(sql)} order by t.id`)];
}

export async function getTool(sql: Sql, id: string): Promise<Tool | null> {
  const [t] = await sql<Tool[]>`${toolSelect(sql)} where t.id = ${id}`;
  return t ?? null;
}

/** Whether a token's person (by kuriko-web's id) may act with its email: see migrations/0016. */
export type PersonCheck = "ok" | "removed" | "someone-else";

/**
 * Binds an email to the first person seen with it, and checks later ones against that. A removed
 * holder's address goes to the next new person, never back to the removed one.
 */
export async function checkPerson(sql: Sql, email: string, userId: string): Promise<PersonCheck> {
  const e = email.toLowerCase();
  const [row] = await sql<{ user_id: string; removed: boolean }[]>`
    with added as (
      insert into people (email, user_id) values (${e}, ${userId}) on conflict (email) do nothing
      returning user_id, false as removed
    )
    select user_id, removed from added
    union all
    select user_id, removed_at is not null from people where email = ${e} and not exists (select 1 from added)`;
  // Neither: another request inserted this address at the same moment (often the same person's, as
  // AI apps send several at once). This statement couldn't see that row yet; the next one sees it
  // (rows in people are never deleted, so this asks once more at most).
  if (!row) return checkPerson(sql, email, userId);
  if (row.user_id === userId) return row.removed ? "removed" : "ok";
  if (!row.removed) return "someone-else";
  const [moved] = await sql`
    update people set user_id = ${userId}, since = now(), removed_at = null, removed_by = null
    where email = ${e} and removed_at is not null and user_id <> ${userId} returning 1`;
  // Lost a race with another new holder's first request: check again against whoever won.
  return moved ? "ok" : (await sql<{ user_id: string }[]>`select user_id from people where email = ${e}`)[0]?.user_id === userId ? "ok" : "someone-else";
}

/** What someone holds in Kuriko, for showing before removing them. */
export interface PersonHoldings {
  tools: string[];
  connections: string[];
  pendingRequests: number;
}

export async function personHoldings(sql: Sql, email: string): Promise<PersonHoldings> {
  const e = email.toLowerCase();
  const tools = await sql<{ id: string }[]>`select id from tools where lower(owner_email) = ${e} order by id`;
  const conns = await sql<{ connector_id: string }[]>`select connector_id from user_connections where lower(email) = ${e} order by connector_id`;
  const [req] = await sql<{ n: number }[]>`select count(*)::int as n from access_requests where lower(requester) = ${e} and status = 'pending'`;
  return { tools: tools.map((t) => t.id), connections: conns.map((c) => c.connector_id), pendingRequests: req?.n ?? 0 };
}

/**
 * Someone has left, or their address is going to someone else: their tools go to `toolsTo`, their
 * own connections (tokens for their accounts elsewhere) and pending requests are deleted, and the
 * address is marked so only a new person can take it. What they did stays in history under their
 * email. Signing them out of kuriko-web is kuriko-web's part (its own tables).
 *
 * `userId` is kuriko-web's id for them, if they ever signed in. It matters when the gateway hasn't
 * seen a token from them yet: the address is then marked as theirs, so their tokens still in flight
 * are refused instead of taking the address back as if they were its next holder.
 */
export async function removePerson(sql: Sql, email: string, toolsTo: string, by: string, userId = ""): Promise<PersonHoldings> {
  const e = email.toLowerCase();
  if (toolsTo.toLowerCase() === e) throw new Error("Their tools must go to someone else");
  return sql.begin(async (tx) => {
    const held = await personHoldings(tx as unknown as Sql, e);
    await tx`update tools set owner_email = ${toolsTo.toLowerCase()} where lower(owner_email) = ${e}`;
    await tx`delete from user_connections where lower(email) = ${e}`;
    await tx`delete from connect_states where lower(email) = ${e}`;
    await tx`update access_requests set status = 'denied' where lower(requester) = ${e} and status = 'pending'`;
    await tx`
      insert into people (email, user_id, removed_at, removed_by) values (${e}, ${userId}, now(), ${by})
      on conflict (email) do update set removed_at = now(), removed_by = ${by},
        user_id = case when people.user_id = '' then excluded.user_id else people.user_id end`;
    const detail = JSON.stringify({ toolsTo: toolsTo.toLowerCase(), ...held });
    await tx`insert into audit_events (actor, action, target, result, detail) values (${by}, 'person.remove', ${e}, 'allowed', ${detail})`;
    return held;
  });
}

/** Claims a tag for a tool's address, once: the tag it already has, else `tag`. */
export async function claimOriginTag(sql: Sql, toolId: string, tag: string): Promise<string> {
  const [r] = await sql<{ tag: string }[]>`
    update tools set origin_tag = coalesce(origin_tag, ${tag}) where id = ${toolId} returning origin_tag as tag`;
  if (!r) throw new Error(`No tool "${toolId}"`);
  return r.tag;
}

/**
 * How long a removed tool's address waits before another tool may have it. Until then a page of the
 * removed tool left open in a browser could still be running there; long after, it almost never is.
 */
export const ADDRESS_COOLDOWN_DAYS = 90;

/**
 * Tags nobody may be given now: every tool's (archived ones too), and those of tools
 * removed within the cooldown. A removed tool's tag past the cooldown is free again; `retiredOriginTags`
 * lists them, so a never-used tag is handed out first.
 */
export async function takenOriginTags(sql: Sql): Promise<Set<string>> {
  return new Set(
    (await sql<{ tag: string }[]>`
      select origin_tag as tag from tools where origin_tag is not null
      union select origin_tag from removed_tools
      where origin_tag is not null and removed_at > now() - make_interval(days => ${ADDRESS_COOLDOWN_DAYS})`).map((r) => r.tag),
  );
}

/** Every tag a removed tool had: handed out again only when no tag that was never used is left. */
export async function retiredOriginTags(sql: Sql): Promise<Set<string>> {
  return new Set((await sql<{ tag: string }[]>`select distinct origin_tag as tag from removed_tools where origin_tag is not null`).map((r) => r.tag));
}

/** Records the address the gateway now answers at for a tool. */
export async function setToolOrigin(sql: Sql, toolId: string, origin: string) {
  await sql`update tools set origin = ${origin} where id = ${toolId}`;
}

/** The tool whose own address this is, if any. */
export async function toolByOrigin(sql: Sql, origin: string): Promise<Tool | null> {
  const [t] = await sql<Tool[]>`${toolSelect(sql)} where t.origin = ${origin}`;
  return t ?? null;
}

/** Creates or replaces a tool and its declared needs atomically. Ownership checks are the caller's job. Collections left out stay as they were. */
export async function upsertTool(
  sql: Sql,
  t: Omit<Tool, "visibility" | "liveRevision" | "liveUrl" | "origin" | "originTag" | "collections" | "everyoneRole" | "shares" | "status" | "archivedAt" | "archivedBy" | "originReused" | "createdAt"> & { visibility?: Tool["visibility"]; collections?: CollectionSchemas },
) {
  const collections = t.collections ? sql.json(t.collections as never) : null;
  await sql.begin(async (tx) => {
    await tx`
      insert into tools (id, kind, name, description, owner_email, visibility, collections)
      values (${t.id}, ${t.kind}, ${t.name}, ${t.description}, ${t.ownerEmail}, ${t.visibility ?? "private"}, coalesce(${collections}::jsonb, '{}'::jsonb))
      on conflict (id) do update set
        name = excluded.name, description = excluded.description, kind = excluded.kind,
        visibility = coalesce(${t.visibility ?? null}, tools.visibility),
        collections = coalesce(${collections}::jsonb, tools.collections), updated_at = now()`;
    await tx`delete from tool_needs where tool_id = ${t.id}`;
    for (const n of t.needs)
      await tx`insert into tool_needs (tool_id, connector_id, resource, access) values (${t.id}, ${n.connector}, ${n.resource}, ${n.access})`;
  });
}

/** Records what a tool now serves, after its traffic has moved. */
export async function setToolLive(sql: Sql, id: string, live: { revision: string; url: string }) {
  await sql`update tools set live_revision = ${live.revision}, live_url = ${live.url}, published_at = now(), updated_at = now() where id = ${id}`;
}

/** The deployment that built a revision, so a preview can be found by the revision it made. */
export async function deploymentForRevision(sql: Sql, toolId: string, revisionId: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} and revision_id = ${revisionId}`;
  return d ?? null;
}

export async function setToolVisibility(sql: Sql, id: string, visibility: Tool["visibility"], everyoneRole?: EveryoneRole) {
  await sql`update tools set visibility = ${visibility}, everyone_role = coalesce(${everyoneRole ?? null}, everyone_role), updated_at = now() where id = ${id}`;
}

/** A tool's name and description, as its owner or an admin set them from its General tab. */
export async function setToolDetails(sql: Sql, id: string, d: { name: string; description: string }) {
  await sql`update tools set name = ${d.name}, description = ${d.description}, updated_at = now() where id = ${id}`;
}

/** Shares a tool with everyone only if this revision is still what's live. False: it isn't. */
export async function shareLiveWithEveryone(sql: Sql, id: string, revisionId: string): Promise<boolean> {
  return (await sql`update tools set visibility = 'org', updated_at = now() where id = ${id} and live_revision = ${revisionId} returning 1`).length === 1;
}

/** Shares a tool with a person or team (or changes what they may do), or stops sharing it with them. Ownership checks are the caller's job. */
export async function setToolShare(sql: Sql, toolId: string, s: { kind: ToolShare["kind"]; who: string; role: ShareRole | null }, by: string) {
  const who = s.kind === "person" ? s.who.toLowerCase() : s.who;
  if (!s.role) return (await sql`delete from tool_shares where tool_id = ${toolId} and kind = ${s.kind} and who = ${who} returning 1`).length === 1;
  await sql`
    insert into tool_shares (tool_id, kind, who, role, added_by) values (${toolId}, ${s.kind}, ${who}, ${s.role}, ${by})
    on conflict (tool_id, kind, who) do update set role = excluded.role`;
  return true;
}

export type AuditResult = "allowed" | "masked" | "denied";
export interface AuditEvent {
  at: Date;
  actor: string;
  action: string;
  target: string;
  result: AuditResult;
  detail: string | null;
}

export async function recordAudit(sql: Sql, e: Omit<AuditEvent, "at" | "detail"> & { detail?: string }) {
  await sql`insert into audit_events (actor, action, target, result, detail) values (${e.actor}, ${e.action}, ${e.target}, ${e.result}, ${e.detail ?? null})`;
}

export async function recentAudit(sql: Sql, limit = 50): Promise<AuditEvent[]> {
  return [...(await sql<AuditEvent[]>`select at, actor, action, target, result, detail from audit_events order by id desc limit ${limit}`)];
}

export async function fileAccessRequest(sql: Sql, r: { requester: string; connector: string; resource: string; access: Access; reason: string }) {
  const [row] = await sql<{ id: string }[]>`
    insert into access_requests (requester, connector_id, resource, access, reason)
    values (${r.requester}, ${r.connector}, ${r.resource}, ${r.access}, ${r.reason}) returning id`;
  return row!.id;
}

// ---------------------------------------------------------------- deployments

export type DeploymentState = "uploading" | "building" | "deploying" | "ready" | "failed";
export interface Deployment {
  id: string;
  toolId: string;
  createdBy: string;
  state: DeploymentState;
  sourceId: string;
  uploadUntil: Date;
  buildId: string | null;
  image: string | null;
  revisionId: string | null;
  previewUrl: string | null;
  error: string | null;
  log: string | null;
  /** What changed, in the builder's words. */
  message: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const deploymentSelect = (sql: Sql) => sql`
  select id, tool_id as "toolId", created_by as "createdBy", state, source_id as "sourceId", upload_until as "uploadUntil",
    build_id as "buildId", image, revision_id as "revisionId", preview_url as "previewUrl", error, log, message,
    created_at as "createdAt", updated_at as "updatedAt"
  from deployments`;

export async function createDeployment(sql: Sql, d: Pick<Deployment, "id" | "toolId" | "createdBy" | "sourceId" | "uploadUntil"> & { message?: string | null }) {
  await sql`insert into deployments (id, tool_id, created_by, state, source_id, upload_until, message)
            values (${d.id}, ${d.toolId}, ${d.createdBy}, 'uploading', ${d.sourceId}, ${d.uploadUntil}, ${d.message ?? null})`;
}

export async function listDeployments(sql: Sql, toolId: string, limit = 50): Promise<Deployment[]> {
  return [...(await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} order by created_at desc limit ${limit}`)];
}

export async function deploymentByBuild(sql: Sql, buildId: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where build_id = ${buildId}`;
  return d ?? null;
}

export async function deploymentBySource(sql: Sql, sourceId: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where source_id = ${sourceId}`;
  return d ?? null;
}

/** Deploys still on their way (for a page to keep an eye on). */
export async function inFlightDeployments(sql: Sql, toolId: string): Promise<Deployment[]> {
  return [...(await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} and state in ('uploading', 'building', 'deploying') order by created_at desc`)];
}

export interface Publication {
  id: number;
  toolId: string;
  deploymentId: string;
  revisionId: string;
  kind: "publish" | "rollback";
  byEmail: string;
  /** Who it was live for: the tool's visibility when it went live (migrations/0017). */
  audience: "private" | "org";
  at: Date;
}

/** Moves a tool's live version and records who did it, together. */
export async function recordPublication(sql: Sql, p: Omit<Publication, "id" | "at">, url: string) {
  await sql.begin(async (tx) => {
    await tx`update tools set live_revision = ${p.revisionId}, live_url = ${url}, published_at = now(), updated_at = now() where id = ${p.toolId}`;
    await tx`insert into publications (tool_id, deployment_id, revision_id, kind, by_email, audience)
             values (${p.toolId}, ${p.deploymentId}, ${p.revisionId}, ${p.kind}, ${p.byEmail}, ${p.audience})`;
  });
}

export async function listPublications(sql: Sql, toolId: string, limit = 50): Promise<Publication[]> {
  return [...(await sql<Publication[]>`
    select id::int, tool_id as "toolId", deployment_id as "deploymentId", revision_id as "revisionId", kind, by_email as "byEmail", audience, at
    from publications where tool_id = ${toolId} order by at desc, id desc limit ${limit}`)];
}

export async function getDeployment(sql: Sql, toolId: string, id: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} and id = ${id}`;
  return d ?? null;
}

export async function latestDeployment(sql: Sql, toolId: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} order by created_at desc limit 1`;
  return d ?? null;
}

export async function latestReadyDeployment(sql: Sql, toolId: string): Promise<Deployment | null> {
  const [d] = await sql<Deployment[]>`${deploymentSelect(sql)} where tool_id = ${toolId} and state = 'ready' order by created_at desc limit 1`;
  return d ?? null;
}

type DeploymentPatch = Partial<Pick<Deployment, "state" | "buildId" | "image" | "revisionId" | "previewUrl" | "error" | "log">>;

/**
 * Moves a deployment on only if it is still in `from` (and, with `idleFor`, has sat there that
 * long), so two status checks racing can't both start a build or deploy. True if it moved.
 */
export async function advanceDeployment(sql: Sql, id: string, from: DeploymentState, patch: DeploymentPatch, idleFor?: string) {
  const cols = {
    state: patch.state, build_id: patch.buildId, image: patch.image, revision_id: patch.revisionId,
    preview_url: patch.previewUrl, error: patch.error, log: patch.log,
  };
  const set = Object.fromEntries(Object.entries(cols).filter(([, v]) => v !== undefined));
  const rows = await sql`
    update deployments set ${sql(set)}, updated_at = now()
    where id = ${id} and state = ${from} ${idleFor ? sql`and updated_at < now() - ${idleFor}::interval` : sql``}
    returning id`;
  return rows.length === 1;
}

/**
 * Forgets the preview address of every deploy of a tool whose revision isn't in `previewed` (the
 * revisions the runtime still keeps a preview for), so an old preview says it's gone instead of
 * pointing nowhere. Returns how many were forgotten.
 */
export async function retirePreviews(sql: Sql, toolId: string, previewed: string[]) {
  const rows = await sql`
    update deployments set preview_url = null, updated_at = now()
    where tool_id = ${toolId} and preview_url is not null and (revision_id is null or not (revision_id = any(${previewed}::text[])))
    returning id`;
  return rows.length;
}

// ---------------------------------------------------------------- a tool's own records

export interface ToolRecord {
  id: string;
  data: Record<string, unknown>;
  createdBy: string;
  createdAt: Date;
  updatedBy: string;
  updatedAt: Date;
}

const recordSelect = (sql: Sql) => sql`
  select id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt"
  from tool_records`;

export async function addRecord(sql: Sql, toolId: string, collection: string, id: string, data: Record<string, unknown>, by: string): Promise<ToolRecord> {
  const [r] = await sql<ToolRecord[]>`
    insert into tool_records (tool_id, collection, id, data, created_by, updated_by)
    values (${toolId}, ${collection}, ${id}, ${sql.json(data as never)}, ${by}, ${by})
    returning id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt"`;
  return r!;
}

/** Adds several records to one collection at once: all of them or, if anything fails, none. */
export async function addRecords(sql: Sql, toolId: string, collection: string, rows: { id: string; data: Record<string, unknown> }[], by: string, batch: string): Promise<ToolRecord[]> {
  if (!rows.length) return [];
  return [...(await sql<ToolRecord[]>`
    insert into tool_records (tool_id, collection, id, data, created_by, updated_by, batch)
    select ${toolId}, ${collection}, r.id, r.data, ${by}, ${by}, ${batch}
    from jsonb_to_recordset(${sql.json(rows as never)}) as r(id text, data jsonb)
    returning id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt"`)];
}

/** How many records this person added from Claude since `since`, across every tool. */
export async function claudeAddsSince(sql: Sql, by: string, since: Date) {
  const [r] = await sql<{ n: number }[]>`select count(*)::int as n from tool_records where batch is not null and created_by = ${by} and created_at > ${since}`;
  return r!.n;
}

/**
 * Takes back a batch Claude added: removes its records that nobody has changed since, and says how
 * many were removed and how many were kept because someone changed them (their work stays). A
 * batch is one person's (they added it in one call), so who added it is any of its records' creator.
 */
export async function removeBatch(
  sql: Sql,
  toolId: string,
  batch: string,
  /** Only if this person added it (null: whoever did). */
  onlyBy: string | null,
): Promise<{ removed: number; kept: number; addedBy: string | null; refused?: true }> {
  const [who] = await sql<{ by: string }[]>`select created_by as by from tool_records where tool_id = ${toolId} and batch = ${batch} limit 1`;
  if (!who) return { removed: 0, kept: 0, addedBy: null };
  if (onlyBy !== null && who.by !== onlyBy) return { removed: 0, kept: 0, addedBy: who.by, refused: true };
  const removed = await sql`delete from tool_records where tool_id = ${toolId} and batch = ${batch} and updated_at = created_at returning 1`;
  const [kept] = await sql<{ n: number }[]>`select count(*)::int as n from tool_records where tool_id = ${toolId} and batch = ${batch}`;
  return { removed: removed.length, kept: kept!.n, addedBy: who.by };
}

/** One record's change from Claude: its fields to set, null removing one. */
export type RecordChange = { id: string; set: Record<string, unknown> };

/**
 * Applies a batch of changes from Claude, all or none: every record must be in the collection, and
 * `check` (given each record as it would become) must find nothing wrong. Changes that set what's
 * already there are skipped. What each changed field held before goes in tool_record_changes under
 * `batch`, so undoChanges can put it back.
 */
export async function changeRecords(
  sql: Sql,
  toolId: string,
  collection: string,
  changes: RecordChange[],
  by: string,
  batch: string,
  check: (data: Record<string, unknown>) => string[],
): Promise<{ missing: string[] } | { problems: string[] } | { changed: ToolRecord[]; unchanged: number }> {
  return sql.begin(async (tx) => {
    const ids = changes.map((c) => c.id);
    const rows = await tx<{ id: string; data: Record<string, unknown> }[]>`
      select id, data from tool_records where tool_id = ${toolId} and collection = ${collection} and id = any(${ids}) for update`;
    const current = new Map(rows.map((r) => [r.id, r.data]));
    const missing = ids.filter((id) => !current.has(id));
    if (missing.length) return { missing };
    const problems: string[] = [];
    const work: { id: string; set: Record<string, unknown>; removed: string[]; before: Record<string, unknown> }[] = [];
    changes.forEach((c, i) => {
      const data = current.get(c.id)!;
      const before: Record<string, unknown> = {};
      const merged = { ...data };
      for (const [k, v] of Object.entries(c.set)) {
        const was = k in data ? data[k] : null;
        if (JSON.stringify(was) === JSON.stringify(v)) continue;
        before[k] = was;
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      if (!Object.keys(before).length) return;
      const bad = check(merged);
      if (bad.length) problems.push(`record ${i + 1} (${c.id}): ${bad.join("; ")}`);
      const keys = Object.keys(before);
      work.push({ id: c.id, set: Object.fromEntries(keys.filter((k) => c.set[k] !== null).map((k) => [k, c.set[k]])), removed: keys.filter((k) => c.set[k] === null), before });
    });
    if (problems.length) return { problems };
    const changed: ToolRecord[] = [];
    for (const w of work) {
      // The change and what it replaced, in one statement, so after_at is the stored time exactly.
      const [r] = await tx<ToolRecord[]>`
        with u as (
          update tool_records set data = (data || ${tx.json(w.set as never)}) - ${w.removed}::text[], updated_by = ${by}, updated_at = now()
          where tool_id = ${toolId} and collection = ${collection} and id = ${w.id}
          returning id, data, created_by, created_at, updated_by, updated_at
        ), c as (
          insert into tool_record_changes (tool_id, batch, collection, record_id, before, after_at, changed_by)
          select ${toolId}, ${batch}, ${collection}, u.id, ${tx.json(w.before as never)}, u.updated_at, ${by} from u
        )
        select id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt" from u`;
      changed.push(r!);
    }
    return { changed, unchanged: changes.length - work.length };
  });
}

/** How many records this person changed from Claude since `since`, across every tool (undone ones too). */
export async function claudeChangesSince(sql: Sql, by: string, since: Date) {
  const [r] = await sql<{ n: number }[]>`select count(*)::int as n from tool_record_changes where changed_by = ${by} and changed_at > ${since}`;
  return r!.n;
}

/**
 * Takes back a batch of changes from Claude: puts back what each changed field held, on every record
 * nobody has changed (or removed) since, and says how many were restored and how many kept. A batch
 * is one person's, and is taken back once.
 */
export async function undoChanges(
  sql: Sql,
  toolId: string,
  batch: string,
  by: string,
  /** Only if this person made it (null: whoever did). */
  onlyBy: string | null,
): Promise<{ restored: number; kept: number; changedBy: string | null; undone?: true; refused?: true }> {
  return sql.begin(async (tx) => {
    const [who] = await tx<{ by: string; undone: boolean }[]>`
      select changed_by as by, bool_or(undone_at is not null) as undone from tool_record_changes
      where tool_id = ${toolId} and batch = ${batch} group by changed_by limit 1`;
    if (!who) return { restored: 0, kept: 0, changedBy: null };
    if (onlyBy !== null && who.by !== onlyBy) return { restored: 0, kept: 0, changedBy: who.by, refused: true };
    if (who.undone) return { restored: 0, kept: 0, changedBy: who.by, undone: true };
    const restored = await tx`
      update tool_records r
      set data = (r.data || (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from jsonb_each(c.before) where jsonb_typeof(value) <> 'null'))
                 - array(select key from jsonb_each(c.before) where jsonb_typeof(value) = 'null'),
          updated_by = ${by}, updated_at = now()
      from tool_record_changes c
      where c.tool_id = ${toolId} and c.batch = ${batch}
        and r.tool_id = c.tool_id and r.collection = c.collection and r.id = c.record_id and r.updated_at = c.after_at
      returning r.id`;
    const done = await tx`update tool_record_changes set undone_at = now() where tool_id = ${toolId} and batch = ${batch} returning 1`;
    return { restored: restored.length, kept: done.length - restored.length, changedBy: who.by };
  });
}

export async function getRecord(sql: Sql, toolId: string, collection: string, id: string): Promise<ToolRecord | null> {
  const [r] = await sql<ToolRecord[]>`${recordSelect(sql)} where tool_id = ${toolId} and collection = ${collection} and id = ${id}`;
  return r ?? null;
}

/**
 * Records in a collection: `where` matches top-level fields exactly; `order` is a field (or
 * createdAt/updatedAt), descending with a leading "-". Field names are checked by the caller.
 */
export async function listRecords(
  sql: Sql,
  toolId: string,
  collection: string,
  q: { where?: Record<string, unknown>; order?: string; limit: number; search?: string },
): Promise<ToolRecord[]> {
  const desc = q.order?.startsWith("-") ?? true;
  const field = q.order?.replace(/^-/, "") ?? "createdAt";
  const by =
    field === "createdAt" ? sql`created_at` : field === "updatedAt" ? sql`updated_at` : sql`data->>${field}`;
  return [
    ...(await sql<ToolRecord[]>`
      ${recordSelect(sql)}
      where tool_id = ${toolId} and collection = ${collection}
      ${recordFilter(sql, q)}
      order by ${by} ${desc ? sql`desc` : sql`asc`}, id
      limit ${q.limit}`),
  ];
}

/**
 * Where a page of records ended: the last one's sort value as text (a time to the microsecond, or
 * the field's value, null when it has none) and its id.
 */
export type RecordCursor = { key: string | null; id: string };

/**
 * One page of a collection and where the next starts (null on the last page). `order` is as for
 * listRecords (newest first by default); records with no value for the field come last, and ties go
 * by id in the same direction. Paging is by value, not offset, so records added while someone pages
 * never make a page repeat or skip one that was already there.
 */
export async function listRecordPage(
  sql: Sql,
  toolId: string,
  collection: string,
  q: { where?: Record<string, unknown>; search?: string; order?: string; limit: number; after?: RecordCursor },
): Promise<{ records: ToolRecord[]; next: RecordCursor | null }> {
  const desc = q.order?.startsWith("-") ?? true;
  const field = q.order?.replace(/^-/, "") ?? "createdAt";
  const time = field === "createdAt" ? sql`created_at` : field === "updatedAt" ? sql`updated_at` : null;
  const by = time ?? sql`(data->>${field})`;
  const dir = desc ? sql`desc` : sql`asc`;
  // The cursor's value goes in as text: typed as a timestamp, the driver would make it a Date and
  // drop the microseconds, skipping every record in the same millisecond.
  const value = (v: string) => (time ? sql`${v}::text::timestamptz` : sql`${v}::text`);
  const past = (a: PendingQuery<Row[]>, b: PendingQuery<Row[]>) => (desc ? sql`${a} < ${b}` : sql`${a} > ${b}`);
  const a = q.after;
  const after = !a
    ? sql``
    : a.key === null
      ? sql`and ${by} is null and ${past(sql`id`, sql`${a.id}`)}`
      : sql`and (${past(by, value(a.key))} or (${by} = ${value(a.key)} and ${past(sql`id`, sql`${a.id}`)}) or ${by} is null)`;
  const rows = await sql<(ToolRecord & { key: string | null })[]>`
    select id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt", ${by}::text as key
    from tool_records
    where tool_id = ${toolId} and collection = ${collection}
    ${recordFilter(sql, q)}
    ${after}
    order by ${by} ${dir} nulls last, id ${dir}
    limit ${q.limit + 1}`;
  const records = rows.slice(0, q.limit).map(({ key: _, ...r }) => r);
  const last = rows[q.limit - 1];
  return { records, next: rows.length > q.limit && last ? { key: last.key, id: last.id } : null };
}

const recordFilter = (sql: Sql, q: { where?: Record<string, unknown>; search?: string }) => sql`
  ${q.where && Object.keys(q.where).length ? sql`and data @> ${sql.json(q.where as never)}` : sql``}
  ${q.search ? sql`and data::text ilike ${"%" + q.search.replace(/[\\%_]/g, (c) => "\\" + c) + "%"}` : sql``}`;

/** How many records in a collection match, for saying how many pages there are. */
export async function countMatching(sql: Sql, toolId: string, collection: string, q: { where?: Record<string, unknown>; search?: string }) {
  const [r] = await sql<{ n: number }[]>`
    select count(*)::int as n from tool_records where tool_id = ${toolId} and collection = ${collection} ${recordFilter(sql, q)}`;
  return r!.n;
}

/** Merges `patch` into a record's fields (null removes a field). Null if there's no such record. */
export async function updateRecord(sql: Sql, toolId: string, collection: string, id: string, patch: Record<string, unknown>, by: string): Promise<ToolRecord | null> {
  const removed = Object.keys(patch).filter((k) => patch[k] === null);
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null));
  const [r] = await sql<ToolRecord[]>`
    update tool_records set data = (data || ${sql.json(set as never)}) - ${removed}::text[], updated_by = ${by}, updated_at = now()
    where tool_id = ${toolId} and collection = ${collection} and id = ${id}
    returning id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt"`;
  return r ?? null;
}

export async function deleteRecord(sql: Sql, toolId: string, collection: string, id: string) {
  return (await sql`delete from tool_records where tool_id = ${toolId} and collection = ${collection} and id = ${id} returning id`).length === 1;
}

export async function countRecords(sql: Sql, toolId: string) {
  const [r] = await sql<{ n: number }[]>`select count(*)::int as n from tool_records where tool_id = ${toolId}`;
  return r!.n;
}

export async function listCollections(sql: Sql, toolId: string): Promise<{ collection: string; records: number }[]> {
  return [...(await sql<{ collection: string; records: number }[]>`
    select collection, count(*)::int as records from tool_records where tool_id = ${toolId} group by collection order by collection`)];
}

// ---------------------------------------------------------------- archiving and removing (migrations/0026)

/** What would go with each tool if it were removed, for the admin deciding (kuriko-web: the gateway can't read issues). */
export interface ToolFootprint {
  records: number;
  deploys: number;
  issues: number;
}

export async function toolFootprints(sql: Sql): Promise<Map<string, ToolFootprint>> {
  const rows = await sql<(ToolFootprint & { id: string })[]>`
    select t.id,
      (select count(*) from tool_records r where r.tool_id = t.id)::int as records,
      (select count(*) from deployments d where d.tool_id = t.id)::int as deploys,
      (select count(*) from tool_issues i where i.tool_id = t.id)::int as issues
    from tools t`;
  return new Map(rows.map(({ id, ...f }) => [id, f]));
}

/** Archives (from active) or restores (archived to active) a tool. False if it isn't there or isn't in the state the move starts from. Who may is the caller's check. */
export async function setToolStatus(sql: Sql, toolId: string, move: "archive" | "restore", by: string): Promise<boolean> {
  const rows =
    move === "archive"
      ? await sql`update tools set status = 'archived', archived_at = now(), archived_by = ${by}, updated_at = now() where id = ${toolId} and status = 'active' returning 1`
      : await sql`update tools set status = 'active', archived_at = null, archived_by = null, updated_at = now() where id = ${toolId} and status = 'archived' returning 1`;
  return rows.length === 1;
}

export interface RemovedTool {
  id: string;
  name: string;
  ownerEmail: string;
  originTag: string | null;
  origin: string | null;
  records: number;
  deploys: number;
  archivedBy: string;
  archivedAt: Date;
  removedBy: string;
  removedAt: Date;
}

const removedSelect = (sql: Sql | TransactionSql) => sql`
  id, name, owner_email as "ownerEmail", origin_tag as "originTag", origin, records, deploys,
  archived_by as "archivedBy", archived_at as "archivedAt", removed_by as "removedBy", removed_at as "removedAt"`;

/** A tool `kuriko tools remove` has removed, if this id was one. */
export async function getRemovedTool(sql: Sql, id: string): Promise<RemovedTool | null> {
  const [t] = await sql<RemovedTool[]>`select ${removedSelect(sql)} from removed_tools where id = ${id}`;
  return t ?? null;
}

export async function listRemovedTools(sql: Sql): Promise<RemovedTool[]> {
  return [...(await sql<RemovedTool[]>`select ${removedSelect(sql)} from removed_tools order by removed_at desc`)];
}

/** An archived tool whoever runs Kuriko could remove, with what would go with it and how much it was used. */
export interface ToolToRemove {
  id: string;
  name: string;
  ownerEmail: string;
  archivedBy: string;
  archivedAt: Date;
  records: number;
  deploys: number;
  /** The last day anyone opened or used it (YYYY-MM-DD), or null if nobody ever has. */
  lastUsed: string | null;
  /** People who used it in the last 30 days. */
  people30: number;
  /** Most people who used it in any 30 days, and the last day of those 30 (null if nobody ever has). */
  peakPeople30: number;
  peakEnded: string | null;
}

/**
 * Archived tools, the ones `kuriko tools remove` offers: the least used first (never used, then
 * longest unused). "Used" is any day someone opened it, did something in it, or had it open
 * (tool_activity, which is kept for as long as the tool is). The busiest 30 days always end on a day
 * it was used, so only those windows are counted.
 */
export async function archivedToolsToRemove(sql: Sql): Promise<ToolToRemove[]> {
  return [...(await sql<ToolToRemove[]>`
    with used as (select tool_id, email, day from tool_activity where opens + actions + minutes > 0)
    select t.id, t.name, t.owner_email as "ownerEmail", t.archived_by as "archivedBy", t.archived_at as "archivedAt",
      (select count(*) from tool_records r where r.tool_id = t.id)::int as records,
      (select count(*) from deployments d where d.tool_id = t.id)::int as deploys,
      (select to_char(max(u.day), 'YYYY-MM-DD') from used u where u.tool_id = t.id) as "lastUsed",
      (select count(distinct u.email) from used u where u.tool_id = t.id and u.day > (now() at time zone 'utc')::date - 30)::int as "people30",
      coalesce(peak.n, 0)::int as "peakPeople30", to_char(peak.day, 'YYYY-MM-DD') as "peakEnded"
    from tools t
    left join lateral (
      select e.day, count(distinct u.email) as n
      from (select distinct day from used where tool_id = t.id) e
      join used u on u.tool_id = t.id and u.day between e.day - 29 and e.day
      group by e.day order by n desc, e.day desc limit 1
    ) peak on true
    where t.status = 'archived'
    order by (select max(u.day) from used u where u.tool_id = t.id) asc nulls first, t.archived_at, t.id`)];
}

/**
 * The last step of `kuriko tools remove`, once the tool's revisions, images and sources are gone
 * from the cloud: its row goes, the database cascades to everything that references it, and
 * removed_tools keeps its id and address retired, in one transaction. Only a tool that is still
 * archived (someone may have restored it meanwhile): null otherwise. Runs as the database's owner
 * (the migrate job), never the gateway.
 */
export async function removeArchivedTool(sql: Sql, toolId: string, by: string): Promise<RemovedTool | null> {
  return sql.begin(async (tx) => {
    const [t] = await tx<{ id: string }[]>`select id from tools where id = ${toolId} and status = 'archived' for update`;
    if (!t) return null;
    const [d] = await tx<RemovedTool[]>`
      insert into removed_tools (id, name, owner_email, origin_tag, origin, records, deploys, archived_by, archived_at, removed_by)
      select t.id, t.name, t.owner_email, t.origin_tag, t.origin,
        (select count(*) from tool_records r where r.tool_id = t.id)::int,
        (select count(*) from deployments d where d.tool_id = t.id)::int, t.archived_by, t.archived_at, ${by}
      from tools t where t.id = ${toolId}
      on conflict (id) do update set
        name = excluded.name, owner_email = excluded.owner_email, origin_tag = excluded.origin_tag, origin = excluded.origin,
        records = excluded.records, deploys = excluded.deploys, archived_by = excluded.archived_by, archived_at = excluded.archived_at,
        removed_by = excluded.removed_by, removed_at = now()
      returning ${removedSelect(tx)}`;
    await tx`delete from tools where id = ${toolId}`;
    await tx`insert into audit_events (actor, action, target, result, detail) values (${by}, 'remove_tool', ${toolId}, 'allowed', ${`${d!.records} records, ${d!.deploys} deploys`})`;
    return d!;
  });
}

/** Every record a tool keeps, by collection, oldest first: the export offered before it's removed. */
export async function exportRecords(sql: Sql, toolId: string): Promise<Record<string, ToolRecord[]>> {
  const rows = await sql<(ToolRecord & { collection: string })[]>`
    select collection, id, data, created_by as "createdBy", created_at as "createdAt", updated_by as "updatedBy", updated_at as "updatedAt"
    from tool_records where tool_id = ${toolId} order by collection, created_at, id`;
  const out: Record<string, ToolRecord[]> = {};
  for (const { collection, ...r } of rows) (out[collection] ??= []).push(r);
  return out;
}

// ---------------------------------------------------------------- teams' members (migrations/0022)

/** Teams tools are shared with (one tool's, or every tool's). */
export async function sharedTeams(sql: Sql, toolId?: string): Promise<string[]> {
  const rows = await sql<{ who: string }[]>`
    select distinct who from tool_shares where kind = 'team' ${toolId ? sql`and tool_id = ${toolId}` : sql``} order by who`;
  return rows.map((r) => r.who);
}

/** Which of these teams haven't been checked in the last `maxAgeSeconds` (or ever). */
export async function staleTeams(sql: Sql, teams: string[], maxAgeSeconds: number): Promise<string[]> {
  if (!teams.length) return [];
  const fresh = await sql<{ team: string }[]>`
    select team from team_checks where team = any(${teams}) and checked_at > now() - make_interval(secs => ${maxAgeSeconds})`;
  const ok = new Set(fresh.map((r) => r.team));
  return teams.filter((t) => !ok.has(t));
}

/** Records the directory's answer for a team: its members, or null when it has no such group. */
export async function saveTeam(sql: Sql, team: string, members: string[] | null) {
  const emails = [...new Set((members ?? []).map((m) => m.toLowerCase()))];
  await sql.begin(async (tx) => {
    await tx`
      insert into team_checks (team, checked_at, found, members) values (${team}, now(), ${members !== null}, ${emails.length})
      on conflict (team) do update set checked_at = now(), found = excluded.found, members = excluded.members`;
    await tx`delete from team_members where team = ${team} and not (email = any(${emails}))`;
    if (emails.length)
      await tx`insert into team_members (team, email) select ${team}, e from unnest(${emails}::text[]) as e on conflict do nothing`;
  });
}

/** What the directory last said about teams: which were checked, and found, with how many members. */
export async function teamChecks(sql: Sql, teams?: string[]): Promise<{ team: string; checkedAt: Date; found: boolean; members: number }[]> {
  return [...(await sql<{ team: string; checkedAt: Date; found: boolean; members: number }[]>`
    select team, checked_at as "checkedAt", found, members from team_checks ${teams ? sql`where team = any(${teams})` : sql``}`)];
}

/**
 * For withTeams (packages/access): the teams checked against the directory, and which of them each
 * of these people is in.
 */
export async function directoryTeams(sql: Sql, emails: string[]): Promise<{ checked: Set<string>; memberOf: Map<string, string[]> }> {
  const lower = [...new Set(emails.map((e) => e.toLowerCase()))];
  const [checked, members] = await Promise.all([
    sql<{ team: string }[]>`select team from team_checks`,
    lower.length ? sql<{ team: string; email: string }[]>`select team, email from team_members where email = any(${lower})` : Promise.resolve([]),
  ]);
  const memberOf = new Map<string, string[]>();
  for (const m of members) memberOf.set(m.email, [...(memberOf.get(m.email) ?? []), m.team]);
  return { checked: new Set(checked.map((r) => r.team)), memberOf };
}

/** The person with their teams as the directory last said (withTeams): call it before deciding tool access. */
export async function withDirectoryTeams(sql: Sql, p: Principal): Promise<Principal> {
  const d = await directoryTeams(sql, [p.email]);
  return withTeams(p, { checked: d.checked, memberOf: d.memberOf.get(p.email.toLowerCase()) ?? [] });
}

/** The same, for many people at once (who can open a tool). */
export async function allWithDirectoryTeams(sql: Sql, ps: Principal[]): Promise<Principal[]> {
  const d = await directoryTeams(sql, ps.map((p) => p.email));
  return ps.map((p) => withTeams(p, { checked: d.checked, memberOf: d.memberOf.get(p.email.toLowerCase()) ?? [] }));
}

// ---------------------------------------------------------------- people (from SSO sign-ins)

/**
 * People's pictures from sign-in (Better Auth's user.image), by lower-case email, for kuriko-web
 * to show them. The gateway's role can't read that column: it only shows names.
 */
export async function pictures(sql: Sql, emails: string[]): Promise<Map<string, string>> {
  if (!emails.length) return new Map();
  const rows = await sql<{ email: string; image: string | null }[]>`
    select lower(email) as email, image from "user" where lower(email) = any(${emails.map((e) => e.toLowerCase())}) and image like 'https://%'`;
  return new Map(rows.filter((r) => r.image).map((r) => [r.email, r.image!]));
}

export interface Person {
  email: string;
  /** As the identity provider gave it at their last sign-in. */
  name: string;
  idpGroups: string[];
}

/**
 * Everyone who has signed in to Kuriko (or just these emails), with their name and groups as of
 * their last sign-in. The user table belongs to kuriko-web's auth; it may not exist yet (a fresh
 * database, or the gateway's own tests), which means nobody has signed in.
 */
export async function people(sql: Sql, emails?: string[]): Promise<Person[]> {
  try {
    const rows = await sql<{ email: string; name: string; idpGroups: unknown }[]>`
      select email, name, "idpGroups" from "user"
      ${emails ? sql`where email = any(${emails})` : sql``}
      order by name limit 5000`;
    return rows.map((r) => {
      const g = typeof r.idpGroups === "string" ? JSON.parse(r.idpGroups) : r.idpGroups;
      return { email: r.email, name: r.name, idpGroups: Array.isArray(g) ? g.filter((x): x is string => typeof x === "string") : [] };
    });
  } catch (e) {
    if ((e as { code?: string }).code === "42P01") return []; // no user table yet
    throw e;
  }
}

// ---------------------------------------------------------------- data sources

export async function listConnectors(sql: Sql): Promise<Connector[]> {
  return [...(await sql<Connector[]>`
    select id, name, kind, credential_mode as "credentialMode", secret_ref as "secretRef", config from connectors order by id`)];
}

export interface MyConnection {
  connector: string;
  /** Who they connected as there, if the source said. */
  account: string | null;
  workspace: string | null;
  connectedAt: Date;
}

/** Someone's own per-person connections: who they connected as, never the token. */
export async function myConnections(sql: Sql, email: string): Promise<MyConnection[]> {
  return [
    ...(await sql<MyConnection[]>`
      select connector_id as connector, account, workspace, updated_at as "connectedAt"
      from user_connections where email = ${email.toLowerCase()} order by connector_id`),
  ];
}
