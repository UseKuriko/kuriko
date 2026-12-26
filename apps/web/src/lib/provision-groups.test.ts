import { test } from "node:test";
import assert from "node:assert/strict";
import { APIError } from "better-auth/api";
import { GROUPS_LOOKUP_FAILED, readProvisionGroups } from "./provision-groups.ts";

test("keeps only string groups when lookup succeeds", async () => {
  const groups = await readProvisionGroups({
    baseUrl: "https://kuriko.example",
    lookup: async () => ["builders", 42, null, "finance"],
  });
  assert.deepEqual(groups, ["builders", "finance"]);
  assert.deepEqual(
    await readProvisionGroups({ baseUrl: "https://kuriko.example", lookup: async () => null }),
    [],
  );
});

test("redirects to /sign-in with groups_lookup_failed when lookup throws", async () => {
  const boom = new Error("Google group lookup failed (403): forbidden");
  let logged: unknown;
  await assert.rejects(
    () =>
      readProvisionGroups({
        baseUrl: "https://kuriko.example/",
        lookup: async () => {
          throw boom;
        },
        onError: (err) => {
          logged = err;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof APIError);
      assert.equal(err.status, "FOUND");
      assert.equal(err.statusCode, 302);
      assert.equal(new Headers(err.headers).get("location"), `https://kuriko.example/sign-in?error=${GROUPS_LOOKUP_FAILED}`);
      return true;
    },
  );
  assert.equal(logged, boom);
});
