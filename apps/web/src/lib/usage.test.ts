import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, buildUsage, dayOf, MIN_TEAM, type UsageInput } from "./usage.ts";

const NOW = new Date("2026-11-20T12:00:00Z");
const TODAY = "2026-11-20";
const ago = (n: number) => addDays(TODAY, -n);

/** A day's row: used for `minutes`, opened once. */
const row = (email: string, daysAgo: number, extra: Partial<UsageInput["activity"][number]> = {}) => ({
  email, day: ago(daysAgo), opens: 1, actions: 0, minutes: 10, denied: 0,
  firstAt: `${ago(daysAgo)}T09:00:00Z`, lastAt: `${ago(daysAgo)}T09:10:00Z`, ...extra,
});

/** Users worked out from rows, as toolUsers would. */
function usersOf(activity: UsageInput["activity"], earlier: Record<string, string> = {}) {
  const by = new Map<string, string[]>();
  for (const r of activity) if (r.opens + r.actions + r.minutes > 0) by.set(r.email, [...(by.get(r.email) ?? []), r.day]);
  return [...by].map(([email, days]) => {
    const s = [...new Set(days)].sort();
    return { email, first: earlier[email] ?? s[0]!, last: s.at(-1)!, days: s.length + (earlier[email] ? 1 : 0) };
  });
}

const person = (email: string, teams: string[] = []) => ({ email, name: email.split("@")[0]!.replace(/^./, (c) => c.toUpperCase()), teams });

function input(over: Partial<UsageInput> & { activity?: UsageInput["activity"] } = {}): UsageInput {
  const activity = over.activity ?? [];
  return {
    now: NOW,
    mode: "people",
    tool: { name: "CRM", visibility: "org", owner: "owner@x.co" },
    audience: [],
    others: {},
    users: usersOf(activity),
    here: [],
    releases: [],
    adds: [],
    issues: [],
    feedback: [],
    ...over,
    activity,
  };
}

test("nothing used yet: the page says so, plainly, instead of empty charts", () => {
  const v = buildUsage(input({ audience: [person("ana@x.co"), person("ben@x.co")] }));
  assert.equal(v.empty, true);
  assert.equal(v.headline, "Nobody has used CRM yet");
  assert.match(v.summary, /shared with 2 people/);
  assert.equal(buildUsage(input({ tool: { name: "CRM", visibility: "private", owner: "owner@x.co" } })).summary.includes("private"), true);
});

test("the headline is this week against last week, with the regulars after it", () => {
  const activity = [
    // Ana: every week for a month: a regular.
    ...[0, 8, 15, 22].map((d) => row("ana@x.co", d)),
    // Ben: this week and last.
    row("ben@x.co", 2), row("ben@x.co", 9),
    // Cy: last week only.
    row("cy@x.co", 10),
  ];
  const v = buildUsage(input({ audience: ["ana", "ben", "cy", "dee"].map((n) => person(`${n}@x.co`)), activity, users: usersOf(activity, { "ben@x.co": ago(40), "cy@x.co": ago(40) }) }));
  assert.equal(v.headline, "2 people used it this week, down from 3");
  assert.equal(v.stats.week, 2);
  assert.equal(v.stats.lastWeek, 3);
  assert.equal(v.stats.regulars, 1);
  assert.match(v.summary, /^1 uses it most weeks\. 3 of the 4 people who can open it have tried it\.$/);
  assert.equal(v.stats.reached, 3);
  assert.equal(v.stats.weekMinutes, 20);
});

test("statuses: regular, new, occasional, fading, tried once, never opened", () => {
  const activity = [
    ...[1, 8, 16].map((d) => row("reg@x.co", d)),
    row("new@x.co", 3),
    row("occ@x.co", 5), row("occ@x.co", 30),
    row("fad@x.co", 20), row("fad@x.co", 40),
    row("try@x.co", 50),
  ];
  const v = buildUsage(input({
    audience: ["reg", "new", "occ", "fad", "try", "nev"].map((n) => person(`${n}@x.co`)),
    activity,
  }));
  const status = Object.fromEntries(v.people!.map((p) => [p.email.split("@")[0], p.status]));
  assert.deepEqual(status, { reg: "regular", new: "new", occ: "occasional", fad: "fading", try: "tried", nev: "never" });
  // Most recent first, and nobody who never opened it ahead of anyone who did.
  assert.equal(v.people!.at(-1)!.email, "nev@x.co");
  assert.equal(v.people![0]!.email, "reg@x.co");
});

test("whoever is here now comes first, and the strip shows the last 28 days by minutes", () => {
  const activity = [row("ana@x.co", 0, { minutes: 45 }), row("ana@x.co", 27, { minutes: 2 }), row("ben@x.co", 1, { minutes: 12 }), row("ben@x.co", 3)];
  const v = buildUsage(input({ audience: [person("ana@x.co"), person("ben@x.co")], activity, here: ["ben@x.co"] }));
  assert.equal(v.people![0]!.email, "ben@x.co");
  assert.equal(v.people![0]!.here, true);
  assert.deepEqual(v.live, { count: 1, people: [{ email: "ben@x.co", name: "Ben" }] });
  const ana = v.people!.find((p) => p.email === "ana@x.co")!;
  assert.equal(ana.strip.length, 28);
  assert.equal(ana.strip[27], 3); // today, 45 minutes
  assert.equal(ana.strip[0], 1); // 27 days ago, 2 minutes
  assert.equal(ana.strip.slice(1, 27).every((x) => x === 0), true);
});

