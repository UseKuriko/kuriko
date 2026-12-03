// deploy_tool's upload commands: the POSIX one as before, and one for Windows PowerShell (#23).
import { test } from "node:test";
import assert from "node:assert/strict";
import { uploadCommands } from "./deploys.ts";

const url = "https://storage.example/upload/t-1.tgz?X-Goog-Signature=ab%2Fc&X-Goog-Expires=900";

test("both commands upload to the whole URL, & and all", () => {
  const { command, powershell } = uploadCommands("d-1", url);
  for (const c of [command, powershell]) assert.ok(c.includes(`'${url}'`), c);
});

test("both leave out dependencies, git history and secrets", () => {
  const { command, powershell } = uploadCommands("d-1", url);
  for (const c of [command, powershell]) for (const e of ["node_modules", ".git", ".next", ".env*"]) assert.ok(c.includes(`--exclude='${e}'`), `${e} in ${c}`);
});

test("the PowerShell command works in Windows PowerShell 5.1", () => {
  const { powershell } = uploadCommands("d-1", url);
  assert.doesNotMatch(powershell, /&&/); // PowerShell 7+ only
  assert.doesNotMatch(powershell, /(^|[\s;{])curl\s/); // curl is Invoke-WebRequest there
  assert.match(powershell, /tar\.exe /);
  assert.doesNotMatch(powershell, /COPYFILE_DISABLE/);
});
