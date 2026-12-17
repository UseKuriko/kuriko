import type { Sql } from "postgres";

// How tools are used (migrations/0019): the gateway adds to these rows, a tool's Analytics page reads
// them. Days are UTC dates, as YYYY-MM-DD.

/** Counts the gateway gathered for one tool, person and day since it last wrote them down. */
export interface ActivityDelta {
  toolId: string;
  email: string;
  day: string;
  opens: number;
  actions: number;
  minutes: number;
  denied: number;
  firstAt: Date;
  lastAt: Date;
}

/** Adds counts to the day's rows in one statement (several gateways may add to the same row). */
export async function recordActivity(sql: Sql, deltas: readonly ActivityDelta[]) {
  if (!deltas.length) return;
  const rows = deltas.map((d) => ({ ...d, firstAt: d.firstAt.toISOString(), lastAt: d.lastAt.toISOString() }));
  await sql`
    insert into tool_activity (tool_id, email, day, opens, actions, minutes, denied, first_at, last_at)
    select r."toolId", r.email, r.day, r.opens, r.actions, r.minutes, r.denied, r."firstAt", r."lastAt"
    from jsonb_to_recordset(${sql.json(rows as never)}) as r("toolId" text, email text, day date, opens int, actions int, minutes int, denied int, "firstAt" timestamptz, "lastAt" timestamptz)
    -- A tool deleted since: nothing to count it against.
    where exists (select 1 from tools t where t.id = r."toolId")
    on conflict (tool_id, day, email) do update set
      opens = tool_activity.opens + excluded.opens,
      actions = tool_activity.actions + excluded.actions,
      minutes = tool_activity.minutes + excluded.minutes,
      denied = tool_activity.denied + excluded.denied,
      first_at = least(tool_activity.first_at, excluded.first_at),
      last_at = greatest(tool_activity.last_at, excluded.last_at)`;
}

export interface ActivityDay {
  email: string;
  day: string;
  opens: number;
  actions: number;
  minutes: number;
  denied: number;
  firstAt: Date;
  lastAt: Date;
}

/** A tool's rows from `since` (a YYYY-MM-DD day) on. */
export async function toolActivity(sql: Sql, toolId: string, since: string): Promise<ActivityDay[]> {
  return [...(await sql<ActivityDay[]>`
    select email, to_char(day, 'YYYY-MM-DD') as day, opens, actions, minutes, denied, first_at as "firstAt", last_at as "lastAt"
    from tool_activity where tool_id = ${toolId} and day >= ${since}::date
    order by day, email`)];
}

/** Everyone who has ever used a tool: their first and last day, and on how many days. */
export async function toolUsers(sql: Sql, toolId: string): Promise<{ email: string; first: string; last: string; days: number }[]> {
  return [...(await sql<{ email: string; first: string; last: string; days: number }[]>`
    select email, to_char(min(day), 'YYYY-MM-DD') as first, to_char(max(day), 'YYYY-MM-DD') as last, count(*)::int as days
    from tool_activity where tool_id = ${toolId} and opens + actions + minutes > 0
    group by email`)];
}

/** Who has had a tool open in the last `seconds` (the SDK checks in every 30s while it's visible). */
export async function hereNow(sql: Sql, toolId: string, seconds = 90): Promise<string[]> {
  const rows = await sql<{ email: string }[]>`
    select distinct email from tool_activity
    where tool_id = ${toolId} and day >= (now() at time zone 'utc')::date - 1
      and minutes > 0 and last_at > now() - make_interval(secs => ${seconds})
    order by email`;
  return rows.map((r) => r.email);
}

/** Records people added through a tool lately, by person, collection and hour: never what's in them. */
export async function recentAdds(sql: Sql, toolId: string, days = 14): Promise<{ email: string; collection: string; count: number; at: Date }[]> {
  return [...(await sql<{ email: string; collection: string; count: number; at: Date }[]>`
    select created_by as email, collection, count(*)::int as count, max(created_at) as at
    from tool_records
    where tool_id = ${toolId} and created_at > now() - make_interval(days => ${days})
    group by created_by, collection, date_trunc('hour', created_at)
    order by max(created_at) desc limit 30`)];
}

/** Versions published, with what their deploy said it changed. */
export async function releases(sql: Sql, toolId: string, since: string): Promise<{ deploy: string; message: string | null; by: string; kind: "publish" | "rollback"; at: Date }[]> {
  return [...(await sql<{ deploy: string; message: string | null; by: string; kind: "publish" | "rollback"; at: Date }[]>`
    select p.deployment_id as deploy, d.message, p.by_email as by, p.kind, p.at
    from publications p left join deployments d on d.id = p.deployment_id
    where p.tool_id = ${toolId} and p.at >= ${since}::date
    order by p.at`)];
}