test("over time: 90 days and 13 weeks, with first-timers counted on the day they started", () => {
  const activity = [row("ana@x.co", 0), row("ana@x.co", 1), row("ben@x.co", 0)];
  const v = buildUsage(input({ activity, users: usersOf(activity, { "ana@x.co": ago(60) }) }));
  assert.equal(v.daily.length, 90);
  assert.deepEqual(v.daily.at(-1), { day: TODAY, people: 2, first: 1 });
  assert.deepEqual(v.daily.at(-2), { day: ago(1), people: 1, first: 0 });
  assert.equal(v.weekly.length, 13);
  assert.deepEqual(v.weekly.at(-1), { day: TODAY, people: 2, first: 1 });
});

test("coming back: the share of people who started 1–8 weeks ago and used it after their first week", () => {
  const activity = [
    row("a@x.co", 30), row("a@x.co", 10), // came back
    row("b@x.co", 20), row("b@x.co", 2), // came back
    row("c@x.co", 15), row("c@x.co", 13), // only within their first week
    row("d@x.co", 3), // too new to tell
  ];
  const v = buildUsage(input({ activity }));
  assert.deepEqual(v.stats.returning, { share: 2 / 3, of: 3 });
  // Fewer than three to go on: too early to say.
  assert.equal(buildUsage(input({ activity: activity.slice(0, 4) })).stats.returning, null);
});

