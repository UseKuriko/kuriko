// Feature requests and bug reports on a tool. These only store and read: who may do what (open,
// comment, close, label) is decided by the caller, with the person's principal.
import type { IssueKind } from "@kuriko/access";
import type { Sql } from "postgres";

export interface IssueSummary {
  number: number;
  kind: IssueKind;
  title: string;
  labels: string[];
  author: string;
  open: boolean;
  createdAt: Date;
  updatedAt: Date;
  comments: number;
  votes: number;
  /** Whether the person asking voted for it. */
  voted: boolean;
  /** Changed by someone else since the person asking last read it. */
  unread: boolean;
}

export interface IssueEvent {
  id: number;
  kind: "comment" | "closed" | "reopened";
  author: string;
  body: string | null;
  at: Date;
  /** A closing that came from publishing a version that fixes it: that deploy. */
  deploymentId: string | null;
}

export interface Issue extends IssueSummary {
  body: string;
  events: IssueEvent[];
}

const SUMMARY = (sql: Sql, email: string) => sql`
  i.number, i.kind, i.title, i.labels, i.author, i.open, i.created_at as "createdAt", i.updated_at as "updatedAt",
  (select count(*) from tool_issue_events e where e.tool_id = i.tool_id and e.number = i.number and e.kind = 'comment')::int as comments,
  (select count(*) from tool_issue_votes v where v.tool_id = i.tool_id and v.number = i.number)::int as votes,
  exists (select 1 from tool_issue_votes v where v.tool_id = i.tool_id and v.number = i.number and v.email = ${email}) as voted,
  (i.updated_by <> ${email} and coalesce((
    select r.read_at < i.updated_at from tool_issue_reads r where r.tool_id = i.tool_id and r.number = i.number and r.email = ${email}
  ), true)) as unread`;

/** A tool's issues of one kind, newest first. */
export async function listIssues(sql: Sql, toolId: string, kind: IssueKind, email: string, limit = 500): Promise<IssueSummary[]> {
  return [
    ...(await sql<IssueSummary[]>`
      select ${SUMMARY(sql, email)} from tool_issues i
      where i.tool_id = ${toolId} and i.kind = ${kind}
      order by i.number desc limit ${limit}`),
  ];
}

export async function getIssue(sql: Sql, toolId: string, number: number, email: string): Promise<Issue | null> {
  const [i] = await sql<(IssueSummary & { body: string })[]>`
    select ${SUMMARY(sql, email)}, i.body from tool_issues i where i.tool_id = ${toolId} and i.number = ${number}`;
  if (!i) return null;
  const events = await sql<IssueEvent[]>`
    select id::int, kind, author, body, at, deployment_id as "deploymentId" from tool_issue_events
    where tool_id = ${toolId} and number = ${number} order by id`;
  return { ...i, events: [...events] };
}

/** Opens an issue with the tool's next number. The author has read it and votes for it, as on a tracker. */
export async function openIssue(sql: Sql, toolId: string, i: { kind: IssueKind; title: string; body: string; labels: string[]; author: string }): Promise<number> {
  return sql.begin(async (tx) => {
    // One opener at a time per tool, so numbers never collide. An advisory lock, not a row lock on
    // the tool: locking a row needs UPDATE on tools, which kuriko-web's role doesn't have.
    await tx`select pg_advisory_xact_lock(hashtextextended(${`kuriko-issues:${toolId}`}, 0))`;
    const [row] = await tx<{ number: number }[]>`
      insert into tool_issues (tool_id, number, kind, title, body, labels, author, updated_by)
      select ${toolId}, coalesce(max(number), 0) + 1, ${i.kind}, ${i.title}, ${i.body}, ${i.labels}, ${i.author}, ${i.author}
      from tool_issues where tool_id = ${toolId}
      returning number`;
    const number = row!.number;
    await tx`insert into tool_issue_votes (tool_id, number, email) values (${toolId}, ${number}, ${i.author})`;
    await tx`insert into tool_issue_reads (tool_id, number, email) values (${toolId}, ${number}, ${i.author})`;
    return number;
  }) as Promise<number>;
}

/** Adds a comment, or closes or reopens (a no-op if it's already that way). False if there's no such issue. */
export async function addIssueEvent(sql: Sql, toolId: string, number: number, e: { kind: IssueEvent["kind"]; author: string; body?: string }): Promise<boolean> {
  return sql.begin(async (tx) => {
    const open = e.kind === "closed" ? false : e.kind === "reopened" ? true : null;
    const [row] = await tx<{ open: boolean }[]>`select open from tool_issues where tool_id = ${toolId} and number = ${number} for update`;
    if (!row) return false;
    if (open !== null && row.open === open) return true;
    await tx`insert into tool_issue_events (tool_id, number, kind, author, body) values (${toolId}, ${number}, ${e.kind}, ${e.author}, ${e.kind === "comment" ? e.body! : null})`;
    await tx`
      update tool_issues set updated_at = now(), updated_by = ${e.author} ${open === null ? tx`` : tx`, open = ${open}`}
      where tool_id = ${toolId} and number = ${number}`;
    await markIssueRead(tx as unknown as Sql, toolId, number, e.author);
    return true;
  }) as Promise<boolean>;
}

export async function setIssueVote(sql: Sql, toolId: string, number: number, email: string, voted: boolean) {
  if (voted) await sql`insert into tool_issue_votes (tool_id, number, email) values (${toolId}, ${number}, ${email}) on conflict do nothing`;
  else await sql`delete from tool_issue_votes where tool_id = ${toolId} and number = ${number} and email = ${email}`;
}