/** Feature requests and bug reports opened lately, for the activity feed. */
export async function recentIssues(sql: Sql, toolId: string, days = 14): Promise<{ number: number; kind: "feature" | "bug"; title: string; author: string; at: Date }[]> {
  return [...(await sql<{ number: number; kind: "feature" | "bug"; title: string; author: string; at: Date }[]>`
    select number, kind, title, author, created_at as at from tool_issues
    where tool_id = ${toolId} and created_at > now() - make_interval(days => ${days})
    order by created_at desc limit 10`)];
}

/**
 * Feedback on a tool: feature requests and bug reports opened, comments and votes on them. Who and
 * when only, for the Contributions part of its Analytics page.
 */
export async function toolFeedback(sql: Sql, toolId: string, days = 60): Promise<{ email: string; kind: "request" | "bug" | "comment" | "vote"; at: Date }[]> {
  return [...(await sql<{ email: string; kind: "request" | "bug" | "comment" | "vote"; at: Date }[]>`
    select author as email, case kind when 'feature' then 'request' else 'bug' end as kind, created_at as at
      from tool_issues where tool_id = ${toolId} and created_at > now() - make_interval(days => ${days})
    union all
    select author, 'comment', at from tool_issue_events
      where tool_id = ${toolId} and kind = 'comment' and at > now() - make_interval(days => ${days})
    union all
    select email, 'vote', at from tool_issue_votes
      where tool_id = ${toolId} and at > now() - make_interval(days => ${days})`)];
}

// ---------------------------------------------------------------- across every tool (Admin → Analytics)

/** Every tool that isn't archived: what Admin → Analytics lists. */
export async function activeTools(sql: Sql): Promise<{ id: string; name: string; ownerEmail: string; published: boolean; createdAt: Date }[]> {
  return [...(await sql<{ id: string; name: string; ownerEmail: string; published: boolean; createdAt: Date }[]>`
    select id, name, owner_email as "ownerEmail", live_revision is not null as published, created_at as "createdAt"
    from tools where status = 'active' order by name`)];
}

/** Every tool's days of use from `since` on (archived tools' too), only what the page counts. */
export async function allActivity(sql: Sql, since: string): Promise<{ toolId: string; email: string; day: string; actions: number; minutes: number }[]> {
  return [...(await sql<{ toolId: string; email: string; day: string; actions: number; minutes: number }[]>`
    select tool_id as "toolId", email, to_char(day, 'YYYY-MM-DD') as day, actions, minutes
    from tool_activity where day >= ${since}::date and opens + actions + minutes > 0
    order by day`)];
}

/** Each person's first day using any tool, and each tool's last day of use: ever, not just lately. */
export async function firstAndLastDays(sql: Sql): Promise<{ firstDay: Map<string, string>; lastUsed: Map<string, string> }> {
  const [first, last] = await Promise.all([
    sql<{ email: string; day: string }[]>`
      select email, to_char(min(day), 'YYYY-MM-DD') as day from tool_activity where opens + actions + minutes > 0 group by email`,
    sql<{ toolId: string; day: string }[]>`
      select tool_id as "toolId", to_char(max(day), 'YYYY-MM-DD') as day from tool_activity where opens + actions + minutes > 0 group by tool_id`,
  ]);
  return { firstDay: new Map(first.map((r) => [r.email, r.day])), lastUsed: new Map(last.map((r) => [r.toolId, r.day])) };
}

/** How many people have any tool open now (seen in the last `seconds`). */
export async function hereAnywhere(sql: Sql, seconds = 90): Promise<number> {
  const [r] = await sql<{ n: number }[]>`
    select count(distinct email)::int as n from tool_activity
    where day >= (now() - make_interval(secs => ${seconds}))::date and last_at > now() - make_interval(secs => ${seconds})`;
  return r!.n;
}

// ---------------------------------------------------------------- the home page

export interface HomeUsage {
  /** How many people used it in the last 30 days (a count, never who). */
  people: number;
  /** When this person last had it open, as an instant. */
  mine: Date | null;
}

/** For the home page's list, so it can sort by use: each tool's people lately, and this person's last open. */
export async function homeUsage(sql: Sql, email: string, toolIds: readonly string[]): Promise<Map<string, HomeUsage>> {
  if (!toolIds.length) return new Map();
  const rows = await sql<{ toolId: string; people: number; mine: Date | null }[]>`
    select tool_id as "toolId",
      count(distinct email) filter (where day >= current_date - 29 and opens + actions + minutes > 0)::int as people,
      max(last_at) filter (where email = ${email.toLowerCase()}) as mine
    from tool_activity where tool_id = any(${toolIds as string[]}) group by tool_id`;
  return new Map(rows.map((r) => [r.toolId, { people: r.people, mine: r.mine }]));
}
