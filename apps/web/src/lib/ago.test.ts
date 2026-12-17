import { test } from "node:test";
import assert from "node:assert/strict";
import { ago } from "./ago.ts";

test("times read as people say them", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const at = (seconds: number) => new Date(now - seconds * 1000).toISOString();
  assert.equal(ago(at(20), now), "just now");
  assert.equal(ago(at(60), now), "1 minute ago");
  assert.equal(ago(at(3 * 3600), now), "3 hours ago");
  assert.equal(ago(at(26 * 3600), now), "yesterday");
  assert.equal(ago(at(3 * 86400), now), "3 days ago");
  assert.equal(ago(at(15 * 86400), now), "2 weeks ago");
  assert.equal(ago(at(65 * 86400), now), "2 months ago");
  assert.equal(ago(at(-30), now), "just now", "a clock a little ahead isn't the future");
});
