import { test } from "node:test";
import assert from "node:assert/strict";
import { gcpGoogleGroupsIdentity, GROUPS_SCOPE } from "./google-groups.ts";

test("the token reads groups and nothing else, as the web app or the account it acts as", async () => {
  const asked: [string[], string | undefined][] = [];
  const tokenFor = async (scopes: string[], actAs: string | undefined) => (asked.push([scopes, actAs]), "t");
  assert.equal(await gcpGoogleGroupsIdentity({ tokenFor }).token(), "t");
  assert.equal(await gcpGoogleGroupsIdentity({ tokenFor, actAs: "kuriko-web@acme.iam.gserviceaccount.com" }).token(), "t");
  assert.deepEqual(asked, [
    [[GROUPS_SCOPE], undefined],
    [[GROUPS_SCOPE], "kuriko-web@acme.iam.gserviceaccount.com"],
  ]);
  assert.equal(GROUPS_SCOPE, "https://www.googleapis.com/auth/cloud-identity.groups.readonly");
});

test("no token is an error, not an empty one", async () => {
  await assert.rejects(gcpGoogleGroupsIdentity({ tokenFor: async () => null }).token(), /no token/);
});
