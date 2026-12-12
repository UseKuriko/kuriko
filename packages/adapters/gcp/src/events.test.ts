import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { EventRefusedError } from "@kuriko/adapter-core";
import { GcpDeployEvents } from "./events.ts";

const ACCOUNT = "kuriko-events@acme.iam.gserviceaccount.com";
const AUDIENCE = "https://kuriko-gateway-123.europe-west2.run.app/hooks";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const certs = async () => ({ k1: publicKey.export({ type: "spki", format: "pem" }).toString() });
const events = new GcpDeployEvents({ account: ACCOUNT, certs });

const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function token(claims: Record<string, unknown> = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: "https://accounts.google.com", aud: AUDIENCE, email: ACCOUNT, email_verified: true, sub: "1", iat: now, exp: now + 300, ...claims };
  const signing = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64(body)}`;
  return `${signing}.${sign("sha256", Buffer.from(signing), key).toString("base64url")}`;
}
const push = (data: unknown) => ({ message: { data: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)).toString("base64") } });
const call = (o: { path?: string; authorization?: string; body?: unknown } = {}) => {
  let read = false;
  return {
    get bodyRead() {
      return read;
    },
    path: o.path ?? "/hooks/cloud-build",
    authorization: "authorization" in o ? o.authorization : `Bearer ${token()}`,
    audience: AUDIENCE,
    body: async () => ((read = true), o.body ?? push({ id: "b-1" })),
  };
};

test("Pub/Sub's push, signed by Google as the events account, says which build or upload", async () => {
  assert.deepEqual(await events.read(call()), { build: "b-1" });
  assert.deepEqual(await events.read(call({ path: "/hooks/source", body: push({ name: "sources/t-1/abc.tgz" }) })), { source: "sources/t-1/abc.tgz" });
});

test("anything not signed by Google, for this gateway's hooks, as the events account is refused before the body is read", async () => {
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const refused: [string, string | undefined][] = [
    ["no header", undefined],
    ["not a bearer token", `Basic ${token()}`],
    ["another key", `Bearer ${token({}, other)}`],
    ["another audience", `Bearer ${token({ aud: "https://kuriko-gateway-123.europe-west2.run.app/api" })}`],
    ["another issuer", `Bearer ${token({ iss: "https://evil.example" })}`],
    ["another account", `Bearer ${token({ email: "someone@acme.iam.gserviceaccount.com" })}`],
    ["an unverified email", `Bearer ${token({ email_verified: false })}`],
    ["expired", `Bearer ${token({ iat: 1_000_000, exp: 1_000_300 })}`],
  ];
  for (const [why, authorization] of refused) {
    const c = call({ authorization });
    await assert.rejects(events.read(c), EventRefusedError, why);
    assert.equal(c.bodyRead, false, why);
  }
});

test("calls about something else, or that can't be read, are answered with nothing to do", async () => {
  assert.equal(await events.read(call({ path: "/hooks/other" })), null);
  assert.equal(await events.read(call({ body: push("not json") })), null);
  assert.equal(await events.read(call({ body: push({ id: 7 }) })), null);
  assert.equal(await events.read(call({ body: {} })), null);
});
