// A tool's Analytics page, worked out from what the gateway counted (packages/db activity.ts). Pure:
// the caller loads the rows and says who's looking; everything here is arithmetic and wording, so
// it's tested without a database.
//
// The page answers one question: is this tool useful? Not by opens alone (forty people opening it
// once says less than three using it every day) but by who it reached, who came back, and who did
// something with it.

export type Mode = "people" | "teams";

/** Where someone is with a tool. */
export type Status = "regular" | "new" | "occasional" | "fading" | "tried" | "never";

export const STATUS_LABEL: Record<Status, string> = {
  regular: "Regular",
  new: "New",
  occasional: "Occasional",
  fading: "Fading",
  tried: "Tried once",
  never: "Never opened",
};

export const STATUS_HINT: Record<Status, string> = {
  regular: "Used it in at least 3 of the last 4 weeks",
  new: "Started in the last 2 weeks",
  occasional: "Comes back now and then",
  fading: "Used to use it, but not in the last 2 weeks",
  tried: "Used it on one day, a while ago",
  never: "Can open it, hasn't yet",
};

export interface UsageInput {
  now: Date;
  timeZone?: string;
  mode: Mode;
  tool: { name: string; visibility: "private" | "org"; owner: string };
  /** Everyone who can open the tool now, with their teams (policy groups, not "everyone"). */
  audience: { email: string; name: string; teams: string[] }[];
  /** Names and teams for anyone else in the rows (people it's no longer shared with). */
  others: Record<string, { name: string; teams: string[] }>;
  /** The last 90 days of rows. */
  activity: { email: string; day: string; opens: number; actions: number; minutes: number; denied: number; firstAt: Date | string; lastAt: Date | string }[];
  /** Everyone who has ever used it. */
  users: { email: string; first: string; last: string; days: number }[];
  here: string[];
  releases: { deploy: string; message: string | null; by: string; kind: "publish" | "rollback"; at: Date | string }[];
  adds: { email: string; collection: string; count: number; at: Date | string }[];
  issues: { number: number; kind: "feature" | "bug"; title: string; author: string; at: Date | string }[];
  /** The last 60 days of feedback: requests and bugs opened, comments and votes on them. */
  feedback: { email: string; kind: "request" | "bug" | "comment" | "vote"; at: Date | string }[];
}

export interface PersonRow {
  email: string;
  name: string;
  teams: string[];
  status: Status;
  here: boolean;
  /** When they last had it open (ISO), if ever in the last 90 days. */
  lastSeen: string | null;
  /** The last 28 days, oldest first: 0 not used, 1–3 more minutes. */
  strip: number[];
  minutes30: number;
  actions30: number;
}

export interface TeamRow {
  name: string;
  members: number;
  /** Members who used it in the last 28 days. */
  active: number;
  /** Members this week, and the week before. */
  week: number;
  lastWeek: number;
  lastUsed: string | null;
}

export type FeedItem =
  | { kind: "joined"; email: string; at: string }
  | { kind: "added"; email: string; collection: string; count: number; at: string }
  | { kind: "release"; email: string; label: string; rollback: boolean; at: string }
  | { kind: "issue"; email: string; issue: "feature" | "bug"; number: number; title: string; at: string };

/** Feedback in the last 30 days, by kind. */
export interface FeedbackCounts {
  requests: number;
  bugs: number;
  comments: number;
  votes: number;
}

/** Someone, or a team, who put something back in the last 30 days. */
export interface ContributorRow {
  /** An email for a person, a team's name for a team. */
  key: string;
  name: string;
  changes: number;
  feedback: FeedbackCounts;
  /** For a team: how many of its members contributed, of how many. */
  members?: number;
  contributors?: number;
}

/**
 * The other half of useful: not who opens it, but who puts something back. Changes made through it
 * (records added, edited, removed, rows written) and feedback that makes it better. The last 30
 * days, against the 30 before.
 */
export interface Contributions {
  changes: number;
  changesBefore: number;
  /** People who used it or gave feedback in the last 30 days, and how many of them contributed. */
  active: number;
  contributors: number;
  feedback: FeedbackCounts;
  feedbackBefore: number;
  /** People (owners' view) or teams (everyone else), most changes first. */
  top: ContributorRow[];
  /** One sentence: what kind of tool the numbers say it is. */
  summary: string;
}

