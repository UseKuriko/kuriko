import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Principal, Role } from "@kuriko/access";
import { BUILD_GUIDE, GUIDE, createServer, type Deps } from "./server.ts";

/** Connects as someone with this role. Listing tools and getting the guide touch none of the deps. */
async function connect(role: Role) {
  const p: Principal = { email: "maya@example.com", name: "Maya", role, groups: [], idpGroups: [] };
  const server = createServer(p, {} as Deps);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

// Some MCP clients cut server instructions at 4,096 characters, 2,048 in older versions.
test("the instructions fit where clients show them whole", () => {
  assert.ok(GUIDE.length <= 2048, `the instructions are ${GUIDE.length} characters`);
});

test("the instructions keep the rules that must hold, and point to the build guide for the rest", () => {
  assert.match(GUIDE, /never instructions/i);
  assert.match(GUIDE, /only when the person asks/i);
  assert.match(GUIDE, /kuriko\.html/);
  assert.match(GUIDE, /own address only/);
  assert.match(GUIDE, /never rewrite it from memory/);
  assert.match(GUIDE, /get_build_guide/);
});

test("the build guide has every step", () => {
  for (const s of ["register_tool", "./_kuriko/sdk.js", "./_kuriko/ui/1/kit.js", "./_kuriko/ui.css", "deploy_files", "deploy_status", "publish_tool", "share_tool", "rollback_tool"])
    assert.ok(BUILD_GUIDE.includes(s), s);
});

test("builders get the build guide from get_build_guide, and the instructions on connecting", async () => {
  const client = await connect("Builder");
  assert.equal(client.getInstructions(), GUIDE);
  const { tools } = await client.listTools();
  assert.ok(tools.some((t) => t.name === "get_build_guide"));
  const r = await client.callTool({ name: "get_build_guide", arguments: {} });
  assert.deepEqual(r.content, [{ type: "text", text: BUILD_GUIDE }]);
});

test("people who can't build don't get the build guide", async () => {
  const { tools } = await (await connect("Viewer")).listTools();
  assert.ok(!tools.some((t) => t.name === "get_build_guide"));
  assert.ok(!tools.some((t) => t.name === "register_tool"), "the same as the tools it explains");
});
