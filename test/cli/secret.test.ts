// kuriko secret set against a fake cloud, on each cloud, and policy plan pointing at it for a missing secret.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { awsStateBucket } from "../../apps/cli/src/config.ts";
import { answers, installsRepo, kuriko, show, type Run } from "./harness.ts";
import type { Rule } from "./scenario.ts";

const ran = (r: Run) => `exit ${r.code}\n${r.stdout}\n${r.stderr}\ncalls:\n${r.calls.map(show).join("\n")}`;
const notGit: Rule = { cmd: "git", args: "rev-parse --show-toplevel", exit: 128, stderr: "fatal: not a git repository" };
const azure = answers({
  host: "azure",
  project: "acme",
  region: "uksouth",
  azure: {
    subscription: "00000000-0000-0000-0000-000000000001",
    tenant: "00000000-0000-0000-0000-0000000000aa",
    resourceGroup: "kuriko-acme",
    toolsResourceGroup: "kuriko-acme-tools",
    vault: "acme-kuriko-kv",
    stateAccount: "acmekurikotf",
    adminsName: "kuriko-admins",
    buildersName: "kuriko-builders",
    toolAddressCount: 200,
  },
});
const aws = answers({
  host: "aws",
  project: "kuriko",
  region: "eu-west-2",
  aws: { account: "123456789012", stateBucket: awsStateBucket("kuriko", "123456789012", "eu-west-2"), domains: { web: "kuriko.acme.com", gateway: "kuriko-mcp.acme.com", tools: "acme-tools.com" }, zones: { web: "Z0123ABC", tools: "Z0456DEF" }, trustedOrigins: [] },
});
/** Just enough of an install's main.tf for the CLI to know it's one, and in which cloud. */
const main = (backend: string) => ({ "main.tf": `terraform {\n  backend "${backend}" {}\n}\nmodule "kuriko" {}\n` });

const signedInTo = (account: string): Rule => ({ cmd: "aws", args: "^sts get-caller-identity", stdout: JSON.stringify({ Account: account, Arn: `arn:aws:iam::${account}:user/ops` }) });

test("on Azure, kuriko secret set stores it in Kuriko's own Key Vault, on stdin", async () => {
  const { root } = installsRepo(azure, main("azurerm"));
  const rules: Rule[] = [notGit, { cmd: "az", args: "^account show" }, { cmd: "az", args: "^keyvault secret set --vault-name acme-kuriko-kv --name hubspot-token --file /dev/stdin " }];
  const r = await kuriko(["secret", "set", "hubspot-token", "--dir", "acme"], { cwd: root, rules, stdin: "pat-123" });
  assert.equal(r.code, 0, ran(r));
  assert.deepEqual(r.unanswered, [], ran(r));
  const set = r.calls.find((c) => c.args[1] === "secret")!;
  assert.equal(set.stdin, "pat-123");
  assert.ok(!set.args.includes("pat-123"));
  assert.match(r.stdout, /hubspot-token is stored in Key Vault acme-kuriko-kv/);
});

test("on Azure, a name Key Vault refuses is refused before anything is asked", async () => {
  const { root } = installsRepo(azure, main("azurerm"));
  const r = await kuriko(["secret", "set", "hubspot_token", "--dir", "acme"], { cwd: root, rules: [notGit], stdin: "pat-123" });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stdout + r.stderr, /Key Vault secret's name is letters, digits and -/);
  assert.deepEqual(r.calls.filter((c) => c.cmd === "az"), []);
});

test("on AWS, kuriko secret set makes the secret, or gives an existing one a new value", async () => {
  const { root } = installsRepo(aws, main("s3"));
  const signedIn = signedInTo("123456789012");
  const missing = await kuriko(["secret", "set", "hubspot-token", "--dir", "kuriko"], {
    cwd: root,
    stdin: "pat-123",
    rules: [notGit, signedIn, { cmd: "aws", args: "^secretsmanager describe-secret --secret-id hubspot-token ", exit: 254, stderr: "An error occurred (ResourceNotFoundException)" }, { cmd: "aws", args: "^secretsmanager create-secret --region eu-west-2 --name hubspot-token --secret-string file:///dev/stdin " }],
  });
  assert.equal(missing.code, 0, ran(missing));
  assert.deepEqual(missing.unanswered, [], ran(missing));
  assert.equal(missing.calls.find((c) => c.args[1] === "create-secret")!.stdin, "pat-123");
  const existing = await kuriko(["secret", "set", "hubspot-token", "--dir", "kuriko"], {
    cwd: root,
    stdin: "pat-456",
    rules: [notGit, signedIn, { cmd: "aws", args: "^secretsmanager describe-secret --secret-id hubspot-token ", stdout: JSON.stringify({ Name: "hubspot-token" }) }, { cmd: "aws", args: "^secretsmanager put-secret-value --region eu-west-2 --secret-id hubspot-token --secret-string file:///dev/stdin " }],
  });
  assert.equal(existing.code, 0, ran(existing));
  assert.deepEqual(existing.unanswered, [], ran(existing));
  assert.equal(existing.calls.find((c) => c.args[1] === "put-secret-value")!.stdin, "pat-456");
});

test("on AWS, kuriko secret set stores nothing when aws is signed in to another account", async () => {
  const { root } = installsRepo(aws, main("s3"));
  const r = await kuriko(["secret", "set", "hubspot-token", "--dir", "kuriko"], { cwd: root, rules: [notGit, signedInTo("999999999999")], stdin: "pat-123" });
  assert.equal(r.code, 1, ran(r));
  assert.match(r.stdout + r.stderr, /signed in to account 999999999999, but kuriko is in account 123456789012/);
  assert.deepEqual(r.calls.filter((c) => c.args[0] === "secretsmanager"), [], ran(r));
});

/** policy plan on Google Cloud, with a data source whose secret isn't stored yet. */
async function planMissing(secret: string) {
  const a = answers();
  const { root, dir } = installsRepo(a, main("gcs"));
  writeFileSync(join(dir, "policy.yaml"), `connectors:\n  crm:\n    name: CRM\n    kind: api\n    base_url: https://api.crm.example\n    secret: ${secret}\n    resources:\n      deals: /deals\n`);
  const rules: Rule[] = [
    notGit,
    { cmd: "gcloud", args: "^auth (application-default )?print-access-token$", stdout: "ya29.fake\n" },
    { cmd: "terraform", args: "^state list$", stdout: "module.kuriko.google_cloud_run_v2_job.migrate\n" },
    { cmd: "gcloud", args: `^secrets describe ${secret} --project=${a.project} `, exit: 1, stderr: "ERROR: NOT_FOUND" },
  ];
  const r = await kuriko(["policy", "plan", "--dir", a.project], { cwd: root, rules });
  assert.equal(r.code, 1, ran(r));
  return { project: a.project, output: r.stdout + r.stderr };
}

test("policy plan says to store a missing secret with kuriko secret set, which works on any OS", async () => {
  const { project, output } = await planMissing("hubspot-token");
  assert.match(output, new RegExp(`kuriko secret set hubspot-token --dir ${project}`));
  assert.doesNotMatch(output, /read -s/);
});

test("policy plan doesn't suggest kuriko secret set for a name it refuses", async () => {
  const { output } = await planMissing("kuriko-connector-crm");
  assert.match(output, /gcloud secrets create kuriko-connector-crm /);
  assert.doesNotMatch(output, /kuriko secret set/);
});
