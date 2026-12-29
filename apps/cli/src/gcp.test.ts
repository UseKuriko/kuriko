import { test } from "node:test";
import assert from "node:assert/strict";
import { CommandError } from "./exec.ts";
import { datasetAccess, groupMembership, groupStatus, isBillingQuota } from "./gcp.ts";

test("Google's 'billing quota exceeded' is recognised (as gcloud printed it in a real install), other failures aren't", () => {
  const real = `ERROR: (gcloud.billing.projects.link) FAILED_PRECONDITION: Precondition check failed.
- '@type': type.googleapis.com/google.rpc.QuotaFailure
  violations:
  - description: 'Cloud billing quota exceeded: https://support.google.com/code/contact/billing_quota_increase'`;
  assert.equal(isBillingQuota(new CommandError("gcloud billing", 1, real)), true);
  assert.equal(isBillingQuota(new CommandError("gcloud billing", 1, "ERROR: PERMISSION_DENIED: The caller does not have permission")), false);
  assert.equal(isBillingQuota(new Error("Cloud billing quota exceeded")), false); // only gcloud's own failures
});

test("datasetAccess follows groupByEmail, group IAM members, and project IAM groups", async () => {
  const gw = "kuriko-gateway@install-proj.iam.gserviceaccount.com";
  const checked: [string, string, string][] = [];
  const inGroup = (expected: Record<string, "member" | "not-member" | "unknown">) =>
    async (quotaProject: string, group: string, email: string) => {
      checked.push([quotaProject, group, email]);
      return expected[group] ?? "not-member";
    };

  // groupByEmail on the dataset, cross-project quota billed to the install project.
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      quotaProject: "install-proj",
      dataset: async () => ({ status: 200, body: { access: [{ role: "READER", groupByEmail: "Data-Readers@Acme.com" }] } }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: inGroup({ "data-readers@acme.com": "member" }),
    }),
    "readable",
  );
  assert.deepEqual(checked, [["install-proj", "data-readers@acme.com", gw]]);

  // iamMember group: on the dataset.
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [{ role: "roles/bigquery.dataViewer", iamMember: "group:bq@acme.com" }] } }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: inGroup({ "bq@acme.com": "member" }),
    }),
    "readable",
  );

  // group: on project IAM (unconditional).
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [] } }),
      projectIam: async () => ({
        bindings: [
          { role: "roles/bigquery.dataViewer", members: ["group:cond@acme.com"], condition: { expression: "true" } },
          { role: "roles/viewer", members: ["group:viewers@acme.com"] },
        ],
      }),
      inGroup: inGroup({ "cond@acme.com": "member", "viewers@acme.com": "member" }),
    }),
    "readable",
  );

  // When a group can't be checked (e.g. 403), report unknown unless another group grants access.
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [{ role: "READER", groupByEmail: "secret@acme.com" }] } }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: inGroup({ "secret@acme.com": "unknown" }),
    }),
    "unknown",
  );
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({
        status: 200,
        body: { access: [{ role: "READER", groupByEmail: "secret@acme.com" }, { role: "READER", groupByEmail: "ok@acme.com" }] },
      }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: inGroup({ "secret@acme.com": "unknown", "ok@acme.com": "member" }),
    }),
    "readable",
  );

  // Non-matching group across dataset and project IAM stays not-readable (and deduplicates).
  checked.length = 0;
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [{ role: "READER", groupByEmail: "Other@acme.com" }] } }),
      projectIam: async () => ({ bindings: [{ role: "roles/viewer", members: ["group:other@acme.com"] }] }),
      inGroup: inGroup({ "other@acme.com": "not-member" }),
    }),
    "not-readable",
  );
  assert.deepEqual(checked, [["data-proj", "other@acme.com", gw]]);

  // Direct match skips Cloud Identity lookups completely.
  checked.length = 0;
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({
        status: 200,
        body: { access: [{ role: "READER", userByEmail: gw.toUpperCase() }, { role: "READER", groupByEmail: "skip@acme.com" }] },
      }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: inGroup({}),
    }),
    "readable",
  );
  assert.deepEqual(checked, []);

  // Conditional-only group does not trigger a lookup or grant access.
  checked.length = 0;
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [] } }),
      projectIam: async () => ({ bindings: [{ role: "roles/viewer", members: ["group:cond@acme.com"], condition: { expression: "true" } }] }),
      inGroup: inGroup({ "cond@acme.com": "member" }),
    }),
    "not-readable",
  );
  assert.deepEqual(checked, []);

  // A thrown Cloud Identity error falls back to unknown instead of crashing policy plan.
  assert.equal(
    await datasetAccess("data-proj", "analytics", gw, {
      dataset: async () => ({ status: 200, body: { access: [{ role: "READER", groupByEmail: "boom@acme.com" }] } }),
      projectIam: async () => ({ bindings: [] }),
      inGroup: async () => {
        throw new Error("Cloud Identity disabled");
      },
    }),
    "unknown",
  );
});