test("teams: who in each team used it lately, and a team that stopped is called out", () => {
  const audience = [
    person("a@x.co", ["Sales"]), person("b@x.co", ["Sales"]), person("c@x.co", ["Sales"]),
    person("d@x.co", ["Finance"]), person("e@x.co", ["Finance"]), person("g@x.co", ["Finance"]), person("f@x.co", ["Sales"]),
  ];
  const activity = [row("a@x.co", 1), row("b@x.co", 2), row("f@x.co", 3), row("d@x.co", 30), row("e@x.co", 25)];
  const v = buildUsage(input({ audience, activity }));
  assert.deepEqual(v.teams.map((t) => [t.name, t.active, t.members]), [["Sales", 3, 4], ["Finance", 1, 3]]);
  assert.match(v.summary, /Finance hasn't used it since 26 Oct\./);
  // One person isn't a team: someone alone in a group going quiet isn't called out.
  const alone = buildUsage(input({ audience: [person("a@x.co", ["Sales"]), person("d@x.co", ["Legal"])], activity: [row("a@x.co", 1), row("d@x.co", 30)] }));
  assert.doesNotMatch(alone.summary, /Legal/);
});

test("teams only: no people, no names, no feed, and a team small enough to point at someone is left out", () => {
  const audience = [person("a@x.co", ["Sales"]), person("b@x.co", ["Sales"]), person("c@x.co", ["Sales"]), person("d@x.co", ["Legal"])];
  const activity = [row("a@x.co", 1), row("d@x.co", 1), row("z@x.co", 2, { opens: 0, minutes: 0, denied: 1 })];
  const v = buildUsage(input({
    mode: "teams", audience, activity, here: ["a@x.co"],
    adds: [{ email: "a@x.co", collection: "deals", count: 2, at: NOW }],
    releases: [{ deploy: "d-0123456789", message: "Faster", by: "owner@x.co", kind: "publish", at: NOW }],
  }));
  assert.equal(v.people, null);
  assert.equal(v.feed, null);
  assert.equal(v.wantsIn, null);
  assert.deepEqual(v.names, {});
  assert.deepEqual(v.live, { count: 1, people: [] });
  assert.deepEqual(v.teams.map((t) => t.name), ["Sales"]);
  assert.equal(v.hiddenTeams, 1);
  assert.ok(MIN_TEAM >= 3);
  assert.deepEqual(v.releases[0], { day: TODAY, at: NOW.toISOString(), label: "Faster", rollback: false });
  assert.ok(!JSON.stringify(v).includes("@"), "no email address anywhere in what's sent");
});

test("people who tried to open it but it isn't shared with them, most recent first", () => {
  const activity = [
    row("x@x.co", 3, { opens: 0, minutes: 0, denied: 2, lastAt: `${ago(3)}T10:00:00Z` }),
    row("y@x.co", 1, { opens: 0, minutes: 0, denied: 1, lastAt: `${ago(1)}T10:00:00Z` }),
    row("old@x.co", 40, { opens: 0, minutes: 0, denied: 1 }),
    row("ana@x.co", 1, { denied: 1 }), // shared with now: not waiting for anything
  ];
  const v = buildUsage(input({ audience: [person("ana@x.co")], activity, others: { "y@x.co": { name: "Yu", teams: [] } } }));
  assert.deepEqual(v.wantsIn!.map((w) => [w.email, w.name]), [["y@x.co", "Yu"], ["x@x.co", "x@x.co"]]);
  // Being refused isn't using it.
  assert.equal(v.stats.week, 1);
});

test("the feed: first uses, records added, releases and issues, newest first", () => {
  const activity = [row("new@x.co", 2), row("ana@x.co", 0)];
  const v = buildUsage(input({
    activity, users: usersOf(activity, { "ana@x.co": ago(80) }),
    audience: [person("new@x.co"), person("ana@x.co")],
    adds: [{ email: "ana@x.co", collection: "deals", count: 3, at: `${TODAY}T11:00:00Z` }],
    releases: [{ deploy: "d-0123456789", message: null, by: "ana@x.co", kind: "publish", at: `${ago(1)}T08:00:00Z` }],
    issues: [{ number: 4, kind: "feature", title: "Export", author: "new@x.co", at: `${ago(1)}T09:00:00Z` }],
  }));
  assert.deepEqual(v.feed!.map((f) => f.kind), ["added", "issue", "release", "joined"]);
  assert.deepEqual(v.feed![2], { kind: "release", email: "ana@x.co", label: "Published d-0123456789", rollback: false, at: `${ago(1)}T08:00:00.000Z` });
  assert.equal(v.names["new@x.co"], "New");
});

test("teams are named the way people say them", async () => {
  const { teamLabel } = await import("./usage.ts");
  assert.equal(teamLabel("sales-team@acme.com"), "Sales team");
  assert.equal(teamLabel("finance@acme.com"), "Finance");
  assert.equal(teamLabel("eng.platform"), "Eng platform");
});

test("contributions: changes and feedback in the last 30 days, against the 30 before, most first", () => {
  const audience = [person("a@x.co"), person("b@x.co"), person("c@x.co"), person("d@x.co")];
  const activity = [
    row("a@x.co", 1, { actions: 5 }), row("a@x.co", 3, { actions: 3 }), row("b@x.co", 2, { actions: 1 }), row("c@x.co", 2),
    row("a@x.co", 40, { actions: 4 }),
  ];
  const at = (n: number) => `${ago(n)}T10:00:00Z`;
  const v = buildUsage(input({
    audience, activity,
    feedback: [
      { email: "c@x.co", kind: "request", at: at(4) }, { email: "c@x.co", kind: "vote", at: at(4) }, { email: "b@x.co", kind: "bug", at: at(5) },
      { email: "d@x.co", kind: "comment", at: at(6) }, { email: "owner@x.co", kind: "comment", at: at(1) }, { email: "b@x.co", kind: "request", at: at(45) },
    ],
  })).contributions;
  assert.equal(v.changes, 9);
  assert.equal(v.changesBefore, 4);
  assert.deepEqual(v.feedback, { requests: 1, bugs: 1, comments: 1, votes: 1 }, "the owner answering isn't feedback");
  assert.equal(v.feedbackBefore, 1);
  // d only commented: they count as active and as a contributor.
  assert.equal(v.active, 4);
  assert.equal(v.contributors, 4);
  assert.deepEqual(v.top.map((t) => [t.key, t.changes]), [["a@x.co", 8], ["b@x.co", 1], ["c@x.co", 0], ["d@x.co", 0]]);
  assert.match(v.summary, /^4 of the 4 people who used it this month put something back: it's a tool people work in/);
});

test("contributions: a tool nobody changes is read, and says so", () => {
  const v = buildUsage(input({ audience: [person("a@x.co")], activity: [row("a@x.co", 1)] })).contributions;
  assert.equal(v.contributors, 0);
  assert.deepEqual(v.top, []);
  assert.match(v.summary, /look things up/);
});

test("contributions with teams only: by team, only teams big enough to show, no names", () => {
  const sales = ["a", "b", "c"].map((n) => person(`${n}@x.co`, ["Sales"]));
  const v = buildUsage(input({
    mode: "teams", audience: [...sales, person("d@x.co", ["Legal"])],
    activity: [row("a@x.co", 1, { actions: 2 }), row("b@x.co", 1, { actions: 1 }), row("d@x.co", 1, { actions: 7 })],
    feedback: [{ email: "c@x.co", kind: "request", at: `${ago(2)}T10:00:00Z` }],
  })).contributions;
  assert.equal(v.changes, 10, "the totals still count everyone");
  assert.deepEqual(v.top, [{ key: "Sales", name: "Sales", changes: 3, feedback: { requests: 1, bugs: 0, comments: 0, votes: 0 }, members: 3, contributors: 3 }]);
  assert.ok(!JSON.stringify(v).includes("@"));
});

test("uses the install timeZone for dayOf and daily bars when provided", () => {
  const instant = new Date("2026-06-15T01:30:00Z");
  assert.equal(dayOf(instant), "2026-06-15");
  assert.equal(dayOf(instant, "America/New_York"), "2026-06-14");
  const view = buildUsage(input({
    now: instant,
    timeZone: "America/New_York",
    audience: [person("a@x.co")],
  }));
  assert.equal(view.daily.at(-1)?.day, "2026-06-14");
  assert.equal(dayOf(instant, "Invalid/Zone"), "2026-06-15");
});
