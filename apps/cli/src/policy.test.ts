import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { policy, readPolicyFile, renderPolicyFile, secretsSetting } from "./policy.ts";
import { installsRoot, listInstallDirs } from "./installs.ts";

test("a new install's policy file gives its two groups their roles, and nothing else", () => {
  const text = renderPolicyFile({ project: "acme-1", adminsGroup: "kuriko-admins@acme.com", buildersGroup: "kuriko-builders@acme.com" });
  assert.deepEqual(readPolicyFile(text, "acme-1"), {
    roles: [
      { group: "kuriko-admins@acme.com", role: "Admin" },
      { group: "kuriko-builders@acme.com", role: "Builder" },
    ],
    connectors: [],
    grants: [],
    clients: ["claude", "claude-code"],
    reviews: "off", // new installs start without reviews; a file without the setting still means org-wide
    analytics: "people",
    usageReport: "on",
  });
});

test("the clients chosen at install are on in the file; every other known app is there, commented out", () => {
  const text = renderPolicyFile({ project: "acme-1", adminsGroup: "a@acme.com", buildersGroup: "b@acme.com", clients: ["claude-code", "codex"] });
  assert.deepEqual(readPolicyFile(text, "acme-1").clients, ["claude-code", "codex"]);
  assert.match(text, /^  - claude-code /m);
  assert.match(text, /^  # - cursor /m);
  // Uncommenting one is all it takes to allow it.
  assert.deepEqual(readPolicyFile(text.replace("  # - cursor", "  - cursor"), "acme-1").clients, ["claude-code", "codex", "cursor"]);
  // Choosing none still leaves a valid file, with every app listed to turn on.
  const none = renderPolicyFile({ project: "acme-1", adminsGroup: "a@acme.com", buildersGroup: "b@acme.com", clients: [] });
  assert.deepEqual(readPolicyFile(none, "acme-1").clients, []);
  assert.match(none, /^  # - claude-code /m);
  // Builders that can't connect yet are listed with why, and stay commented out even if chosen.
  assert.match(text, /^  # - replit .*not yet: /m);
  const pushy = renderPolicyFile({ project: "acme-1", adminsGroup: "a@acme.com", buildersGroup: "b@acme.com", clients: ["replit"] });
  assert.deepEqual(readPolicyFile(pushy, "acme-1").clients, []);
});

test("secrets are named in the file and resolved in the install's project", () => {
  const s = readPolicyFile("connectors:\n  crm:\n    name: CRM\n    kind: api\n    base_url: https://api.crm.example\n    secret: kuriko-connector-crm\n    resources:\n      interviews: /interviews\n", "acme-1");
  assert.equal(s.connectors[0]!.secretRef, "projects/acme-1/secrets/kuriko-connector-crm");
});

test("broken YAML and repeated keys are explained, not thrown as parser internals", () => {
  assert.throws(() => readPolicyFile("roles:\n  a@b.c: Admin\n  a@b.c: Builder\n", "p"), /isn't valid YAML/);
  assert.throws(() => readPolicyFile("roles: [unclosed", "p"), /isn't valid YAML/);
});

// Only where the installs repo is next to this checkout (not in CI): skipped, visibly, elsewhere,
// rather than passing having checked nothing.
const installs = installsRoot();
test("the installs repo's policy files are valid", { skip: !installs && "no installs repo next to this checkout" }, () => {
  // Every install's, so one that's added (or a folder that's gone) can't leave this checking nothing.
  const files = listInstallDirs(installs!, installs!).map((d) => join(d, "policy.yaml")).filter((f) => existsSync(f));
  assert.ok(files.length > 0, `no install in ${installs} has a policy.yaml`);
  for (const f of files) assert.doesNotThrow(() => readPolicyFile(readFileSync(f, "utf8"), basename(dirname(f))), f);
});

test("the module setting for secret access: own project by name, others in full, no repeats, in order", () => {
  assert.equal(secretsSetting([], "acme-1"), "data_source_secrets = []");
  assert.equal(
    secretsSetting(["projects/data-prod/secrets/snowflake-key", "projects/acme-1/secrets/hubspot-token", "projects/acme-1/secrets/hubspot-token", "projects/acme-1/secrets/crm"], "acme-1"),
    'data_source_secrets = ["crm", "hubspot-token", "projects/data-prod/secrets/snowflake-key"]',
  );
});

test("policy with --project says what's wrong before touching the cloud", async () => {
  const bad = (o: Parameters<typeof policy>[1], re: RegExp) => assert.rejects(() => policy("plan", o), re);
  await bad({ project: "acme-1", dir: "acme-1" }, /--project or by --dir, not both/);
  await bad({ region: "europe-west2" }, /--region and --file go with --project/);
  await bad({ file: "policy.yaml" }, /--region and --file go with --project/);
  await bad({ project: "Not A Project" }, /Say which Google Cloud project/);
  await bad({ project: "acme-kuriko", region: "mars" }, /isn't a region/);
  await bad({ project: "acme-kuriko", file: "/nonexistent/policy.yaml" }, /no policy file at/);
});
