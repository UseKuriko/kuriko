import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGroupsSource, googleGroupsToken, readsGoogleGroups, thisJobRun } from "./cloud.ts";

test("where people sign in is separate from where Kuriko runs: groups in the token work on any cloud", () => {
  for (const cloud of ["gcp", "azure", null]) assert.doesNotThrow(() => checkGroupsSource("token", cloud));
});

test("Google Workspace's groups need a cloud that can read them, and say so at start", () => {
  assert.doesNotThrow(() => checkGroupsSource("google-workspace", "gcp"));
  assert.throws(() => checkGroupsSource("google-workspace", "azure"), /KURIKO_IDP_GROUPS_SOURCE=google-workspace needs a cloud that can read Google Workspace's groups \(gcp\), but KURIKO_CLOUD is "azure"/);
  assert.throws(() => checkGroupsSource("google-workspace", null), /KURIKO_CLOUD is unset/);
  for (const name of ["toString", "__proto__", "constructor", ""]) assert.equal(readsGoogleGroups(name), false, name);
});

test("a cloud that can't read groups gives no token", async () => {
  await assert.rejects(googleGroupsToken("azure"), /Kuriko on azure can't read Google Workspace's groups/);
});

test("policy apply runs only where the job can say who started it", async () => {
  await assert.rejects(thisJobRun("local"), /policy apply runs only in a cloud install \(gcp, azure\)/);
  await assert.rejects(thisJobRun("__proto__"), /policy apply runs only/);
});
