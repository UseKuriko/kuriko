import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { passwordInUrl, ownerDatabaseUrl } from "./config.ts";
import { KURIKO_SECRETS, dbPasswordCommand, isInstanceName, ownerSecretBlocked } from "./secrets.ts";

const where = { project: "acme-kuriko", region: "europe-west2", dbInstanceName: "kuriko" };

test("the secrets made are the ones the module reads by name", () => {
  const tf = readFileSync(new URL("../../../infra/terraform/gcp/main.tf", import.meta.url), "utf8");
  const read = [...tf.matchAll(/data "google_secret_manager_secret" "(?:database_url|auth_secret|gateway_database_url|web_database_url)" \{\s*secret_id\s*=\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.equal(read.length, 4);
  assert.deepEqual(KURIKO_SECRETS.map((s) => s.name).sort(), read);
});

test("Cloud SQL instance names", () => {
  for (const ok of ["kuriko", "kuriko-1", "acme-kuriko-prod"]) assert.ok(isInstanceName(ok), ok);
  for (const bad of ["", "Kuriko", "1kuriko", "kuriko_1", "kuriko.1", "a".repeat(98)]) assert.equal(isInstanceName(bad), false, bad);
});

test("an owner secret isn't made for a database that already has a password", () => {
  assert.equal(ownerSecretBlocked(where, false, []), null, "no database yet: fine");
  assert.equal(ownerSecretBlocked(where, true, ["kuriko"]), null, "the secret is there: nothing to make");
  assert.equal(ownerSecretBlocked(where, false, ["other"]), null, "a different instance in the project");
  assert.match(ownerSecretBlocked(where, false, ["kuriko"]) ?? "", /already exists, but kuriko-database-url doesn't/);
});

test("the password command reads the secret by name and yields the password the URL holds", () => {
  const cmd = dbPasswordCommand("acme-kuriko");
  assert.match(cmd, /--secret=kuriko-database-url --project=acme-kuriko/);
  const password = "a".repeat(40);
  const url = ownerDatabaseUrl(where, password);
  // Run the same sed the command uses, on the URL, in place of gcloud.
  const sed = /\| (sed -E .+)\)"$/.exec(cmd)![1]!;
  const out = execFileSync("sh", ["-c", `printf '%s' "$URL" | ${sed}`], { env: { ...process.env, URL: url }, encoding: "utf8" });
  assert.equal(out.trim(), password);
  assert.equal(out.trim(), passwordInUrl(url), "the same answer as the CLI's own reading of it");
});
