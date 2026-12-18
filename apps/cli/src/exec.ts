import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

export class CommandError extends Error {
  readonly command: string;
  readonly code: number | null;
  readonly stderr: string;
  constructor(command: string, code: number | null, rawStderr: string) {
    const stderr = stripVTControlCharacters(rawStderr);
    super(`${command} failed (exit ${code})${stderr.trim() ? `:\n${stderr.trim().split("\n").slice(-15).join("\n")}` : ""}`);
    this.command = command;
    this.code = code;
    this.stderr = stderr;
  }

  /** The line that says what went wrong, rather than the first line of a long error. */
  get reason(): string {
    const lines = this.stderr.split("\n").map((l) => l.replace(/^[│╷╵\s]+/, "").trim()).filter(Boolean);
    return lines.find((l) => /^error\b/i.test(l))?.replace(/^error:?\s*/i, "") ?? lines[0] ?? `exit ${this.code}`;
  }
}

/** Google refusing a stored sign-in that has expired or needs re-authenticating (Workspace session limits). */
export const expiredSignIn = (text: string) => /invalid_rapt|reauth related error|invalid_grant|Reauthentication (is )?(required|failed)/i.test(text);

export interface RunOptions {
  cwd?: string;
  /** Show the command's output to the person as it runs (terraform apply/destroy) instead of capturing it. */
  inherit?: boolean;
  /** Show the output as it runs and also capture it, so a failure can be recognised afterwards. */
  tee?: boolean;
  /**
   * Written to the program's stdin (how secrets reach the clouds' CLIs: never as an argument). On
   * Windows, which has no /dev/stdin, an argument naming /dev/stdin is given a named pipe instead.
   */
  input?: string;
  env?: Record<string, string>;
}

export interface Program {
  file: string;
  args: string[];
  env?: Record<string, string | undefined>;
}

interface Host {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  exists: (file: string) => boolean;
}

const host: Host = { platform: process.platform, env: process.env, exists: existsSync };

/**
 * What to start for `cmd`. On Windows the Azure and Google Cloud CLIs install as az.cmd and gcloud.cmd,
 * which Node won't start without a shell, and cmd.exe would mangle the JSON, URLs and queries passed to
 * them. So we start the Python program each .cmd wraps instead, the same way the .cmd does.
 */
export function program(cmd: string, args: string[], h: Host = host): Program {
  if (h.platform !== "win32" || /[\\/.]/.test(cmd)) return { file: cmd, args };
  const dirs = (h.env.PATH ?? "").split(";").filter(Boolean);
  for (const dir of dirs) {
    if (h.exists(path.win32.join(dir, `${cmd}.exe`))) return { file: cmd, args };
    const script = path.win32.join(dir, `${cmd}.cmd`);
    if (h.exists(script)) return wrapped(cmd, script, args, h);
  }
  return { file: cmd, args };
}

function wrapped(cmd: string, script: string, args: string[], h: Host): Program {
  const root = path.win32.dirname(path.win32.dirname(script));
  if (cmd === "az") {
    // wbin\az.cmd runs: "%~dp0\..\python.exe" -IBm azure.cli %*
    const python = path.win32.join(root, "python.exe");
    if (!h.exists(python)) throw notFound(cmd, script, python);
    return { file: python, args: ["-IBm", "azure.cli", ...args] };
  }
  if (cmd === "gcloud") {
    // bin\gcloud.cmd runs: "%CLOUDSDK_PYTHON%" -S "<root>\lib\gcloud.py" %*, using the bundled Python unless one is set.
    const python = h.env.CLOUDSDK_PYTHON || path.win32.join(root, "platform", "bundledpython", "python.exe");
    const entry = path.win32.join(root, "lib", "gcloud.py");
    if (!h.exists(python)) throw notFound(cmd, script, python, " (or set CLOUDSDK_PYTHON to a Python 3)");
    if (!h.exists(entry)) throw notFound(cmd, script, entry);
    const sitePackages = h.env.CLOUDSDK_PYTHON_SITEPACKAGES || h.env.VIRTUAL_ENV;
    return {
      file: python,
      args: [...(sitePackages ? [] : ["-S"]), entry, ...args],
      env: { PYTHONHOME: undefined }, // as gcloud.cmd does: another Python's home would break the bundled one
    };
  }
  throw new CommandError(cmd, null, `${script} is a batch file, which Kuriko can't start safely on Windows.`);
}

const notFound = (cmd: string, script: string, missing: string, hint = "") =>
  new CommandError(cmd, null, `Found ${script}, but not ${missing}, which it runs${hint}. Reinstalling ${cmd} should fix this.`);

/**
 * A named pipe that gives `value` to the first program to open it, then closes: for an argument
 * that names /dev/stdin on Windows (az --file /dev/stdin, aws file:///dev/stdin). Nothing goes to disk.
 */
export function servePipe(value: string): Promise<{ path: string; server: Server }> {
  const pipe = `\\\\.\\pipe\\kuriko-${randomBytes(16).toString("hex")}`;
  let served = false;
  const server = createServer((c) => {
    if (served) return void c.destroy();
    served = true;
    c.end(value);
    server.close();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, () => resolve({ path: pipe, server }));
  });
}

/** Runs a program (never through a shell) and returns its stdout. Throws CommandError on failure. */
export async function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  if (process.platform !== "win32" || opts.input === undefined || !args.some((a) => a.includes("/dev/stdin"))) return start(cmd, args, opts);
  const { path: pipe, server } = await servePipe(opts.input);
  try {
    // aws reads file:// in the Windows code page unless told otherwise, which garbles anything past ASCII.
    const env = cmd === "aws" ? { AWS_CLI_FILE_ENCODING: "UTF-8", ...opts.env } : opts.env;
    return await start(cmd, args.map((a) => a.replace("/dev/stdin", pipe)), { ...opts, input: undefined, ...(env ? { env } : {}) });
  } finally {
    server.close();
  }
}

function start(cmd: string, args: string[], opts: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    // gcloud whose output we capture must never ask anything: it would ask on the terminal directly
    // (e.g. for a password when Google wants the sign-in renewed), where the prompt is hidden and the
    // command hangs. With prompts off it fails instead, and requireSignIn offers a proper sign-in.
    const quiet = cmd === "gcloud" && !opts.inherit ? { CLOUDSDK_CORE_DISABLE_PROMPTS: "1" } : {};
    let p: Program;
    try {
      p = program(cmd, args);
    } catch (e) {
      return reject(e);
    }
    const child = spawn(p.file, p.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...p.env, ...quiet, ...opts.env },
      stdio: opts.inherit ? "inherit" : [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => ((out += d), opts.tee && process.stdout.write(d)));
    child.stderr?.on("data", (d: Buffer) => ((err += d), opts.tee && process.stderr.write(d)));
    child.on("error", (e) => reject(new CommandError(cmd, null, e.message)));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new CommandError(`${cmd} ${args[0] ?? ""}`.trim(), code, err))));
  });
}

export async function runJson<T>(cmd: string, args: string[], opts: RunOptions = {}): Promise<T> {
  return JSON.parse(await run(cmd, args, opts)) as T;
}

/** True if the program can be started at all. Throws if it's installed but broken (az.cmd without its Python). */
export async function has(cmd: string, versionArg = "--version") {
  program(cmd, []);
  try {
    await run(cmd, [versionArg]);
    return true;
  } catch {
    return false;
  }
}