test("groupMembership paginates transitive memberships and treats missing/denied responses as unknown", async () => {
  const gw = "kuriko-gateway@install-proj.iam.gserviceaccount.com";
  const pages: (string | undefined)[] = [];
  const fakeRead = async <T>(_project: string, path: string, params: Record<string, string>): Promise<T | null> => {
    if (path === "groups:lookup") return { name: "groups/123" } as T;
    pages.push(params.pageToken);
    if (!params.pageToken) {
      return { memberships: [{ preferredMemberKey: [{ id: "alice@acme.com" }] }], nextPageToken: "p2" } as T;
    }
    return { memberships: [{ preferredMemberKey: [{ id: gw.toUpperCase() }] }] } as T;
  };
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, fakeRead), "member");
  assert.deepEqual(pages, [undefined, "p2"]);

  assert.equal(await groupMembership("install-proj", "missing@acme.com", gw, async () => null), "unknown");
  assert.equal(
    await groupMembership("install-proj", "hidden@acme.com", gw, async <T>(_p: string, path: string) =>
      (path === "groups:lookup" ? { name: "groups/456" } : null) as T | null),
    "unknown",
  );
  assert.equal(
    await groupMembership("install-proj", "empty@acme.com", gw, async <T>(_p: string, path: string) =>
      (path === "groups:lookup" ? { name: "groups/789" } : { memberships: [] }) as T | null),
    "not-member",
  );
});

test("groupMembership and groupStatus fall back to direct memberships when transitive search is unavailable", async () => {
  const gw = "kuriko-gateway@install-proj.iam.gserviceaccount.com";
  const makeRead = (listPages: Record<string, { memberships?: { preferredMemberKey?: { id?: string }; type?: string }[]; nextPageToken?: string } | null>) => {
    const calls: { path: string; params: Record<string, string> }[] = [];
    const read = async <T>(_project: string, path: string, params: Record<string, string>): Promise<T | null> => {
      calls.push({ path, params });
      if (path === "groups:lookup") return { name: "groups/123" } as T;
      if (path.endsWith(":searchTransitiveMemberships")) return null;
      if (path.endsWith("/memberships")) return (listPages[params.pageToken ?? ""] ?? null) as T | null;
      return null;
    };
    return { calls, read };
  };

  // Direct member found on page 2, even when page 1 contains a nested group.
  const direct = makeRead({
    "": { memberships: [{ preferredMemberKey: { id: "nested@acme.com" }, type: "GROUP" }], nextPageToken: "p2" },
    p2: { memberships: [{ preferredMemberKey: { id: gw.toUpperCase() }, type: "SERVICE_ACCOUNT" }] },
  });
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, direct.read), "member");
  assert.deepEqual(direct.calls.map((c) => [c.path, c.params]), [
    ["groups:lookup", { "groupKey.id": "data@acme.com" }],
    ["groups/123/memberships:searchTransitiveMemberships", { pageSize: "500" }],
    ["groups/123/memberships", { view: "FULL", pageSize: "500" }],
    ["groups/123/memberships", { view: "FULL", pageSize: "500", pageToken: "p2" }],
  ]);

  // groupStatus reuses the same fallback for direct members.
  const directStatus = makeRead({
    "": { memberships: [{ preferredMemberKey: { id: "admin@acme.com" }, type: "USER" }] },
  });
  assert.deepEqual(await groupStatus("install-proj", "admins@acme.com", "admin@acme.com", directStatus.read), { exists: true, isMember: true });

  // Not found directly and a nested group exists -> unknown (cannot tell without transitive search).
  const nested = makeRead({
    "": { memberships: [{ preferredMemberKey: { id: "nested@acme.com" }, type: "GROUP" }] },
  });
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, nested.read), "unknown");

  // Not found directly and no nested groups -> not-member.
  const flat = makeRead({
    "": { memberships: [{ preferredMemberKey: { id: "alice@acme.com" }, type: "USER" }] },
  });
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, flat.read), "not-member");

  // Direct list also denied -> unknown.
  const denied = makeRead({ "": null });
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, denied.read), "unknown");

  // Transitive search denied on page 2 falls back to direct list.
  const p2Denied = async <T>(_p: string, path: string, params: Record<string, string>): Promise<T | null> => {
    if (path === "groups:lookup") return { name: "groups/123" } as T;
    if (path.endsWith(":searchTransitiveMemberships")) {
      return (params.pageToken ? null : { memberships: [], nextPageToken: "t2" }) as T | null;
    }
    if (path.endsWith("/memberships")) {
      return { memberships: [{ preferredMemberKey: { id: gw }, type: "SERVICE_ACCOUNT" }] } as T;
    }
    return null;
  };
  assert.equal(await groupMembership("install-proj", "data@acme.com", gw, p2Denied), "member");
});
