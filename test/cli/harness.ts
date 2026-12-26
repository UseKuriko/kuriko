// Runs the real kuriko CLI against a fake cloud: gcloud, az, aws, terraform, git and docker are fake-cloud.ts,
// first on PATH, and its own fetches are fake-fetch.ts, all answering from each test's scenario and
// writing down every call. Nothing here can reach Google, Kuriko's services, Terraform state or a repo.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Answers } from "../../apps/cli/src/config.ts";
import type { Call, Rule } from "./scenario.ts";

const FAKE = fileURLToPath(new URL("./fake-cloud.ts", import.meta.url));
const ENTRY = fileURLToPath(new URL("./as-release.ts", import.meta.url));
export const PROGRAMS = ["gcloud", "az", "aws", "terraform", "git", "docker"] as const;

export const answers = (over: Partial<Answers> = {}): Answers => ({
  host: "gcp",
  project: "acme-kuriko",
  region: "europe-west2",
  domain: "acme.com",
  adminEmail: "ops@acme.com",
  adminsGroup: "kuriko-admins@acme.com",
  buildersGroup: "kuriko-builders@acme.com",
  groupsChosen: true,
  dbInstanceName: "kuriko",
  idpClientId: "1-a.apps.googleusercontent.com",
  clients: ["claude", "claude-code"],
  releaseUsername: "kuriko",
  dbPasswordVersion: 1,
  ...over,
});

/** A fresh installs repo with one install folder, as kuriko install leaves it. */
export function installsRepo(a: Answers, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "kuriko-cli-test-"));
  // What makes a folder an installs repo (installs.ts): its marker file.
  writeFileSync(join(root, "kuriko-installs.json"), "{}\n");
  const dir = join(root, a.project);
  mkdirSync(dir);
  writeFileSync(join(dir, "kuriko.json"), JSON.stringify(a, null, 2) + "\n");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { root, dir };
}

/** Every file under a folder and its bytes, to show a run left it exactly as it was. */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "base64");
    }
  };
  walk(dir);
  return out;
}

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  calls: Call[];
  /** Calls no rule answered: the CLI asked the cloud something the test didn't expect. */
  unanswered: string[];
}

/** Runs `kuriko <args>` as release `version` in `cwd`, with the fake cloud answering from `rules`. */
export async function kuriko(args: string[], opts: { cwd: string; rules: Rule[]; version?: string; stdin?: string }): Promise<Run> {
  const fake = mkdtempSync(join(tmpdir(), "kuriko-fake-cloud-"));
  const bin = join(fake, "bin");
  mkdirSync(bin);
  for (const p of PROGRAMS) {
    writeFileSync(join(bin, p), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${p} "$@"\n`);
    chmodSync(join(bin, p), 0o755);
  }
  writeFileSync(join(fake, "scenario.json"), JSON.stringify(opts.rules));
  writeFileSync(join(fake, "calls.jsonl"), "");
  const child = spawn(process.execPath, [ENTRY, ...args], {
    cwd: opts.cwd,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: fake,
      FAKE_CLOUD_DIR: fake,
      KURIKO_TEST_VERSION: opts.version ?? "0.99.0",
      NO_COLOR: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end(opts.stdin ?? "");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  const calls = readFileSync(join(fake, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call);
  let unanswered: string[] = [];
  try {
    unanswered = readFileSync(join(fake, "unanswered.txt"), "utf8").split("\n").filter(Boolean);
  } catch {
    // Every call was answered.
  }
  return { code, stdout, stderr, calls, unanswered };
}

/** A call as one line, for reading a run's calls in a failure message. */
export const show = (c: Call) => `${c.cmd} ${c.args.join(" ")}`;
