// `npm run try`: Kuriko on this machine from a fresh checkout, in one command. Starts Keycloak,
// Postgres and the Demo CRM (docker compose), prepares the database and .env files (dev:seed), then
// runs kuriko-web and the gateway until Ctrl-C, and says how to sign in, connect Claude and build a
// first tool. It sends Kuriko an anonymous report of how far the session got, unless that's turned
// off (local-usage.ts).
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import type { Sql } from "@kuriko/db";
import { killProcessTree } from "./kill-tree.ts";
import { startLocalUsage, webChildEnv, type FailedAt } from "./local-usage.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const WEB = "http://localhost:3000";
const GATEWAY = "http://localhost:3939";

const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`\nKuriko needs Node 22.18 or newer (this is ${process.versions.node}).\n`);
  process.exit(1);
}

const usage = startLocalUsage({ version: (JSON.parse(readFileSync(`${root}apps/cli/package.json`, "utf8")) as { version: string }).version });
void usage.catchUp();

const children: ChildProcess[] = [];
let stopping = false;
let db: Sql | undefined;
/** Stops kuriko-web and the gateway, sends the usage report's last word (2 seconds at most), and exits. */
const stop = async (code: number, failedAt?: FailedAt): Promise<never> => {
  if (stopping) return new Promise<never>(() => {});
  stopping = true;
  for (const c of children) killProcessTree(c);
  if (failedAt) await usage.failed(failedAt);
  else await usage.stopped(db);
  process.exit(code);
};
// SIGHUP: the terminal window was closed.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void stop(0));

/** Stops with `msg`, after telling the usage report which step failed. */
const fail = async (msg: string, at: FailedAt): Promise<never> => {
  if (!stopping) console.error(`\n${msg}\n`);
  return stop(1, at);
};

// Dependencies as package-lock.json says, or the first thing to fail is the middle of starting up
// (after a git pull that added one, say). npm keeps what it installed in node_modules/.package-lock.json.
const installed = (() => {
  const lockFile = `${root}package-lock.json`;
  const doneFile = `${root}node_modules/.package-lock.json`;
  if (!existsSync(doneFile)) return "Kuriko's dependencies aren't installed yet";
  type Lock = { packages: Record<string, { version?: string; optional?: boolean; link?: boolean }> };
  const want = (JSON.parse(readFileSync(lockFile, "utf8")) as Lock).packages;
  const have = (JSON.parse(readFileSync(doneFile, "utf8")) as Lock).packages;
  // Optional packages include other platforms' builds, which are never installed here.
  const missing = Object.entries(want).filter(([path, p]) => path.startsWith("node_modules/") && !p.optional && !p.link && have[path]?.version !== p.version);
  return missing.length ? `Kuriko's dependencies changed since they were installed (${missing.length} to add or update, e.g. ${missing[0]![0].replace(/^.*node_modules\//, "")})` : null;
})();
if (installed) await fail(`${installed}. Run \`npm ci\`, then \`npm run try\` again.`, "dependencies");

const dockerUp = await new Promise<boolean>((r) => execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }, (e) => r(!e)));
if (!dockerUp) await fail("Docker isn't running. Kuriko's dev stack (Keycloak, Postgres, the Demo CRM) and the tools you build run in Docker: start Docker Desktop (or the docker daemon) and run `npm run try` again.", "docker");

const taken = (port: number) =>
  new Promise<boolean>((r) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
  });
const busy = [];
for (const [port, what] of [[3000, "kuriko-web"], [3939, "the gateway"], [4000, "local tools"]] as const) if (await taken(port)) busy.push(`:${port} (${what})`);
if (busy.length) await fail(`Something is already listening on ${busy.join(", ")}. Stop it (another \`npm run dev:web\`, \`dev:gateway\` or \`stack:up\`?) and run \`npm run try\` again.`, "ports");

const step = async (label: string, args: string[]) => {
  console.log(`\n▸ ${label}`);
  try {
    execFileSync("npm", args, { cwd: root, stdio: "inherit" });
  } catch (e) {
    // Ctrl-C reaches the step's npm first, which stops with 130: that's stopping, not failing.
    const { status, signal } = e as { status?: number | null; signal?: string | null };
    if (status === 130 || signal === "SIGINT") await stop(0);
    await fail(`\`npm ${args.join(" ")}\` failed (see above).`, "setup");
  }
};
await step("Keycloak, Postgres and the Demo CRM", ["run", "--silent", "dev:up"]);
await step("Database, dev policy and .env files", ["run", "--silent", "dev:seed"]);
// Before kuriko-web starts: its dev server watches the whole repository, and refreshes every open page
// when anything in it changes (the gateway builds the kit too, but finds it up to date).
await step("The UI kit for tools", ["run", "--silent", "build:ui-kit"]);

