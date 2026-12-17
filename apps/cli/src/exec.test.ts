import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { CommandError, expiredSignIn, program, servePipe } from "./exec.ts";

test("a command error's reason is its Error line, without colour codes", () => {
  const raw = "\x1b[31m╷\x1b[0m\n\x1b[31m│\x1b[0m \x1b[1m\x1b[31mError: \x1b[0mFailed to load state: denied\n│\n╵\n";
  const e = new CommandError("terraform output", 1, raw);
  assert.equal(e.reason, "Failed to load state: denied");
  assert.doesNotMatch(e.message, /\x1b/);
  assert.equal(new CommandError("gcloud x", 2, "just one line\n").reason, "just one line");
  assert.equal(new CommandError("gcloud x", 2, "").reason, "exit 2");
});

test("recognises an expired Google sign-in", () => {
  assert.ok(expiredSignIn(`auth: "invalid_grant" "reauth related error (invalid_rapt)"`));
  assert.ok(expiredSignIn("ERROR: (gcloud.auth.application-default.print-access-token) Reauthentication failed."));
  assert.equal(expiredSignIn("Error 403: Permission denied"), false);
  // Each way Google says it, on its own.
  for (const said of ['"error": "invalid_rapt"', "reauth related error", '"error": "invalid_grant"', "Reauthentication required.", "Reauthentication is required.", "Reauthentication failed."])
    assert.equal(expiredSignIn(said), true, said);
});

const windows = (files: string[], env: Record<string, string> = {}) => ({
  platform: "win32" as const,
  env: { PATH: "C:\\Windows\\system32;C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin;C:\\gcloud\\google-cloud-sdk\\bin", ...env },
  exists: (f: string) => files.includes(f),
});
const AZ = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2";
const GC = "C:\\gcloud\\google-cloud-sdk";

test("starts programs as they are, except on Windows when they are a .cmd", () => {
  assert.deepEqual(program("az", ["version"], { ...windows([]), platform: "linux" }), { file: "az", args: ["version"] });
  assert.deepEqual(program("aws", ["sts"], windows(["C:\\Windows\\system32\\aws.exe"])), { file: "aws", args: ["sts"] });
  // Not installed: left to fail as before, so has() says it isn't installed.
  assert.deepEqual(program("terraform", ["-version"], windows([])), { file: "terraform", args: ["-version"] });
});

test("on Windows, starts the Python behind az.cmd, with the arguments untouched", () => {
  const p = program("az", ["rest", "--body", '{"a":"x&y"}'], windows([`${AZ}\\wbin\\az.cmd`, `${AZ}\\python.exe`]));
  assert.deepEqual(p, { file: `${AZ}\\python.exe`, args: ["-IBm", "azure.cli", "rest", "--body", '{"a":"x&y"}'] });
});

test("on Windows, starts the Python behind gcloud.cmd, as gcloud.cmd does", () => {
  const script = `${GC}\\bin\\gcloud.cmd`;
  const entry = `${GC}\\lib\\gcloud.py`;
  const files = [script, `${GC}\\platform\\bundledpython\\python.exe`, entry];
  const p = program("gcloud", ["projects", "list"], windows(files));
  assert.equal(p.file, `${GC}\\platform\\bundledpython\\python.exe`);
  assert.deepEqual(p.args, ["-S", entry, "projects", "list"]);
  assert.ok("PYTHONHOME" in (p.env ?? {}) && p.env?.PYTHONHOME === undefined);
  // CLOUDSDK_PYTHON picks the Python, as it does for gcloud.cmd.
  const own = program("gcloud", ["info"], windows([script, entry, "C:\\py\\python.exe"], { CLOUDSDK_PYTHON: "C:\\py\\python.exe" }));
  assert.equal(own.file, "C:\\py\\python.exe");
});

test("on Windows, says clearly when a .cmd's Python can't be found", () => {
  assert.throws(() => program("az", ["version"], windows([`${AZ}\\wbin\\az.cmd`])), (e: CommandError) => e.stderr.includes(`but not ${AZ}\\python.exe`));
  assert.throws(() => program("gcloud", ["info"], windows([`${GC}\\bin\\gcloud.cmd`])), (e: CommandError) => /CLOUDSDK_PYTHON/.test(e.stderr));
  assert.throws(() => program("other", [], windows(["C:\\Windows\\system32\\other.cmd"])), /batch file/);
});

test("a value's named pipe gives it to the first reader only", { skip: process.platform !== "win32" && "Windows named pipes" }, async () => {
  const value = 's3cr€t "quotes" & spaces\nline2';
  const { path } = await servePipe(value);
  assert.match(path, /^\\\\\.\\pipe\\kuriko-[0-9a-f]{32}$/);
  const read = () =>
    new Promise<string>((resolve, reject) => {
      const c = connect(path);
      let got = "";
      c.on("data", (d) => (got += d));
      c.on("end", () => resolve(got));
      c.on("error", reject);
    });
  assert.equal(await read(), value);
  await assert.rejects(read());
});
