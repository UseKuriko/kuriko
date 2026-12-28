import { test } from "node:test";
import assert from "node:assert/strict";
import { MASK, afterWrite, applyMasking, changeRule, changeViolation, rowFilter, writeViolation } from "./policy.ts";
import { writtenRows } from "./api-source.ts";
import { checkRule, describeRule, resolveRule, rowMatches } from "./rows.ts";
import { describeChange, diffPolicy, parsePolicy } from "./policy-file.ts";
import type { Grant, Principal } from "./types.ts";

const as = (email: string, ...grants: Grant[][]): Principal => ({
  email,
  name: email,
  role: "Viewer",
  groups: grants.map((g, i) => ({ id: `g${i}`, name: `g${i}`, idpGroups: [], grants: g })),
  idpGroups: [],
});

const deals = [
  { id: 1, rep_email: "ana@acme.com", stage: "won", amount: 500 },
  { id: 2, rep_email: "ben@acme.com", stage: "won", amount: 300 },
  { id: 3, rep_email: "Ana@Acme.com", stage: "open", amount: 100 },
];
const own: Grant = { connector: "wh", resources: ["deals"], access: "read", rows: { rep_email: "$me" } };
const closedMasked: Grant = { connector: "wh", resources: ["deals"], access: "read", rows: { stage: ["won", "lost"] }, mask: ["rep_email"] };

test("$me is the viewer's email, matched whatever its case; other values match exactly, as text", () => {
  const me = resolveRule({ rep_email: "$me", amount: 500 }, "ANA@acme.com");
  assert.ok(rowMatches(deals[0]!, me));
  assert.ok(!rowMatches(deals[1]!, me));
  assert.ok(!rowMatches(deals[2]!, me), "amount 100 isn't 500");
  assert.ok(rowMatches({ tags: ["vip", "eu"] }, resolveRule({ tags: "eu" }, "x@y")), "a list field matches if any item does");
  assert.ok(!rowMatches({ stage: "Won" }, resolveRule({ stage: "won" }, "x@y")), "only $me ignores case");
  assert.ok(!rowMatches({}, resolveRule({ stage: "won" }, "x@y")), "a missing field never matches");
});

test("a rep sees only their own deals; with no row rule, every row", () => {
  const r = applyMasking(as("ana@acme.com", [own]), "wh", "deals", deals);
  assert.ok(r.ok);
  assert.deepEqual(r.rows.map((x) => x.id), [1, 3]);
  assert.equal(r.limited, true);
  const all = applyMasking(as("cfo@acme.com", [{ connector: "wh", resources: ["deals"], access: "read" }]), "wh", "deals", deals);
  assert.ok(all.ok && all.rows.length === 3 && !all.limited);
});

test("in two groups, each row is masked only by the groups that let it through", () => {
  // Ana is a rep (her own deals, names shown) and in finance (closed deals, names hidden).
  const r = applyMasking(as("ana@acme.com", [own], [closedMasked]), "wh", "deals", deals);
  assert.ok(r.ok);
  const byId = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  assert.equal(byId[1]!.rep_email, "ana@acme.com", "her own deal: the rep grant lets it through unmasked");
  assert.equal(byId[2]!.rep_email, MASK, "Ben's deal comes only through finance, so his name stays hidden");
  assert.equal(byId[3]!.rep_email, "Ana@Acme.com");
  assert.deepEqual(r.masked, ["rep_email"]);
});

test("the row filter a connector queries by: none when any grant is unrestricted, else any rule", () => {
  assert.equal(rowFilter(as("a@x", [{ connector: "wh", resources: ["deals"], access: "read" }], [own]), "wh", "deals"), null);
  assert.deepEqual(rowFilter(as("a@x", [own]), "wh", "deals"), [{ rep_email: { any: ["a@x"], fold: true } }]);
  assert.equal(rowFilter(as("a@x", [own]), "wh", "accounts"), undefined, "denied");
});

