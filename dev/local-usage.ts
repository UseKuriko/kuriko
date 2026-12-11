// The usage report from `npm run try` (docs/telemetry.md, "Trying Kuriko locally"): how far one
// session of trying Kuriko got, as counts and yes/no answers. Everything it sends is built here.
//
// One report per session, sent again whenever it changes (a milestone, or every 10 minutes while
// running) and at the end. Kuriko keeps the newest copy of each session, so a send that's lost, sent
// twice or sent late does no harm. Each change is saved to ~/.kuriko/local-usage.json first, and a
// run sends any session an earlier run couldn't (a closed terminal, a laptop shut mid-session).
//
// Off with KURIKO_TELEMETRY=off, DO_NOT_TRACK=1, or in CI. KURIKO_TELEMETRY=debug prints each report
// instead of sending it. Only `npm run try` sends one: never an install, and never kuriko-web or the
// gateway themselves.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Sql } from "@kuriko/db";

export const DEFAULT_URL = "https://usage.kuriko.dev/local";
export const SEND_EVERY_MS = 10 * 60_000;
const SEND_TIMEOUT_MS = 3_000;
/** Sessions kept in the file once sent, so the newest few can be looked at. */
const KEEP_SENT = 10;
/** Unsent sessions kept to send later: the newest, if Kuriko's service can't be reached for a while. */
const KEEP_UNSENT = 20;

/** Where startup stopped, when it did. */
export type FailedAt = "dependencies" | "docker" | "ports" | "setup" | "start";

export function webChildEnv(env: NodeJS.ProcessEnv, setting: "on" | "off" | "debug"): NodeJS.ProcessEnv {
  return setting === "off" ? { ...env, NEXT_TELEMETRY_DISABLED: "1" } : env;
}

/** What Kuriko's database says the session did. Counted from when the session started. */
export interface SessionCounts {
  /** Someone signed in to kuriko-web. */
  signedIn: boolean;
  /** An MCP client (Claude Code, Codex, Cursor, …) signed in to the gateway. */
  mcpConnected: boolean;
  /**
   * Which ones, by the short name Kuriko knows them by (packages/access's KNOWN_CLIENTS: claude-code,
   * claude, codex, cursor, …), or "other". Sorted, each once. Never the client's own ID or URL.
   */
  mcpClients: string[];
  /** Deploys started (a new tool or a change), failed ones included. */
  deploys: number;
  /** Deploys that finished. */
  deploysReady: number;
  /** Minutes from the session's start to its first deploy; null with none. */
  minutesToFirstDeploy: number | null;
  /** Times a tool was published. */
  published: number;
  /** Published tools someone opened. */
  toolsOpened: number;
}

/** The report, whole. A new field means a new `format`, docs/telemetry.md, and the receiver's check. */
export interface LocalReport extends SessionCounts {
  format: 1;
  /** Random, made the first time `npm run try` runs on this machine; kept in ~/.kuriko. */
  installId: string;
  /** Random, one per run of `npm run try`. */
  sessionId: string;
  /** The checkout's Kuriko version (apps/cli/package.json). */
  version: string;
  /** process.platform: darwin, linux or win32. */
  os: string;
  /** Node's major version. */
  node: number;
  /** The day the session started (UTC). */
  day: string;
  /** How far it got: still starting, running, or stopped by a failed step. */
  stage: "starting" | "running" | "failed";
  failedAt: FailedAt | null;
  /** Whole minutes since it started. */
  minutes: number;
  /** Stopped with Ctrl-C (or a stop signal). False if it was never told, so it may have been cut off. */
  stopped: boolean;
}

export type Setting = "on" | "off" | "debug";

export function settingFrom(env: NodeJS.ProcessEnv): Setting {
  const t = env.KURIKO_TELEMETRY?.trim().toLowerCase();
  if (t === "debug") return "debug";
  if (t && ["off", "0", "false", "no"].includes(t)) return "off";
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (dnt && !["0", "false", "no"].includes(dnt)) return "off";
  if (env.CI && env.CI !== "false" && env.CI !== "0") return "off";
  return "on";
}

