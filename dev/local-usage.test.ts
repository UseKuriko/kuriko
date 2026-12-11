// The usage report from `npm run try`, without a database or a network: what it sends, when, and that
// it's saved before it's sent, so a run cut off mid-session is sent by the next one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sql } from "@kuriko/db";
import { checkReport, milestoneChanged, reportBody, settingFrom, startLocalUsage, webChildEnv, type LocalReport, type SessionCounts } from "./local-usage.ts";

const FIELDS = ["format", "installId", "sessionId", "version", "os", "node", "day", "stage", "failedAt", "minutes", "stopped", "signedIn", "mcpConnected", "mcpClients", "deploys", "deploysReady", "minutesToFirstDeploy", "published", "toolsOpened"];

function harness(o: { env?: NodeJS.ProcessEnv; file?: string; status?: number; down?: boolean } = {}) {
  const file = o.file ?? join(mkdtempSync(join(tmpdir(), "kuriko-usage-")), "local-usage.json");
  const sent: Record<string, unknown>[] = [];
  const logs: string[] = [];
  let t = new Date("2026-11-30T10:00:00Z").getTime();
  const fetch = (async (_url: string, init: RequestInit) => {
    if (o.down) throw new Error("offline");
    sent.push(JSON.parse(init.body as string));
    return new Response(null, { status: o.status ?? 204 });
  }) as typeof globalThis.fetch;
  const usage = startLocalUsage({ env: o.env ?? {}, file, version: "0.16.0", now: () => new Date(t), fetch, log: (m) => logs.push(m) });
  return { usage, file, sent, logs, advance: (min: number) => (t += min * 60_000) };
}

/** A stand-in database that answers sessionCounts' one query with `counts`. */
function fakeSql(counts: Partial<Omit<SessionCounts, "mcpConnected" | "mcpClients">> & { firstDeployAt?: Date | null; clientIds?: string[] }) {
  const row = { signedIn: false, clientIds: [] as string[], deploys: 0, deploysReady: 0, firstDeployAt: null, published: 0, toolsOpened: 0, ...counts };
  return (async () => [row]) as unknown as Sql;
}

const saved = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { installId: string; sessions: { report: LocalReport; sent: string | null }[] };

test("off with KURIKO_TELEMETRY=off, DO_NOT_TRACK or CI; debug only when asked", () => {
  assert.equal(settingFrom({}), "on");
  for (const v of ["off", "0", "false", "OFF"]) assert.equal(settingFrom({ KURIKO_TELEMETRY: v }), "off");
  assert.equal(settingFrom({ KURIKO_TELEMETRY: "debug" }), "debug");
  assert.equal(settingFrom({ DO_NOT_TRACK: "1" }), "off");
  assert.equal(settingFrom({ DO_NOT_TRACK: "0" }), "on");
  assert.equal(settingFrom({ CI: "true" }), "off");
  assert.equal(settingFrom({ CI: "false" }), "on");
});

test("when it's off, nothing is sent or saved", async () => {
  const h = harness({ env: { KURIKO_TELEMETRY: "off" } });
  h.usage.running();
  await h.usage.check(fakeSql({ signedIn: true }));
  await h.usage.stopped();
  assert.deepEqual(h.sent, []);
  assert.equal(existsSync(h.file), false);
  assert.deepEqual(h.logs, []);
});

test("sends exactly the documented fields, and no others", async () => {
  const h = harness();
  h.usage.running();
  await h.usage.check(fakeSql({}));
  assert.deepEqual(Object.keys(h.sent[0]!), FIELDS);
  assert.equal(h.sent[0]!.stage, "running");
  assert.equal(h.sent[0]!.version, "0.16.0");
});

test("the report body names every field one by one", () => {
  const extra = { ...JSON.parse('{"format":1}'), secret: "plans" } as unknown as LocalReport;
  assert.equal("secret" in JSON.parse(reportBody(extra)), false);
});