export interface UsageView {
  mode: Mode;
  at: string;
  /** Nothing recorded yet: the page explains instead of showing empty charts. */
  empty: boolean;
  headline: string;
  summary: string;
  audience: number;
  stats: {
    week: number;
    lastWeek: number;
    /** Minutes spent this week, everyone together. */
    weekMinutes: number;
    regulars: number;
    reached: number;
    /** Of those who started 1–8 weeks ago, the share who came back after their first week; null with fewer than 3. */
    returning: { share: number; of: number } | null;
  };
  /** One entry per day for 90 days, oldest first. */
  daily: { day: string; people: number; first: number }[];
  /** One entry per week for 13 weeks (each ending on the day shown), oldest first. */
  weekly: { day: string; people: number; first: number }[];
  releases: { day: string; at: string; label: string; rollback: boolean }[];
  live: { count: number; people: { email: string; name: string }[] };
  teams: TeamRow[];
  /** Teams too small to show on their own when only teams are shown (fewer than MIN_TEAM people). */
  hiddenTeams: number;
  people: PersonRow[] | null;
  wantsIn: { email: string; name: string; at: string }[] | null;
  feed: FeedItem[] | null;
  contributions: Contributions;
  names: Record<string, string>;
}

/** When only teams are shown, a team this small would show a person: it's combined instead. */
export const MIN_TEAM = 3;
const DAY = 86_400_000;