const NO_COUNTS: SessionCounts = { signedIn: false, mcpConnected: false, mcpClients: [], deploys: 0, deploysReady: 0, minutesToFirstDeploy: null, published: 0, toolsOpened: 0 };

/**
 * The known client a client ID (its metadata document URL) belongs to, or "other": a client Kuriko
 * doesn't know by name is never named, since its URL could say whose it is.
 */
export async function mcpClientName(clientId: string): Promise<string> {
  // Imported here, not at the top: `npm run try` loads this file before checking dependencies are installed.
  const { KNOWN_CLIENTS, allowedClient } = await import("@kuriko/access");
  return allowedClient(clientId, KNOWN_CLIENTS.map((c) => c.id)) ?? "other";
}

/** The session's counts, from Kuriko's own tables. Numbers, yes/no and known client names only. */
export async function sessionCounts(sql: Sql, since: Date): Promise<SessionCounts> {
  const at = since.toISOString();
  const [r] = await sql<(Omit<SessionCounts, "minutesToFirstDeploy" | "mcpConnected" | "mcpClients"> & { firstDeployAt: Date | null; clientIds: string[] })[]>`
    select
      exists(select 1 from session where "createdAt" >= ${at}::timestamptz) as "signedIn",
      array(select distinct "clientId" from "oauthAccessToken" where "createdAt" >= ${at}::timestamptz) as "clientIds",
      (select count(*)::int from deployments where created_at >= ${at}::timestamptz) as deploys,
      (select count(*)::int from deployments where created_at >= ${at}::timestamptz and state = 'ready') as "deploysReady",
      (select min(created_at) from deployments where created_at >= ${at}::timestamptz) as "firstDeployAt",
      (select count(*)::int from publications where kind = 'publish' and at >= ${at}::timestamptz) as published,
      (select count(distinct tool_id)::int from tool_activity where opens > 0 and last_at >= ${at}::timestamptz) as "toolsOpened"`;
  const { firstDeployAt, clientIds, ...rest } = r!;
  const mcpClients = [...new Set(await Promise.all(clientIds.map(mcpClientName)))].sort();
  return { ...rest, mcpConnected: mcpClients.length > 0, mcpClients, minutesToFirstDeploy: firstDeployAt ? Math.floor((firstDeployAt.getTime() - since.getTime()) / 60_000) : null };
}

interface StoredSession {
  report: LocalReport;
  /** The report as last sent, or null. */
  sent: string | null;
}

interface StateFile {
  installId: string;
  sessions: StoredSession[];
}

export function defaultStateFile() {
  return join(homedir(), ".kuriko", "local-usage.json");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const int = (max: number) => (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const str = (re: RegExp) => (v: unknown): v is string => typeof v === "string" && re.test(v);
const oneOf = <T>(...values: T[]) => (v: unknown): v is T => values.includes(v as T);
const FAILED_AT: FailedAt[] = ["dependencies", "docker", "ports", "setup", "start"];

/** Each field's shape: the same rules Kuriko's service checks a report against. */
const SHAPE: { [K in keyof LocalReport]: (v: unknown) => boolean } = {
  format: oneOf(1),
  installId: str(UUID),
  sessionId: str(UUID),
  version: str(/^[0-9A-Za-z.+-]{1,40}$/),
  os: str(/^[a-z0-9]{1,16}$/),
  node: int(99),
  day: str(/^\d{4}-\d{2}-\d{2}$/),
  stage: oneOf("starting", "running", "failed"),
  failedAt: (v) => v === null || oneOf(...FAILED_AT)(v),
  minutes: int(1_000_000),
  stopped: bool,
  signedIn: bool,
  mcpConnected: bool,
  mcpClients: (v) => Array.isArray(v) && v.length <= 16 && v.every((c, i) => str(/^[a-z0-9-]{1,32}$/)(c) && (i === 0 || c > v[i - 1])),
  deploys: int(100_000),
  deploysReady: int(100_000),
  minutesToFirstDeploy: (v) => v === null || int(1_000_000)(v),
  published: int(100_000),
  toolsOpened: int(100_000),
};

/**
 * A report as it should be, or null. Reports saved by earlier runs pass through this before they're
 * sent: the file is outside this checkout, so anything could have written to it.
 */
export function checkReport(v: unknown): LocalReport | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const keys = Object.keys(SHAPE) as (keyof LocalReport)[];
  if (Object.keys(r).length !== keys.length || !keys.every((k) => Object.hasOwn(r, k) && SHAPE[k](r[k]))) return null;
  return JSON.parse(reportBody(r as unknown as LocalReport)) as LocalReport;
}

/** The saved state, keeping only sessions whose reports check out and belong to this machine's ID. */
function readState(file: string): StateFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const s = raw as { installId?: unknown; sessions?: unknown };
  if (!str(UUID)(s?.installId) || !Array.isArray(s.sessions)) return null;
  const sessions: StoredSession[] = [];
  for (const x of s.sessions as { report?: unknown; sent?: unknown }[]) {
    const report = checkReport(x?.report);
    if (report && report.installId === s.installId && (x.sent === null || typeof x.sent === "string")) sessions.push({ report, sent: x.sent as string | null });
  }
  return { installId: s.installId, sessions };
}