test("says so on first run, with how to turn it off, and briefly after", () => {
  const first = harness();
  assert.match(first.logs.join("\n"), /KURIKO_TELEMETRY=off/);
  assert.match(first.logs.join("\n"), /No names, tool contents or data/);
  const again = harness({ file: first.file });
  assert.equal(again.logs.length, 1);
  assert.match(again.logs[0]!, /KURIKO_TELEMETRY=off/);
});

test("sends when a milestone changes, not on every check", async () => {
  const h = harness();
  h.usage.running();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.sent.length, 1);
  await h.usage.check(fakeSql({}));
  assert.equal(h.sent.length, 1, "nothing new: not sent again");
  h.advance(3);
  await h.usage.check(fakeSql({ signedIn: true }));
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.signedIn, true);
  assert.equal(h.sent[1]!.minutes, 3);
  h.advance(1);
  await h.usage.check(fakeSql({ signedIn: true }));
  assert.equal(h.sent.length, 2, "only the minutes changed");
});

test("sends every 10 minutes while running, so the session's length stays near", async () => {
  const h = harness();
  h.usage.running();
  await h.usage.check(fakeSql({}));
  const before = h.sent.length;
  h.advance(10);
  await h.usage.check(fakeSql({}));
  assert.equal(h.sent.length, before + 1);
  assert.equal(h.sent.at(-1)!.minutes, 10);
});

test("the first deploy's minute is from the session's start", async () => {
  const h = harness();
  h.usage.running();
  h.advance(20);
  await h.usage.check(fakeSql({ deploys: 2, deploysReady: 1, firstDeployAt: new Date("2026-11-30T10:14:30Z") }));
  const last = h.sent.at(-1)!;
  assert.equal(last.minutesToFirstDeploy, 14);
  assert.equal(last.deploys, 2);
});

test("Ctrl-C counts once more and sends the last word", async () => {
  const h = harness();
  h.usage.running();
  h.advance(7);
  await h.usage.stopped(fakeSql({ signedIn: true, toolsOpened: 1 }));
  const last = h.sent.at(-1)!;
  assert.equal(last.stopped, true);
  assert.equal(last.toolsOpened, 1);
  assert.equal(last.minutes, 7);
});

test("a failed step is sent with where it stopped", async () => {
  const h = harness();
  await h.usage.failed("docker");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.stage, "failed");
  assert.equal(h.sent[0]!.failedAt, "docker");
});

test("saved before it's sent: the next run sends what this one couldn't", async () => {
  const cut = harness({ down: true });
  cut.usage.running();
  cut.advance(12);
  await cut.usage.check(fakeSql({ signedIn: true, clientIds: ["https://claude.ai/oauth/claude-code-client-metadata"] }));
  assert.deepEqual(cut.sent, []);
  const s = saved(cut.file);
  assert.equal(s.sessions[0]!.sent, null);
  assert.equal(s.sessions[0]!.report.mcpConnected, true);

  const next = harness({ file: cut.file });
  await next.usage.catchUp();
  assert.equal(next.sent.length, 1);
  assert.equal(next.sent[0]!.sessionId, s.sessions[0]!.report.sessionId);
  assert.equal(next.sent[0]!.mcpConnected, true);
  assert.deepEqual(next.sent[0]!.mcpClients, ["claude-code"]);
  assert.equal(next.sent[0]!.installId, s.installId, "one install ID for the machine");
  assert.notEqual(saved(cut.file).sessions[0]!.sent, null);
});

test("a refused send stays unsent, to try again", async () => {
  const h = harness({ status: 400 });
  await h.usage.failed("ports");
  assert.equal(saved(h.file).sessions[0]!.sent, null);
});

test("turning it off drops what earlier runs didn't send", async () => {
  const cut = harness({ down: true });
  await cut.usage.failed("docker");
  harness({ file: cut.file, env: { DO_NOT_TRACK: "1" } });
  assert.deepEqual(saved(cut.file).sessions, []);
});

