// Stands in for gcloud, az, aws, terraform, git and docker when the CLI's tests run it (see harness.ts): each
// call is written down and answered from the test's scenario (scenario.ts). A call no rule answers
// fails loudly (exit 97), so a test never passes because the CLI quietly skipped or guessed something.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answer } from "./scenario.ts";

const [cmd, ...args] = process.argv.slice(2) as [string, ...string[]];
let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // No stdin (the CLI passes none unless it sends a secret).
}
const r = answer({ cmd, args, stdin, cwd: process.cwd() });
if (!r) {
  process.stderr.write(`fake-cloud: no answer for: ${cmd} ${args.join(" ")}\n`);
  process.exit(97);
}
for (const [path, content] of Object.entries(r.writes ?? {})) writeFileSync(join(process.cwd(), path), content);
if (r.stdout) process.stdout.write(r.stdout);
if (r.stderr) process.stderr.write(r.stderr);
process.exit(r.exit ?? 0);
