import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError } from "./exec.ts";
import { isResourceGroup, job, readSecret, runJob, runLogsQuery, type Az } from "./azure.ts";

const at = { cloud: "azure" as const, subscription: "00000000-0000-0000-0000-000000000001", resourceGroup: "kuriko" };
const APPS = "https://management.azure.com/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/kuriko/providers/Microsoft.App";
const ENV = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/kuriko/providers/Microsoft.App/managedEnvironments/kuriko";
const container = { name: "migrate", image: "acme.azurecr.io/web-migrate:1.2.0", env: [{ name: "KURIKO_CLOUD", value: "azure" }, { name: "DATABASE_URL", secretRef: "database-url" }] };
const theJob = { properties: { environmentId: ENV, template: { containers: [container] } } };
const environment = { properties: { appLogsConfiguration: { logAnalyticsConfiguration: { customerId: "11111111-2222-3333-4444-555555555555" } } } };
const rows = (...lines: string[]) => ({ tables: [{ rows: lines.map((l) => [l]) }] });

/**
 * A fake az: answers each `az rest` by method and URL, from `answers` (a list is answered in order,
 * its last answer repeated). Records each call, with what was sent on stdin.
 */
function fakeAz(answers: Record<string, unknown>) {
  const calls: { method: string; url: string; body?: unknown; resource?: string }[] = [];
  const az: Az = async (args, input) => {
    const opt = (name: string) => args[args.indexOf(name) + 1]!;
    assert.equal(args[0], "rest");
    const method = opt("--method");
    const url = opt("--url");
    if (args.includes("--body")) assert.equal(opt("--body"), "@/dev/stdin", "bodies go on stdin, never as an argument");
    calls.push({ method, url, ...(input === undefined ? {} : { body: JSON.parse(input) }), ...(args.includes("--resource") ? { resource: opt("--resource") } : {}) });
    const key = `${method} ${url.replace(/[?&]api-version=[^&]+/, "")}`;
    const a = answers[key];
    if (a === undefined) throw new Error(`unexpected az rest ${key}`);
    const next = Array.isArray(a) ? (a.length > 1 ? a.shift() : a[0]) : a;
    if (next instanceof Error) throw next;
    return JSON.stringify(next);
  };
  return { az, calls, sleep: async () => {} };
}

const logs = "post https://api.loganalytics.io/v1/workspaces/11111111-2222-3333-4444-555555555555/query";
const azure = (statuses: string[], logAnswers: unknown[]) =>
  fakeAz({
    [`get ${APPS}/jobs/kuriko-migrate`]: theJob,
    [`post ${APPS}/jobs/kuriko-migrate/start`]: { name: "kuriko-migrate-abc1234" },
    [`get ${APPS}/jobs/kuriko-migrate/executions/kuriko-migrate-abc1234`]: statuses.map((status) => ({ properties: { status } })),
    [`get https://management.azure.com${ENV}`]: environment,
    [logs]: logAnswers,
  });

test("a run with arguments is the job's own container, settings and secrets and all, running node with them", async () => {
  const f = azure(["Running", "Succeeded"], [rows(), rows("Migrating", "KURIKO_RESULT {}"), rows("Migrating", "KURIKO_RESULT {}")]);
  const r = await runJob(at, "kuriko-migrate", ["scripts/policy.ts", "plan", "H4sI"], f);
  assert.deepEqual(r, { code: 0, logs: ["Migrating", "KURIKO_RESULT {}"] });
  const start = f.calls.find((c) => c.url.includes("/start"))!;
  assert.deepEqual(start.body, { containers: [{ ...container, command: ["node"], args: ["scripts/policy.ts", "plan", "H4sI"] }] });
  assert.match(start.url, /api-version=2025-01-01/);
  const query = f.calls.find((c) => new URL(c.url).origin === "https://api.loganalytics.io")!;
  assert.equal(query.resource, "https://api.loganalytics.io");
  assert.deepEqual(query.body, { query: runLogsQuery("kuriko-migrate-abc1234") });
  assert.equal(f.calls.filter((c) => c.url.includes("/executions/")).length, 2, "it waited for the run to finish");
});

