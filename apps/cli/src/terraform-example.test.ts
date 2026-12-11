import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
const parts = (v: string) => v.split(".").map(Number);

// The example is what a team copies, so its pin has to be a release that has the module it uses, and
// can't be left behind when the CLI moves on to a newer one (rule 6: CLI, images and module are one version).
test("the Terraform-only example pins the module to a release no older than the CLI", () => {
  const main = read("infra/terraform/gcp/examples/terraform-only/main.tf");
  const pin = /github\.com\/UseKuriko\/kuriko\/\/infra\/terraform\/gcp\?ref=v(\d+\.\d+\.\d+)"/.exec(main);
  assert.ok(pin, "the example's module source must be github.com/UseKuriko/kuriko//infra/terraform/gcp?ref=vX.Y.Z");
  const version = (JSON.parse(read("apps/cli/package.json")) as { version: string }).version;
  // A canary (0.18.0-canary.1) previews a release that isn't out yet, so the example can't pin it:
  // it keeps the last release until that one ships.
  if (version.includes("-")) return;
  const [p, c] = [parts(pin[1]!), parts(version)];
  const older = p[0]! < c[0]! || (p[0] === c[0] && (p[1]! < c[1]! || (p[1] === c[1] && p[2]! < c[2]!)));
  assert.ok(!older, `the example pins v${pin[1]} but the CLI is ${version}: update the example's ref and its comment`);
});

test("the example only uses settings the module has", () => {
  const vars = read("infra/terraform/gcp/variables.tf");
  const main = read("infra/terraform/gcp/examples/terraform-only/main.tf");
  const block = /module "kuriko" \{([\s\S]*?)\n\}/.exec(main)![1]!;
  for (const [, name] of block.matchAll(/^\s{2}([a-z_]+)\s*=/gm)) {
    if (name === "source") continue;
    assert.match(vars, new RegExp(`variable "${name}"`), `the module has no setting ${name}`);
  }
});