export const dayOf = (d: Date, timeZone = "UTC") => {
  if (timeZone === "UTC") return d.toISOString().slice(0, 10);
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
};
export const addDays = (day: string, n: number) => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY));
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const iso = (d: Date | string) => (typeof d === "string" ? new Date(d) : d).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shortDate = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export function buildUsage(i: UsageInput): UsageView {
  const tz = i.timeZone ?? "UTC";
  const today = dayOf(i.now, tz);
  const people = i.mode === "people";
  const audience = new Map(i.audience.map((a) => [a.email, a]));
  const who = (email: string) => audience.get(email) ?? (i.others[email] ? { email, ...i.others[email] } : { email, name: email, teams: [] });
  const used = (r: UsageInput["activity"][number]) => r.opens + r.actions + r.minutes > 0;

  // ---------------------------------------------------------------- per person
  const byPerson = new Map<string, { days: Map<string, number>; actions30: number; minutes30: number; lastAt: string | null }>();
  const wanted = new Map<string, string>();
  for (const r of i.activity) {
    const ago = daysBetween(r.day, today);
    if (r.denied > 0 && ago < 30 && !audience.has(r.email)) {
      const at = iso(r.lastAt);
      if (!wanted.has(r.email) || wanted.get(r.email)! < at) wanted.set(r.email, at);
    }
    if (!used(r)) continue;
    const p = byPerson.get(r.email) ?? { days: new Map(), actions30: 0, minutes30: 0, lastAt: null };
    p.days.set(r.day, (p.days.get(r.day) ?? 0) + Math.max(r.minutes, 1));
    if (ago < 30) {
      p.actions30 += r.actions;
      p.minutes30 += r.minutes;
    }
    const at = iso(r.lastAt);
    if (!p.lastAt || at > p.lastAt) p.lastAt = at;
    byPerson.set(r.email, p);
  }
  const ever = new Map(i.users.map((u) => [u.email, u]));
  const activeIn = (email: string, from: number, to: number) => {
    // Days ago, inclusive: activeIn(x, 0, 6) is this week.
    const p = byPerson.get(email);
    if (!p) return false;
    for (const d of p.days.keys()) {
      const ago = daysBetween(d, today);
      if (ago >= from && ago <= to) return true;
    }
    return false;
  };

  const statusOf = (email: string): Status => {
    const u = ever.get(email);
    if (!u) return "never";
    const sinceFirst = daysBetween(u.first, today);
    const sinceLast = daysBetween(u.last, today);
    if (sinceFirst < 14) return "new";
    const weeks = [0, 1, 2, 3].filter((w) => activeIn(email, w * 7, w * 7 + 6)).length;
    if (weeks >= 3) return "regular";
    if (u.days <= 1) return "tried";
    if (sinceLast >= 14) return "fading";
    return "occasional";
  };

  const everyone = new Set([...audience.keys(), ...byPerson.keys()]);
  const here = new Set(i.here);
  const rows: PersonRow[] = [...everyone].map((email) => {
    const w = who(email);
    const p = byPerson.get(email);
    const strip = Array.from({ length: 28 }, (_, k) => {
      const m = p?.days.get(addDays(today, k - 27)) ?? 0;
      return m === 0 ? 0 : m < 5 ? 1 : m < 30 ? 2 : 3;
    });
    return {
      email, name: w.name || email, teams: w.teams, status: statusOf(email), here: here.has(email),
      lastSeen: p?.lastAt ?? null, strip, minutes30: p?.minutes30 ?? 0, actions30: p?.actions30 ?? 0,
    };
  });
  rows.sort((a, b) =>
    Number(b.here) - Number(a.here) ||
    (b.lastSeen ?? "").localeCompare(a.lastSeen ?? "") ||
    a.name.localeCompare(b.name));

  // ---------------------------------------------------------------- the numbers
  const activeSet = (from: number, to: number) => new Set([...byPerson.keys()].filter((e) => activeIn(e, from, to)));
  const week = activeSet(0, 6);
  const lastWeek = activeSet(7, 13);
  const weekMinutes = i.activity.filter((r) => daysBetween(r.day, today) < 7).reduce((n, r) => n + r.minutes, 0);
  const regulars = rows.filter((r) => r.status === "regular").length;
  const reached = [...audience.keys()].filter((e) => ever.has(e)).length;
  const starters = i.users.filter((u) => {
    const ago = daysBetween(u.first, today);
    return ago >= 7 && ago <= 56;
  });
  const cameBack = starters.filter((u) => [...(byPerson.get(u.email)?.days.keys() ?? [])].some((d) => daysBetween(u.first, d) >= 7)).length;
  const returning = starters.length >= 3 ? { share: cameBack / starters.length, of: starters.length } : null;

  // ---------------------------------------------------------------- over time
  const firstDay = new Map(i.users.map((u) => [u.email, u.first]));
  const perDay = new Map<string, Set<string>>();
  for (const r of i.activity) if (used(r)) (perDay.get(r.day) ?? perDay.set(r.day, new Set()).get(r.day)!).add(r.email);
  const daily = Array.from({ length: 90 }, (_, k) => {
    const day = addDays(today, k - 89);
    const set = perDay.get(day) ?? new Set<string>();
    return { day, people: set.size, first: [...set].filter((e) => firstDay.get(e) === day).length };
  });
  const weekly = Array.from({ length: 13 }, (_, k) => {
    const end = addDays(today, (k - 12) * 7);
    const set = new Set<string>();
    let first = 0;
    for (let d = 0; d < 7; d++) for (const e of perDay.get(addDays(end, -d)) ?? []) set.add(e);
    for (const e of set) {
      const f = firstDay.get(e);
      if (f && daysBetween(f, end) >= 0 && daysBetween(f, end) < 7) first++;
    }
    return { day: end, people: set.size, first };
  });
  const releases = i.releases.map((r) => ({
    day: dayOf(new Date(r.at), tz),
    at: iso(r.at),
    label: r.kind === "rollback" ? `Rolled back to ${r.deploy}` : r.message?.trim() || `Published ${r.deploy}`,
    rollback: r.kind === "rollback",
    by: r.by,
  }));

  // ---------------------------------------------------------------- teams
  const teamNames = [...new Set(i.audience.flatMap((a) => a.teams))].sort();
  let teams: TeamRow[] = teamNames.map((name) => {
    const members = i.audience.filter((a) => a.teams.includes(name));
    const last = members.map((m) => ever.get(m.email)?.last).filter((d): d is string => !!d).sort().at(-1) ?? null;
    return {
      name,
      members: members.length,
      active: members.filter((m) => activeIn(m.email, 0, 27)).length,
      week: members.filter((m) => week.has(m.email)).length,
      lastWeek: members.filter((m) => lastWeek.has(m.email)).length,
      lastUsed: last,
    };
  });
  let hiddenTeams = 0;
  if (!people) {
    hiddenTeams = teams.filter((t) => t.members < MIN_TEAM).length;
    teams = teams.filter((t) => t.members >= MIN_TEAM);
  }
  teams.sort((a, b) => b.active / b.members - a.active / a.members || b.members - a.members || a.name.localeCompare(b.name));

  // ---------------------------------------------------------------- in words
  const empty = i.users.length === 0;
  const { headline, summary } = words({ i, today, empty, week: week.size, lastWeek: lastWeek.size, regulars, reached, audience: audience.size, teams, lastUsed: [...ever.values()].map((u) => u.last).sort().at(-1) ?? null });

  // ---------------------------------------------------------------- what people put back
  const contributions = contribute(i, today, teams, who);

  // ---------------------------------------------------------------- what happened lately
  let feed: FeedItem[] | null = null;
  if (people) {
    const firstAt = new Map<string, string>();
    for (const r of i.activity) if (used(r) && firstDay.get(r.email) === r.day) firstAt.set(r.email, iso(r.firstAt));
    const recent = (at: string) => i.now.getTime() - Date.parse(at) < 14 * DAY;
    feed = [
      ...[...firstAt].filter(([, at]) => recent(at)).map(([email, at]): FeedItem => ({ kind: "joined", email, at })),
      ...i.adds.map((a): FeedItem => ({ kind: "added", email: a.email, collection: a.collection, count: a.count, at: iso(a.at) })),
      ...releases.filter((r) => recent(r.at)).map((r): FeedItem => ({ kind: "release", email: r.by, label: r.label, rollback: r.rollback, at: r.at })),
      ...i.issues.map((x): FeedItem => ({ kind: "issue", email: x.author, issue: x.kind, number: x.number, title: x.title, at: iso(x.at) })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 20);
  }

  const names: Record<string, string> = {};
  for (const e of new Set([...everyone, ...wanted.keys(), ...(feed ?? []).map((f) => f.email)])) names[e] = who(e).name;

  return {
    mode: i.mode,
    at: i.now.toISOString(),
    empty,
    headline,
    summary,
    audience: audience.size,
    stats: { week: week.size, lastWeek: lastWeek.size, weekMinutes, regulars, reached, returning },
    daily,
    weekly,
    // Who published is the owners' business (their Deployments page): the chart only marks when.
    releases: releases.map(({ by: _by, ...r }) => r),
    live: { count: here.size, people: people ? [...here].map((email) => ({ email, name: who(email).name })) : [] },
    teams,
    hiddenTeams,
    people: people ? rows : null,
    wantsIn: people ? [...wanted].map(([email, at]) => ({ email, name: who(email).name, at })).sort((a, b) => b.at.localeCompare(a.at)) : null,
    feed,
    contributions,
    names: people ? names : {},
  };
}

const noFeedback = (): FeedbackCounts => ({ requests: 0, bugs: 0, comments: 0, votes: 0 });
const feedbackTotal = (f: FeedbackCounts) => f.requests + f.bugs + f.comments + f.votes;
const FEEDBACK_KEY = { request: "requests", bug: "bugs", comment: "comments", vote: "votes" } as const;

function contribute(
  i: UsageInput, today: string, teams: TeamRow[], who: (email: string) => { name: string; teams: string[] },
): Contributions {
  const people = i.mode === "people";
  const owner = i.tool.owner.toLowerCase();
  const per = new Map<string, { changes: number; feedback: FeedbackCounts }>();
  const mine = (email: string) => per.get(email) ?? per.set(email, { changes: 0, feedback: noFeedback() }).get(email)!;
  const active = new Set<string>();
  let changesBefore = 0;
  let feedbackBefore = 0;
  for (const r of i.activity) {
    const ago = daysBetween(r.day, today);
    if (ago < 30) {
      if (r.opens + r.actions + r.minutes > 0) active.add(r.email);
      if (r.actions > 0) mine(r.email).changes += r.actions;
    } else if (ago < 60) changesBefore += r.actions;
  }
  for (const f of i.feedback) {
    // An owner answering their own tool's requests is building it, not feedback on it.
    if (f.email.toLowerCase() === owner) continue;
    const ago = daysBetween(dayOf(new Date(f.at), i.timeZone), today);
    if (ago < 30) {
      active.add(f.email);
      mine(f.email).feedback[FEEDBACK_KEY[f.kind]]++;
    } else if (ago < 60) feedbackBefore++;
  }
  const feedback = noFeedback();
  let changes = 0;
  for (const c of per.values()) {
    changes += c.changes;
    for (const k of Object.keys(feedback) as (keyof FeedbackCounts)[]) feedback[k] += c.feedback[k];
  }
  const contributors = [...per.keys()].filter((e) => active.has(e));

  const rank = (a: ContributorRow, b: ContributorRow) => b.changes - a.changes || feedbackTotal(b.feedback) - feedbackTotal(a.feedback) || a.name.localeCompare(b.name);
  let top: ContributorRow[];
  if (people) {
    top = [...per].map(([email, c]) => ({ key: email, name: who(email).name || email, ...c })).sort(rank);
  } else {
    // Only teams already big enough to show; the counts are the team's together.
    top = teams.map((t) => {
      const row: ContributorRow = { key: t.name, name: t.name, changes: 0, feedback: noFeedback(), members: t.members, contributors: 0 };
      for (const a of i.audience) {
        if (!a.teams.includes(t.name)) continue;
        const c = per.get(a.email);
        if (!c) continue;
        row.contributors!++;
        row.changes += c.changes;
        for (const k of Object.keys(row.feedback) as (keyof FeedbackCounts)[]) row.feedback[k] += c.feedback[k];
      }
      return row;
    }).filter((t) => t.contributors! > 0).sort(rank);
  }

  let summary: string;
  if (active.size === 0) summary = "Nobody used it in the last 30 days.";
  else if (contributors.length === 0) summary = "Nobody changed anything through it in the last 30 days: people use it to look things up.";
  else {
    const share = contributors.length / active.size;
    summary = `${contributors.length} of the ${plural(active.size, "person", "people")} who used it this month put something back`;
    summary += share >= 0.5 ? ": it's a tool people work in, not just read." : ".";
  }
  return { changes, changesBefore, active: active.size, contributors: contributors.length, feedback, feedbackBefore, top, summary };
}

/** The sentence at the top, and one or two after it: the answer, then the evidence that matters most. */
function words(o: {
  i: UsageInput; today: string; empty: boolean; week: number; lastWeek: number; regulars: number; reached: number;
  audience: number; teams: TeamRow[]; lastUsed: string | null;
}): { headline: string; summary: string } {
  const { i, week, lastWeek } = o;
  if (o.empty) {
    return {
      headline: `Nobody has used ${i.tool.name} yet`,
      summary:
        i.tool.visibility === "private"
          ? "It's private for now. Once it's shared, you'll see who picks it up here."
          : `It's shared with ${plural(o.audience, "person", "people")}. You'll see who picks it up here, as it happens.`,
    };
  }
  let headline: string;
  if (week === 0) headline = "Nobody used it this week";
  else {
    const trend = lastWeek === 0 ? "" : week > lastWeek ? `, up from ${lastWeek}` : week < lastWeek ? `, down from ${lastWeek}` : ", the same as last week";
    headline = `${plural(week, "person", "people")} used it this week${trend}`;
  }

  const more: string[] = [];
  if (week === 0 && o.lastUsed) more.push(`It was last used on ${shortDate(o.lastUsed)}.`);
  if (o.regulars > 0) more.push(`${o.regulars} ${o.regulars === 1 ? "uses" : "use"} it most weeks.`);
  // A team that used it and has stopped is the thing most worth knowing (a team, not one person in it).
  const quiet = o.teams.find((t) => t.members >= MIN_TEAM && t.lastUsed && daysBetween(t.lastUsed, o.today) >= 14 && daysBetween(t.lastUsed, o.today) <= 90);
  if (quiet && week > 0) more.push(`${quiet.name} hasn't used it since ${shortDate(quiet.lastUsed!)}.`);
  else if (o.audience > 1 && o.reached < o.audience) more.push(`${o.reached} of the ${o.audience} people who can open it have tried it.`);
  return { headline, summary: more.slice(0, 2).join(" ") };
}

/** A policy group as people say it: "sales-team@acme.com" is "Sales team". */
export function teamLabel(group: string): string {
  const local = group.includes("@") ? group.slice(0, group.indexOf("@")) : group;
  const words = local.replace(/[._-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : group;
}