test("debug prints the report instead of sending it", async () => {
  const h = harness({ env: { KURIKO_TELEMETRY: "debug" } });
  await h.usage.failed("setup");
  assert.deepEqual(h.sent, []);
  assert.match(h.logs.at(-1)!, /^\[usage\] would send: \{"format":1,/);
  assert.equal(existsSync(h.file), false, "not saved, so a later run can't send it");
});

test("milestoneChanged ignores the minutes alone", () => {
  const h = harness();
  const r = saved(h.file).sessions[0]!.report;
  assert.equal(milestoneChanged(null, r), true);
  assert.equal(milestoneChanged(reportBody(r), { ...r, minutes: 99 }), false);
  assert.equal(milestoneChanged(reportBody(r), { ...r, deploys: 1 }), true);
});

test("keeps at most the newest 20 unsent sessions from earlier runs", async () => {
  const first = harness({ down: true });
  let last = first;
  for (let i = 0; i < 25; i++) await (last = harness({ file: first.file, down: true })).usage.failed("docker");
  const s = saved(first.file);
  assert.equal(s.sessions.length, 21, "20 earlier, and this run's");
  assert.equal(s.sessions.at(-1)!.report.sessionId, JSON.parse(readFileSync(last.file, "utf8")).sessions.at(-1).report.sessionId);
});

test("names MCP clients Kuriko knows, and only those", async () => {
  const h = harness();
  h.usage.running();
  await h.usage.check(fakeSql({ clientIds: ["https://cursor.com/oauth/mcp-client.json", "https://chatgpt.com/oauth/codex/abc123/client.json", "https://tools.acme-internal.com/mcp-client.json", "https://claude.ai/oauth/claude-code-client-metadata", "https://example.org/other.json"] }));
  const last = h.sent.at(-1)!;
  assert.equal(last.mcpConnected, true);
  assert.deepEqual(last.mcpClients, ["claude-code", "codex", "cursor", "other"]);
  assert.doesNotMatch(JSON.stringify(last), /acme/);
});

test("a saved report that doesn't check out is dropped, never sent", async () => {
  const cut = harness({ down: true });
  await cut.usage.failed("docker");
  const s = saved(cut.file);
  const good = s.sessions[0]!.report;
  const other = "00000000-0000-4000-8000-000000000000";
  s.sessions = [
    { report: { ...good, version: "secret: hunter2 hunter2 hunter2 hunter2 hunter2" }, sent: null },
    { report: { ...good, sessionId: other, extra: "x" } as LocalReport, sent: null },
    { report: { ...good, sessionId: other, deploys: -1 }, sent: null },
    { report: { ...good, sessionId: other, installId: "11111111-1111-4111-8111-111111111111" }, sent: null },
    { report: { ...good, sessionId: other, mcpClients: ["https://tools.acme.com/client.json"] }, sent: null },
    { report: good, sent: null },
  ];
  writeFileSync(cut.file, JSON.stringify(s));
  const next = harness({ file: cut.file });
  await next.usage.catchUp();
  assert.deepEqual(next.sent.map((r) => r.sessionId), [good.sessionId]);
  assert.doesNotMatch(readFileSync(cut.file, "utf8"), /hunter2|acme|extra/);
});

test("a state file that isn't one is started over", () => {
  const h = harness();
  writeFileSync(h.file, JSON.stringify({ installId: "not-a-uuid", sessions: [] }));
  const next = harness({ file: h.file });
  assert.match(saved(h.file).installId, /^[0-9a-f-]{36}$/);
  assert.match(next.logs[0]!, /No names, tool contents or data/, "treated as a first run");
});

test("checkReport accepts what this run makes", () => {
  const h = harness();
  assert.ok(checkReport(saved(h.file).sessions[0]!.report));
});

test("webChildEnv disables Next.js telemetry when Kuriko telemetry is off", () => {
  const base = { PATH: "/usr/bin" };
  assert.deepEqual(webChildEnv(base, "off"), { PATH: "/usr/bin", NEXT_TELEMETRY_DISABLED: "1" });
  assert.equal(webChildEnv(base, "on"), base);
  assert.equal(webChildEnv(base, "debug"), base);
});

test("debug mode banner says it prints the report instead of sending it", () => {
  const h = harness({ env: { KURIKO_TELEMETRY: "debug" } });
  assert.match(h.logs[0]!, /prints Kuriko's anonymous usage report instead of sending it/);
});