function writeState(file: string, s: StateFile) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, file);
}

/**
 * The report's own fields, named one by one, so nothing added to the counts or the session is ever
 * sent without being added here (and to docs/telemetry.md and the receiver).
 */
export function reportBody(r: LocalReport): string {
  const { format, installId, sessionId, version, os, node, day, stage, failedAt, minutes, stopped } = r;
  const { signedIn, mcpConnected, mcpClients, deploys, deploysReady, minutesToFirstDeploy, published, toolsOpened } = r;
  return JSON.stringify({ format, installId, sessionId, version, os, node, day, stage, failedAt, minutes, stopped, signedIn, mcpConnected, mcpClients, deploys, deploysReady, minutesToFirstDeploy, published, toolsOpened });
}

/** Whether `next` holds anything `sent` doesn't, besides the minutes ticking on. */
export function milestoneChanged(sent: string | null, next: LocalReport): boolean {
  if (sent === null) return true;
  const { minutes: _a, ...was } = JSON.parse(sent) as LocalReport;
  const { minutes: _b, ...now } = JSON.parse(reportBody(next)) as LocalReport;
  return JSON.stringify(was) !== JSON.stringify(now);
}

export interface Options {
  env?: NodeJS.ProcessEnv;
  file?: string;
  version: string;
  now?: () => Date;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

export interface LocalUsage {
  setting: Setting;
  /** Sends what earlier runs couldn't. Never throws. */
  catchUp(): Promise<void>;
  /** Kuriko is up: from now on the database has the session's counts. */
  running(): void;
  /** Reads the counts and sends if a milestone changed or it's been 10 minutes. Never throws. */
  check(sql: Sql): Promise<void>;
  /** A startup step failed: saves and sends that. Never throws, and gives up after `timeoutMs`. */
  failed(at: FailedAt, timeoutMs?: number): Promise<void>;
  /** Ctrl-C: counts once more, saves and sends the final report. Never throws, and gives up after `timeoutMs`. */
  stopped(sql?: Sql, timeoutMs?: number): Promise<void>;
}

/** Starts this run's session (saved before anything is sent), or does nothing when it's off. */
export function startLocalUsage(o: Options): LocalUsage {
  const env = o.env ?? process.env;
  const setting = settingFrom(env);
  const file = o.file ?? defaultStateFile();
  const url = env.KURIKO_TELEMETRY_URL || DEFAULT_URL;
  const now = o.now ?? (() => new Date());
  const log = o.log ?? ((m: string) => console.log(m));
  const doFetch = o.fetch ?? fetch;

  if (setting === "off") {
    // Turned off: what earlier runs didn't send never will be.
    const s = readState(file);
    if (s?.sessions.some((x) => x.sent === null)) {
      try {
        writeState(file, { installId: s.installId, sessions: s.sessions.filter((x) => x.sent !== null) });
      } catch {}
    }
    const nothing = async (..._: unknown[]) => {};
    return { setting, catchUp: nothing, running: () => {}, check: nothing, failed: nothing, stopped: nothing };
  }

  const firstRun = readState(file) === null;
  const state: StateFile = readState(file) ?? { installId: randomUUID(), sessions: [] };
  const startedAt = now();
  const me: StoredSession = {
    report: {
      format: 1,
      installId: state.installId,
      sessionId: randomUUID(),
      version: o.version,
      os: process.platform,
      node: Number(process.versions.node.split(".")[0]),
      day: startedAt.toISOString().slice(0, 10),
      stage: "starting",
      failedAt: null,
      minutes: 0,
      stopped: false,
      ...NO_COUNTS,
    },
    sent: null,
  };
  const earlier = state.sessions.filter((x) => x.sent === null);
  state.sessions.push(me);
  let lastSendAt = 0;

  const save = () => {
    // Debug runs aren't saved: a later run would send them.
    if (setting === "debug") return;
    // The newest few sent sessions, and the newest unsent ones (to send later), and this one.
    const sent = state.sessions.filter((x) => x.sent !== null && x !== me).slice(-KEEP_SENT);
    const unsent = state.sessions.filter((x) => x.sent === null && x !== me).slice(-KEEP_UNSENT);
    state.sessions = state.sessions.filter((x) => x === me || sent.includes(x) || unsent.includes(x));
    try {
      writeState(file, state);
    } catch {}
  };

  const send = async (s: StoredSession, timeoutMs = SEND_TIMEOUT_MS) => {
    const report = checkReport(s.report);
    if (!report) return;
    const body = reportBody(report);
    if (setting === "debug") {
      log(`[usage] would send: ${body}`);
      return;
    }
    try {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel();
      if (res.ok) {
        s.sent = body;
        save();
      }
    } catch {}
  };

  const update = (counts: Partial<SessionCounts> & Partial<Pick<LocalReport, "stage" | "failedAt" | "stopped">>) => {
    Object.assign(me.report, counts, { minutes: Math.floor((now().getTime() - startedAt.getTime()) / 60_000) });
    save();
  };

  save();
  log(
    setting === "debug"
      ? "\n`npm run try` prints Kuriko's anonymous usage report instead of sending it (KURIKO_TELEMETRY=debug)."
      : firstRun
        ? "\nWhile it runs, `npm run try` sends Kuriko an anonymous report of how far this session got: whether\n" +
            "someone signed in and connected an AI app (and which), how many tools were deployed, published and opened, and\n" +
            "for how long. No names, tool contents or data. Field by field: docs/telemetry.md. To turn it off,\n" +
            "run it as `KURIKO_TELEMETRY=off npm run try` (DO_NOT_TRACK=1 works too)."
        : "\n`npm run try` sends Kuriko an anonymous report of how far this session got (docs/telemetry.md). KURIKO_TELEMETRY=off turns it off.",
  );

  return {
    setting,
    async catchUp() {
      for (const s of earlier) await send(s);
    },
    running() {
      update({ stage: "running" });
      lastSendAt = now().getTime();
      void send(me);
    },
    async check(sql) {
      try {
        update(await sessionCounts(sql, startedAt));
      } catch {
        return;
      }
      if (milestoneChanged(me.sent, me.report) || now().getTime() - lastSendAt >= SEND_EVERY_MS) {
        lastSendAt = now().getTime();
        await send(me);
      }
    },
    async failed(at, timeoutMs = 2_000) {
      update({ stage: "failed", failedAt: at });
      await send(me, timeoutMs);
    },
    async stopped(sql, timeoutMs = 2_000) {
      const deadline = now().getTime() + timeoutMs;
      let counts: Partial<SessionCounts> = {};
      if (sql && me.report.stage === "running") {
        const late = new Promise<null>((r) => setTimeout(r, timeoutMs / 2, null).unref());
        counts = (await Promise.race([sessionCounts(sql, startedAt).catch(() => null), late])) ?? {};
      }
      update({ ...counts, stopped: true });
      await send(me, Math.max(500, deadline - now().getTime()));
    },
  };
}