test("a run without arguments starts the job as it is", async () => {
  const f = azure(["Succeeded"], [rows("done"), rows("done")]);
  assert.equal((await runJob(at, "kuriko-migrate", undefined, f)).code, 0);
  assert.equal(f.calls.find((c) => c.url.includes("/start"))!.body, undefined);
});

test("a failed run is 1 with its logs; one that failed writing nothing is null, as when it never started", async () => {
  const failed = await runJob(at, "kuriko-migrate", ["scripts/admin.ts", "x"], azure(["Failed"], [rows("Error: boom"), rows("Error: boom")]));
  assert.deepEqual(failed, { code: 1, logs: ["Error: boom"] });
  const never = await runJob(at, "kuriko-migrate", undefined, azure(["Failed"], [rows()]));
  assert.equal(never.code, null);
  assert.match(never.logs[0]!, /kuriko-migrate-abc1234: Failed, and it wrote nothing/);
});

test("logs are read until they stop arriving", async () => {
  const f = azure(["Succeeded"], [rows(), rows("a"), rows("a", "b"), rows("a", "b")]);
  assert.deepEqual((await runJob(at, "kuriko-migrate", undefined, f)).logs, ["a", "b"]);
  assert.equal(f.calls.filter((c) => new URL(c.url).origin === "https://api.loganalytics.io").length, 4);
});

test("no such job is an error, not a run", async () => {
  const missing = new CommandError("az rest", 3, "ERROR: (ResourceNotFound) The Resource 'Microsoft.App/jobs/kuriko-migrate' under resource group 'kuriko' was not found.");
  const f = fakeAz({ [`get ${APPS}/jobs/kuriko-migrate`]: missing });
  assert.equal(await job(at, "kuriko-migrate", f), null);
  await assert.rejects(runJob(at, "kuriko-migrate", undefined, f), /kuriko has no kuriko-migrate job/);
  const denied = fakeAz({ [`get ${APPS}/jobs/kuriko-migrate`]: new CommandError("az rest", 1, "ERROR: (AuthorizationFailed) no") });
  await assert.rejects(job(at, "kuriko-migrate", denied), /AuthorizationFailed/, "a refusal isn't taken for a missing job");
});

test("the logs query only ever names an execution", () => {
  assert.match(runLogsQuery("kuriko-migrate-abc1234"), /startswith 'kuriko-migrate-abc1234-'/);
  assert.throws(() => runLogsQuery("x' or 1==1 //"), /Not an execution name/);
});

test("resource group names", () => {
  for (const ok of ["kuriko", "kuriko-tf-main", "Kuriko_Prod.1", "rg(1)"]) assert.ok(isResourceGroup(ok), ok);
  for (const bad of ["", "a/b", "kuriko.", "a b", "x".repeat(91)]) assert.equal(isResourceGroup(bad), false, bad);
});

test("readSecret strips a single LF or CRLF terminator and preserves other whitespace", async () => {
  let seen: string[] | undefined;
  const azWith = (out: string): Az => async (args) => {
    seen = args;
    return out;
  };
  assert.equal(await readSecret("my-vault", "kuriko-release-token", { az: azWith("secret-value\r\n") }), "secret-value");
  assert.deepEqual(seen, ["keyvault", "secret", "show", "--vault-name", "my-vault", "-n", "kuriko-release-token", "--query", "value", "-o", "tsv"]);
  assert.equal(await readSecret("my-vault", "kuriko-release-token", { az: azWith("secret-value\n") }), "secret-value");
  assert.equal(await readSecret("my-vault", "kuriko-release-token", { az: azWith("secret-value \r\n") }), "secret-value ");
});