console.log("\n▸ kuriko-web and the gateway");
// The apps' own dev commands, run with node rather than through `npm run`: npm doesn't pass on the
// SIGTERM that stop() sends, so both apps kept running after `kill`. Keep these in step with the
// "dev" scripts in apps/web and apps/gateway (try.test.ts checks).
const run = (label: string, dir: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const c = spawn(process.execPath, args, { cwd: `${root}${dir}`, env, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (chunk: Buffer) => chunk.toString("utf8").split(/\r?\n/).filter(Boolean).map((l) => (l.startsWith(`[${label}]`) ? `${l}\n` : `[${label}] ${l}\n`)).join("");
  c.stdout!.on("data", (d: Buffer) => process.stdout.write(prefix(d)));
  c.stderr!.on("data", (d: Buffer) => process.stderr.write(prefix(d)));
  c.on("exit", (code) => {
    if (stopping) return;
    console.error(`\n[${label}] stopped (exit ${code}). Stopping Kuriko.`);
    void stop(code ?? 1, "start");
  });
  children.push(c);
};
run("web", "apps/web", [createRequire(`${root}apps/web/package.json`).resolve("next/dist/bin/next"), "dev", "--port", "3000"], webChildEnv(process.env, usage.setting));
run("gateway", "apps/gateway", ["--watch", "--env-file-if-exists=.env", "src/main.ts"]);

const up = async (url: string, timeoutMs: number) => {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise((r) => setTimeout(r, 1000))) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(30_000) }).then((r) => r.ok, () => false);
    if (ok) return;
  }
  console.error(`\n${url} didn't answer within ${timeoutMs / 1000} seconds (its output is above).`);
  await stop(1, "start");
};
// The first request also compiles kuriko-web's sign-in route, so the first sign-in isn't slow.
await Promise.all([up(`${WEB}/api/auth/ok`, 180_000), up(`${GATEWAY}/healthz`, 60_000)]);

// The usage report's counts come from Kuriko's own tables, every 15 seconds.
usage.running();
if (usage.setting !== "off") {
  // Imported here, not at the top: before the dependency check, postgres.js may not be installed.
  const { connect } = await import("@kuriko/db");
  db = connect(process.env.DATABASE_URL ?? "postgres://kuriko:kuriko@localhost:54329/kuriko", { max: 1 });
  let checking = false;
  setInterval(async () => {
    if (checking || stopping) return;
    checking = true;
    await usage.check(db!);
    checking = false;
  }, 15_000).unref();
}

console.log(`
──────────────────────────────────────────────────────────────────────────────
Kuriko is running on this machine, with a made-up company to try it with: six
people, a demo database and a Demo CRM. What's in it: docs/local.md

  1. Open ${WEB} and choose Continue with SSO. On "Your company IdP" (Keycloak,
     standing in for your company's sign-in), pick Dan: he's in sales and builds
     tools. Every password is "password".

  2. Connect Claude Code to Kuriko:
       claude mcp add --transport http kuriko-local ${GATEWAY}/mcp
     then run /mcp in Claude Code and sign in as Dan.

  3. Ask Claude:
       "Make me a Kuriko tool: a revenue forecast from the deals in the demo database. Chart
       won revenue by month for the last six months and the open pipeline for the next six,
       weighted by a win rate for each stage. Let me make named scenarios (best, base, worst)
       by changing those win rates and how many months deals slip, save them for the team,
       and compare two side by side, with the deals behind each month."
     It deploys a preview; ask for changes, then ask it to publish and open it from ${WEB}.
     Or try the Demo CRM: "a tool to work through my CRM contacts and update their stage".

  4. See it as other people. Ask Claude to share it with everyone, then Sign out (top
     right), Continue with SSO, and pick someone else on "Your company IdP":
       Lena (finance): sees the customers' emails that Dan sees as •••
       Priya (support): her grants don't cover deals, so she can't open it at all

Add people or change their teams: http://localhost:8080/admin (admin / admin), realm
"Your company IdP".
Tools build and run in Docker (the first build pulls node:24-slim, so it takes a minute).
Ctrl-C stops Kuriko. \`npm run dev:down\` also stops Keycloak, Postgres and the Demo CRM.
──────────────────────────────────────────────────────────────────────────────
`);
