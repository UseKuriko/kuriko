import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventRefusedError, type CloudAdapter, type DeployEvents } from "@kuriko/adapter-core";
import type { Sql } from "@kuriko/db";
import { createApi } from "./api.ts";

/** The gateway's /hooks, with the cloud's own check standing in. Nothing here reaches the database. */
async function hooks(events: DeployEvents | undefined, run: (post: (path: string) => Promise<number>) => Promise<void>) {
  const { hook } = createApi({
    sql: (() => assert.fail("no database")) as unknown as Sql,
    cloud: { events } as CloudAdapter,
    verifyPass: (async () => assert.fail("no pass")) as never,
    publicUrl: "https://gw.example",
    log: () => {},
  });
  const server = createServer((req, res) => void hook(req, res, req.url!).catch(() => res.writeHead(500).end()));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  try {
    await run(async (path) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: "Bearer x" }, body: "{}" })).status);
  } finally {
    server.close();
  }
}

test("a cloud without deploy events has no hooks", async () => {
  await hooks(undefined, async (post) => assert.equal(await post("/hooks/cloud-build"), 404));
});

test("the cloud decides whether a call is its own, addressed to this gateway's hooks", async () => {
  const seen: { path: string; authorization?: string; audience: string }[] = [];
  const events: DeployEvents = {
    async read(c) {
      seen.push({ path: c.path, authorization: c.authorization, audience: c.audience });
      if (c.path === "/hooks/refused") throw new EventRefusedError("not ours");
      if (c.path === "/hooks/broken") throw new Error("Google's certificates didn't load");
      return null;
    },
  };
  await hooks(events, async (post) => {
    assert.equal(await post("/hooks/refused"), 401);
    assert.equal(await post("/hooks/broken"), 500, "an outage is retried, not taken as a refusal");
    assert.equal(await post("/hooks/cloud-build"), 204, "nothing of ours to move on");
  });
  assert.deepEqual(seen[0], { path: "/hooks/refused", authorization: "Bearer x", audience: "https://gw.example/hooks" });
});
