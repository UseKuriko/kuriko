import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "./migrate.ts";

test("migrate asks for a project and a region before touching the cloud", async () => {
  await assert.rejects(() => migrate({}), /Say which Google Cloud project/);
  await assert.rejects(() => migrate({ project: "Not A Project" }), /Say which Google Cloud project/);
  await assert.rejects(() => migrate({ project: "acme-kuriko", region: "mars" }), /isn't a region/);
});