test("writes must fit a write grant's row rule: a rep adds deals only as themselves", () => {
  const p = as("ana@acme.com", [{ connector: "crm", resources: ["deals"], access: "write", rows: { rep_email: "$me" } }]);
  assert.equal(writeViolation(p, "crm", "deals", [{ rep_email: "ana@acme.com", amount: 1 }]), null);
  assert.match(writeViolation(p, "crm", "deals", [{ rep_email: "ben@acme.com" }])!, /only add rows to crm\/deals where rep_email is you/);
  assert.match(writeViolation(p, "crm", "deals", [{ amount: 1 }])!, /rep_email is you/);
  const free = as("ops@acme.com", [{ connector: "crm", resources: ["deals"], access: "write" }]);
  assert.equal(writeViolation(free, "crm", "deals", [{ rep_email: "anyone@acme.com" }]), null);
});

test("rules read as words in plans", () => {
  assert.equal(describeRule({ rep_email: "$me", stage: ["lost", "won"] }), "rep_email is you, stage is lost or won");
});

test("policy.yaml rows: checked, normalized, and shown in plans", () => {
  const ref = (n: string) => `projects/p/secrets/${n}`;
  const base = { connectors: { wh: { name: "Warehouse", kind: "postgres", secret: "wh-ro" } } };
  const s = parsePolicy({ ...base, access: [{ group: "sales@acme.com", connector: "wh", resources: ["deals"], access: "read", rows: { stage: ["won", "lost"], rep_email: "$me" } }] }, ref);
  assert.deepEqual(s.grants[0]!.rows, { rep_email: "$me", stage: ["lost", "won"] });
  assert.deepEqual(diffPolicy({ ...s, grants: [] }, s).map(describeChange), ["sales@acme.com: read on wh: deals (rows where rep_email is you, stage is lost or won)"]);
  // A database's rule names columns.
  assert.throws(() => parsePolicy({ ...base, access: [{ group: "everyone", connector: "wh", resources: ["deals"], access: "read", rows: { "rep email; drop": "$me" } }] }, ref), /isn't a field name/);
  assert.throws(() => parsePolicy({ ...base, access: [{ group: "everyone", connector: "wh", resources: ["deals"], access: "read", rows: {} }] }, ref), /rows is empty/);
  assert.throws(() => parsePolicy({ ...base, access: [{ group: "everyone", connector: "wh", resources: ["deals"], access: "read", rows: { stage: { not: "lost" } } }] }, ref), /give a value/);
  assert.equal(checkRule({ owner: ["$me", "lead@acme.com"] }, "x").problems.length, 0);
});

test("a group can hold one grant per table at a level: different row rules for different tables", () => {
  const ref = (n: string) => `projects/p/secrets/${n}`;
  const base = { connectors: { wh: { name: "Warehouse", kind: "postgres", secret: "wh-ro" } } };
  const g = (resources: string[], rows?: unknown) => ({ group: "sales@acme.com", connector: "wh", resources, access: "read", ...(rows ? { rows } : {}) });
  const s = parsePolicy({ ...base, access: [g(["deals"], { rep_email: "$me" }), g(["accounts"])] }, ref);
  assert.equal(s.grants.length, 2);
  assert.throws(() => parsePolicy({ ...base, access: [g(["deals"], { rep_email: "$me" }), g(["deals", "accounts"])] }, ref), /deals. A table can be in one read grant per group/);
  assert.throws(() => parsePolicy({ ...base, access: [g(["deals"]), g(["accounts"])] }, ref), /put the resources in one grant/);
});

test("duplicate row rules are caught whatever order their keys are written in", () => {
  const ref = (n: string) => `projects/p/secrets/${n}`;
  const base = { connectors: { wh: { name: "Warehouse", kind: "postgres", secret: "wh-ro" } } };
  const g = (resources: string[], rows: Record<string, unknown>) => ({ group: "sales@acme.com", connector: "wh", resources, access: "read", rows });
  assert.throws(
    () => parsePolicy({ ...base, access: [g(["deals"], { region: "eu", team: "core" }), g(["leads"], { team: "core", region: "eu" })] }, ref),
    /already has read on wh with the same rows; put the resources in one grant\./,
  );
  assert.equal(
    parsePolicy({ ...base, access: [g(["deals"], { region: "eu", team: "core" }), g(["leads"], { region: "us", team: "core" })] }, ref).grants.length,
    2,
  );
});

test("a rule's field can be a dotted path into nested values; a field really named with a dot wins", () => {
  const cond = { "user.login": { any: ["ana"], fold: true } };
  assert.ok(rowMatches({ user: { login: "Ana" } }, cond));
  assert.ok(!rowMatches({ user: { login: "bo" } }, cond));
  assert.ok(!rowMatches({ user: null }, cond));
  assert.ok(rowMatches({ "user.login": "ana", user: { login: "bo" } }, cond));
});

test("with several write grants, a row can be added if any one of them allows it", () => {
  const rep: Grant = { connector: "crm", resources: ["deals"], access: "write", rows: { rep_email: "$me" } };
  const emea: Grant = { connector: "crm", resources: ["deals"], access: "write", rows: { region: "emea" } };
  const p = as("ana@acme.com", [rep], [emea]);
  assert.equal(writeViolation(p, "crm", "deals", [{ rep_email: "ana@acme.com", region: "apac" }]), null, "her own deal, anywhere");
  assert.equal(writeViolation(p, "crm", "deals", [{ rep_email: "ben@acme.com", region: "emea" }]), null, "anyone's deal in emea");
  assert.equal(
    writeViolation(p, "crm", "deals", [{ rep_email: "ben@acme.com", region: "apac" }]),
    "You can only add rows to crm/deals where rep_email is you, or where region is emea.",
  );
  // A write grant with no row rule allows any row, whatever the other grants say.
  const free = as("ana@acme.com", [rep], [{ connector: "crm", resources: ["deals"], access: "write" }]);
  assert.equal(writeViolation(free, "crm", "deals", [{ rep_email: "ben@acme.com" }]), null);
});

test("rows are limited only when every grant that lets someone read has a row rule", () => {
  const both = applyMasking(as("ana@acme.com", [own], [{ connector: "wh", resources: ["deals"], access: "read" }]), "wh", "deals", deals);
  assert.ok(both.ok);
  assert.deepEqual(both.rows.map((x) => x.id), [1, 2, 3]);
  assert.equal(both.limited, false, "the grant without a rule covers every row");
  const ruled = applyMasking(as("ana@acme.com", [own], [closedMasked]), "wh", "deals", deals);
  assert.ok(ruled.ok);
  assert.equal(ruled.limited, true);
});

test("$me in a list still ignores case, and the list's other values match too", () => {
  const c = resolveRule({ rep_email: ["$me", "lead@acme.com"] }, "ana@acme.com");
  assert.equal(rowMatches({ rep_email: "Ana@Acme.com" }, c), true);
  assert.equal(rowMatches({ rep_email: "lead@acme.com" }, c), true);
  assert.equal(rowMatches({ rep_email: "ben@acme.com" }, c), false);
});

test("an empty field never matches, not even a rule that spells out null", () => {
  assert.equal(rowMatches({ owner: null }, resolveRule({ owner: "null" }, "x@y")), false);
  assert.equal(rowMatches({ owner: undefined }, resolveRule({ owner: "undefined" }, "x@y")), false);
  assert.equal(rowMatches({ tags: [null, "eu"] }, resolveRule({ tags: "null" }, "x@y")), false);
});

test("row rules take numbers and true/false as well as text: trimmed, deduplicated and in order", () => {
  assert.deepEqual(checkRule({ region_id: 7, active: true, stage: [" won ", "lost", "won"], ids: [3, 1], owner: " $me " }, "x"), {
    rule: { region_id: 7, active: true, stage: ["lost", "won"], ids: [1, 3], owner: "$me" },
    problems: [],
  });
  // They match the row's value as text, so a source that gives 7 or "7" is treated the same.
  assert.equal(rowMatches({ region_id: 7 }, resolveRule({ region_id: 7 }, "x@y")), true);
  assert.equal(rowMatches({ region_id: "7" }, resolveRule({ region_id: 7 }, "x@y")), true);
  assert.equal(rowMatches({ active: true }, resolveRule({ active: true }, "x@y")), true);
  assert.equal(rowMatches({ active: false }, resolveRule({ active: true }, "x@y")), false);
});

test("a broken row rule is refused with a reason, never half-read", () => {
  for (const raw of [null, ["rep_email"], "rep_email", 7])
    assert.deepEqual(checkRule(raw, "access[0].rows"), { rule: null, problems: ["access[0].rows: rows should map a field to a value, e.g. rows: { rep_email: $me }."] }, String(raw));
  const why = (raw: unknown) => {
    const r = checkRule(raw, "x");
    assert.equal(r.rule, null, JSON.stringify(raw));
    return r.problems.join("\n");
  };
  assert.match(why({ "": "a" }), /"" isn't a field name/);
  assert.match(why({ ["f".repeat(101)]: "a" }), /isn't a field name/);
  assert.equal(checkRule({ ["f".repeat(100)]: "a" }, "x").problems.length, 0, "100 characters is still a field name");
  assert.match(why({ stage: [] }), /x\.stage: give one value, or a list of values/);
  assert.match(why({ stage: ["won", { not: "lost" }] }), /x\.stage: give one value, or a list of values/);
  assert.match(why({ stage: null }), /x\.stage: give a value/);
  // Every problem is reported, not just the first.
  assert.equal(checkRule({ "": "a", stage: null }, "x").problems.length, 2);
});

test("changing or removing a row: free without a row rule, else the row must fit one rule before and after", () => {
  const rep = as("ana@acme.com", [{ connector: "crm", resources: ["deals"], access: "write", rows: { rep_email: "$me" } }]);
  const rule = changeRule(rep, "crm", "deals");
  assert.ok("rules" in rule);
  const rules = (rule as { rules: Parameters<typeof changeViolation>[0] }).rules;
  const mine = { id: 1, rep_email: "Ana@acme.com", stage: "open" };
  const bens = { id: 2, rep_email: "ben@acme.com", stage: "open" };
  // Her own deal: she can change it, and remove it.
  assert.equal(changeViolation(rules, "crm", "deals", mine, [{ ...mine, stage: "won" }]), null);
  assert.equal(changeViolation(rules, "crm", "deals", mine, null), null);
  // Someone else's, by naming its id: refused, whatever the change.
  assert.match(changeViolation(rules, "crm", "deals", bens, [{ ...bens, rep_email: "ana@acme.com" }])!, /only change rows in crm\/deals where rep_email is you/);
  assert.match(changeViolation(rules, "crm", "deals", bens, null)!, /only remove rows in crm\/deals where rep_email is you/);
  // Handing her own deal to someone else takes it outside what she can change.
  assert.match(changeViolation(rules, "crm", "deals", mine, [{ ...mine, rep_email: "ben@acme.com" }])!, /take the row outside what you can change/);

  // Any write grant without a row rule: any row, nothing to read first.
  assert.deepEqual(changeRule(as("ops@acme.com", [{ connector: "crm", resources: ["deals"], access: "write" }], [{ connector: "crm", resources: ["deals"], access: "write", rows: { rep_email: "$me" } }]), "crm", "deals"), { free: true });
  // No write grant: refused, not checked.
  assert.ok("refused" in changeRule(as("viewer@acme.com", [{ connector: "crm", resources: ["deals"], access: "read" }]), "crm", "deals"));

  // Two rules: the same one must allow the row before and after (not one each).
  const two = changeRule(as("ana@acme.com", [{ connector: "crm", resources: ["deals"], access: "write", rows: { rep_email: "$me" } }], [{ connector: "crm", resources: ["deals"], access: "write", rows: { stage: "open" } }]), "crm", "deals") as { rules: Parameters<typeof changeViolation>[0] };
  assert.equal(changeViolation(two.rules, "crm", "deals", bens, [{ ...bens, stage: "open", amount: 5 }]), null, "open stays open: the stage rule allows both");
  assert.ok(changeViolation(two.rules, "crm", "deals", bens, [{ ...bens, stage: "won", rep_email: "ana@acme.com" }]), "open → won only fits the stage rule before and the rep rule after");
});

test("a change is checked against what's sent, by every name it goes by", () => {
  const me = resolveRule({ owner: "$me" }, "ana@acme.com");
  const rules = [{ rule: me, says: "owner is you" }];
  const fields = { id: "id", owner: "properties.hubspot_owner_email", stage: "properties.stage" };
  const mine = { id: "1", owner: "ana@acme.com", stage: "open" };
  const whole = { update: { path: "/x/{id}", body: { properties: "$row" } }, add: { path: "/x", body: { properties: "$row" } }, fields };
  // The source's own name for owner: the rule can't see it, so it isn't sent.
  const sly = writtenRows(whole, mine, { hubspot_owner_email: "ben@acme.com" });
  assert.match("refused" in sly ? sly.refused : "", /"hubspot_owner_email"/);
  assert.match((writtenRows(whole, null, { owner: "ana@acme.com", hubspot_owner_email: "ben@acme.com" }) as { refused: string }).refused, /hubspot_owner_email/);
  const ok = writtenRows(whole, mine, { stage: "won" });
  assert.ok("rows" in ok && changeViolation(rules, "crm", "deals", mine, ok.rows) === null);
  // Each value placed by name: what the template sends for owner counts, whichever of the tool's values it is.
  const placed = { update: { path: "/x/{id}", body: { properties: { hubspot_owner_email: "$row.rep", stage: "$row.stage" } } }, fields };
  const rows = (v: Record<string, unknown>) => (writtenRows(placed, mine, v) as { rows: Record<string, unknown>[] }).rows;
  assert.equal(changeViolation(rules, "crm", "deals", mine, rows({ stage: "won" })), null);
  assert.ok(changeViolation(rules, "crm", "deals", mine, rows({ rep: "ben@acme.com" })));
  // Without fields, a nested value the body writes is the row's.
  const nested = [{ rule: resolveRule({ "properties.owner": "$me" }, "ana@acme.com"), says: "" }];
  const raw = { id: "1", properties: { owner: "ana@acme.com", stage: "open" } };
  const bare = { update: { path: "/x/{id}", body: { properties: "$row" } } };
  const rawRows = (v: Record<string, unknown>) => (writtenRows(bare, raw, v) as { rows: Record<string, unknown>[] }).rows;
  assert.equal(changeViolation(nested, "crm", "deals", raw, rawRows({ stage: "won" })), null);
  assert.ok(changeViolation(nested, "crm", "deals", raw, rawRows({ owner: "ben@acme.com" })));
});

test("a key with a dot in it can't stand in for the nested value a rule is about", () => {
  const rules = [{ rule: resolveRule({ "user.login": "$me" }, "ana@acme.com"), says: "" }];
  const before = { id: 1, user: { login: "ana@acme.com" } };
  const r = writtenRows({ update: { path: "/x/{id}" } }, before, { "user.login": "ana@acme.com", user: { login: "ben@acme.com" } }) as { rows: Record<string, unknown>[] };
  assert.ok(changeViolation(rules, "crm", "deals", before, r.rows));
  const real = { id: 1, "user.login": "ana@acme.com" };
  const r2 = writtenRows({ update: { path: "/x/{id}" } }, real, { name: "x" }) as { rows: Record<string, unknown>[] };
  assert.equal(changeViolation(rules, "crm", "deals", real, r2.rows), null);
});

test("the answer to a change is shown as a read would show it, else only what was sent", () => {
  const row = { id: "d1", name: "Northwind", salary: 90, owner: "ana@acme.com" };
  // A write grant also reads, so its own mask and row rule decide what comes back.
  const see = (g: Partial<Grant>, r: Record<string, unknown> | null = row, id?: string) =>
    afterWrite(as("ana@acme.com", [{ connector: "crm", resources: ["deals"], access: "write", ...g }]), "crm", "deals", { name: "Northwind" }, r, id);
  assert.deepEqual(see({}), { row, masked: [] });
  assert.deepEqual(see({ mask: ["salary"] }), { row: { ...row, salary: MASK }, masked: ["salary"] });
  assert.deepEqual(see({ rows: { owner: "ana@acme.com" }, mask: ["salary"] }).row, { ...row, salary: MASK });
  // Outside their rows, or no grant at all: nothing more than they sent.
  assert.deepEqual(see({ rows: { owner: "ben@acme.com" } }), { row: { name: "Northwind", id: "d1" }, masked: [] });
  assert.deepEqual(afterWrite(as("x@acme.com"), "crm", "deals", { name: "Northwind" }, row).row, { name: "Northwind", id: "d1" });
  // A mask naming a field this answer lacks can't be shown to work, so the answer isn't shown.
  assert.deepEqual(see({ mask: ["salary"] }, { id: "d1", pay: { salary: 90 } }).row, { name: "Northwind", id: "d1" });
  assert.deepEqual(see({ mask: ["ID", "gone"] }).row, { name: "Northwind" }, "a hidden id isn't shown");
  // The source sent nothing back: what they sent, under the id they named.
  assert.deepEqual(see({}, null, "d7").row, { name: "Northwind", id: "d7" });
  assert.deepEqual(see({ mask: ["id"] }, null, "d7").row, { name: "Northwind", id: "d7" }, "an id they named themselves");
});