export async function setIssueLabels(sql: Sql, toolId: string, number: number, labels: string[]) {
  await sql`update tool_issues set labels = ${labels} where tool_id = ${toolId} and number = ${number}`;
}

export async function markIssueRead(sql: Sql, toolId: string, number: number, email: string) {
  await sql`
    insert into tool_issue_reads (tool_id, number, email) values (${toolId}, ${number}, ${email})
    on conflict (tool_id, number, email) do update set read_at = now()`;
}

/** Open issues of each kind changed by someone else since this person last read them. */
export async function unreadIssues(sql: Sql, toolId: string, email: string): Promise<Record<IssueKind, number>> {
  const rows = await sql<{ kind: IssueKind; n: number }[]>`
    select i.kind, count(*)::int as n from tool_issues i
    left join tool_issue_reads r on r.tool_id = i.tool_id and r.number = i.number and r.email = ${email}
    where i.tool_id = ${toolId} and i.open and i.updated_by <> ${email} and (r.read_at is null or r.read_at < i.updated_at)
    group by i.kind`;
  return { feature: rows.find((r) => r.kind === "feature")?.n ?? 0, bug: rows.find((r) => r.kind === "bug")?.n ?? 0 };
}

// ---------------------------------------------------------------- fixes (migrations/0031)

/** Of these numbers, the ones that are open issues on this tool. */
export async function openIssueNumbers(sql: Sql, toolId: string, numbers: readonly number[]): Promise<number[]> {
  if (!numbers.length) return [];
  const rows = await sql<{ number: number }[]>`select number from tool_issues where tool_id = ${toolId} and open and number = any(${numbers as number[]}) order by number`;
  return rows.map((r) => r.number);
}

/** Records that a deploy addresses these issues of its tool. */
export async function recordFixes(sql: Sql, toolId: string, deploymentId: string, numbers: readonly number[]) {
  if (!numbers.length) return;
  await sql`
    insert into deployment_fixes (deployment_id, tool_id, number)
    select ${deploymentId}, ${toolId}, n from unnest(${numbers as number[]}::int[]) as n
    on conflict do nothing`;
}

/** Each of a tool's deploys that says it fixes something, with the numbers. */
export async function fixesByDeploy(sql: Sql, toolId: string): Promise<Map<string, number[]>> {
  const rows = await sql<{ deploymentId: string; numbers: number[] }[]>`
    select deployment_id as "deploymentId", array_agg(number order by number) as numbers
    from deployment_fixes where tool_id = ${toolId} group by deployment_id`;
  return new Map(rows.map((r) => [r.deploymentId, r.numbers]));
}

/** The deploys that say they fix one issue, newest first. */
export async function fixesFor(sql: Sql, toolId: string, number: number): Promise<{ deploymentId: string; createdAt: Date; by: string; ready: boolean; revisionId: string | null }[]> {
  return [
    ...(await sql<{ deploymentId: string; createdAt: Date; by: string; ready: boolean; revisionId: string | null }[]>`
      select d.id as "deploymentId", d.created_at as "createdAt", d.created_by as by, d.state = 'ready' as ready, d.revision_id as "revisionId"
      from deployment_fixes f join deployments d on d.id = f.deployment_id
      where f.tool_id = ${toolId} and f.number = ${number} order by d.created_at desc`),
  ];
}

/**
 * Closes the open issues a deploy says it fixes, now that it's live: each gets a closed event by
 * whoever made it live, naming the deploy. Returns the numbers it closed.
 */
export async function closeFixed(sql: Sql, toolId: string, deploymentId: string, by: string): Promise<number[]> {
  return sql.begin(async (tx) => {
    const closed = await tx<{ number: number }[]>`
      update tool_issues i set open = false, updated_at = now(), updated_by = ${by}
      from deployment_fixes f
      where f.deployment_id = ${deploymentId} and i.tool_id = f.tool_id and i.number = f.number and i.tool_id = ${toolId} and i.open
      returning i.number`;
    for (const { number } of closed)
      await tx`insert into tool_issue_events (tool_id, number, kind, author, deployment_id) values (${toolId}, ${number}, 'closed', ${by}, ${deploymentId})`;
    return closed.map((r) => r.number).sort((a, b) => a - b);
  }) as Promise<number[]>;
}

/**
 * For the home page: each of these tools whose newest ready version is newer than what's live (or
 * that has never been live), with what it says it fixes.
 */
export async function waitingPreviews(sql: Sql, toolIds: readonly string[]): Promise<{ toolId: string; deploymentId: string; createdAt: Date; by: string; message: string | null; fixes: number }[]> {
  if (!toolIds.length) return [];
  return [
    ...(await sql<{ toolId: string; deploymentId: string; createdAt: Date; by: string; message: string | null; fixes: number }[]>`
      select n.tool_id as "toolId", n.id as "deploymentId", n.created_at as "createdAt", n.created_by as by, n.message,
        (select count(*) from deployment_fixes f join tool_issues i on i.tool_id = f.tool_id and i.number = f.number where f.deployment_id = n.id and i.open)::int as fixes
      from tools t
      join lateral (
        select d.* from deployments d where d.tool_id = t.id and d.state = 'ready' order by d.created_at desc limit 1
      ) n on true
      left join deployments l on l.tool_id = t.id and l.revision_id = t.live_revision
      where t.id = any(${toolIds as string[]}) and t.status = 'active'
        and (n.revision_id is distinct from t.live_revision) and (l.id is null or n.created_at > l.created_at)
      order by n.created_at desc`),
  ];
}

