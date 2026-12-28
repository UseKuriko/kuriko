import { test } from "node:test";
import assert from "node:assert/strict";
import { apiConfig, bindParams, describeApiResource, fillRow, mapFields, place, pick, resolvePath, unsafeUrl, within, type ApiConfig } from "./api-source.ts";
import { fileConnector, parsePolicy } from "./policy-file.ts";

const ref = (name: string) => `projects/acme-1/secrets/${name}`;
const parse = (c: Record<string, unknown>, access: unknown[] = []) => parsePolicy({ connectors: { src: { name: "Source", kind: "api", ...c } }, access }, ref);

const hubspot = {
  base_url: "https://api.hubapi.com/",
  secret: "hubspot-token",
  resources: {
    contacts: { path: "/crm/v3/objects/contacts?limit=100", rows: "results", next: { cursor: "paging.next.after", param: "after" } },
    owners: "/crm/v3/owners",
  },
};

test("an api source: base_url, a named secret, and the path, rows and paging of each resource; read-only", () => {
  const [c] = parse(hubspot).connectors;
  assert.equal(c!.mode, "service");
  assert.equal(c!.secretRef, "projects/acme-1/secrets/hubspot-token");
  assert.deepEqual(c!.config, {
    base_url: "https://api.hubapi.com",
    resources: {
      contacts: { path: "/crm/v3/objects/contacts?limit=100", rows: "results", next: { cursor: "paging.next.after", param: "after" } },
      owners: { path: "/crm/v3/owners" },
    },
  });
  // Grants name its resources, and row rules can use any field.
  parse(hubspot, [{ group: "everyone", connector: "src", resources: ["contacts"], access: "read", rows: { "properties.hs_owner": "$me" } }]);
  assert.throws(() => parse(hubspot, [{ group: "everyone", connector: "src", resources: ["deals"], access: "read" }]), /has no resource "deals"/);
  assert.throws(() => parse(hubspot, [{ group: "everyone", connector: "src", resources: ["contacts"], access: "write" }]), /read-only/);
});

test("a GraphQL API: POST with a body, the cursor sent back in the body, and a has-more flag", () => {
  const [c] = parse({
    base_url: "https://api.linear.app",
    secret: "linear-key",
    auth: "header Authorization",
    resources: {
      issues: {
        path: "/graphql", method: "post", body: { query: "query($after: String) { issues(after: $after) { nodes { id } pageInfo { hasNextPage endCursor } } }" },
        rows: "data.issues.nodes", next: { cursor: "data.issues.pageInfo.endCursor", body: "variables.after", more: "data.issues.pageInfo.hasNextPage" },
      },
    },
  }).connectors;
  assert.equal(c!.config.auth, "header Authorization");
  assert.deepEqual((c!.config.resources as Record<string, { method: string; next: unknown }>).issues!.method, "POST");
});

test("the credential can only go to a public https host, and only under base_url", () => {
  for (const [url, why] of [
    ["http://api.example.com", /https/],
    ["https://169.254.169.254", /IP address/],
    ["https://[::1]", /IP address/],
    ["https://metadata.google.internal", /public hostname/],
    ["https://localhost", /public hostname/],
    ["https://user:pw@api.example.com", /user or password/],
    ["https://api.example.com?key=1", /\? or #/],
  ] as const)
    assert.throws(() => parse({ ...hubspot, base_url: url }), why, url);
  for (const path of ["crm/x", "//evil.com/x", "/../admin", "/a/%2e%2e/b", "/a b", "/x#y"])
    assert.throws(() => parse({ ...hubspot, resources: { x: { path } } }), /path should be/, path);
  assert.equal(resolvePath("https://api.example.com/v2", "/items")?.toString(), "https://api.example.com/v2/items");
  assert.ok(within("https://api.example.com/v2", new URL("https://api.example.com/v2/items?page=2")));
  assert.ok(!within("https://api.example.com/v2", new URL("https://api.example.com/v20/items")));
  assert.ok(!within("https://api.example.com/v2", new URL("https://evil.example.com/v2/items")));
  assert.ok(!within("https://api.example.com", new URL("http://api.example.com/items")));
  assert.equal(unsafeUrl("https://api.hubapi.com"), null);
});

test("credentials never go in the file: not in headers, not as the secret's name", () => {
  assert.throws(() => parse({ ...hubspot, headers: { "X-Api-Key": "abc" } }), /carries a credential/);
  assert.throws(() => parse({ ...hubspot, headers: { Authorization: "Bearer x" } }), /Kuriko sets Authorization itself/);
  assert.throws(() => parse({ ...hubspot, headers: { "X-Custom": "Zk3mQ9vX2pL8rT5wY7nB4cH6jD1sF0gA" } }), /carries a credential/);
  assert.throws(() => parse({ ...hubspot, secret: "sk-live0123456789" }), /looks like a credential itself/);
  assert.throws(() => parse({ ...hubspot, secret: undefined }), /API key or token/);
  assert.deepEqual(parse({ ...hubspot, headers: { "HubSpot-Version": "2026-01", Accept: "application/json" } }).connectors[0]!.config.headers, {
    "HubSpot-Version": "2026-01", Accept: "application/json",
  });
});

test("paging is one of a few described forms; each problem says how to fix it", () => {
  const next = (n: unknown, extra: Record<string, unknown> = {}) => parse({ ...hubspot, resources: { x: { path: "/x", next: n, ...extra } } });
  next("link");
  next({ url: "links.next" });
  next({ page: "page", start: 0 });
  next({ offset: "offset" });
  assert.throws(() => next({ cursor: "next" }), /param \(a query parameter\) or body/);
  assert.throws(() => next({ cursor: "next", body: "after" }), /body needs method: POST/);
  assert.throws(() => next("pages"), /should be link/);
  assert.throws(() => next({ page: "page", start: -1 }), /start/);
  assert.throws(() => parse({ ...hubspot, resources: { x: { path: "/x", body: { q: 1 } } } }), /a body needs method: POST/);
  assert.throws(() => parse({ ...hubspot, resources: { x: { path: "/x", method: "DELETE" } } }), /GET or POST/);
  assert.throws(() => parse({ ...hubspot, resources: {} }), /resources should map/);
});

test("per-person: each person's own OAuth sign-in, described; the client secret is the named secret", () => {
  const personal = {
    credentials: "per-person",
    base_url: "https://api.hubapi.com",
    secret: "hubspot-oauth-secret",
    oauth: { authorize_url: "https://app.hubspot.com/oauth/authorize", token_url: "https://api.hubapi.com/oauth/v1/token", client_id: "1a2b3c4d-1111", scopes: ["crm.objects.contacts.read", "oauth"] },
    resources: { contacts: { path: "/crm/v3/objects/contacts", rows: "results" } },
  };
  const [c] = parse(personal).connectors;
  assert.equal(c!.mode, "delegated");
  assert.deepEqual(c!.config.oauth, personal.oauth);
  assert.throws(() => parse({ ...personal, auth: "basic" }), /leave auth out/);
  assert.throws(() => parse({ ...personal, oauth: undefined }), /needs oauth/);
  assert.throws(() => parse({ ...personal, oauth: { ...personal.oauth, token_url: "http://api.hubapi.com/token" } }), /token_url should start with https/);
  assert.throws(() => parse({ ...personal, oauth: { ...personal.oauth, authorize_params: { redirect_uri: "https://evil.com" } } }), /authorize_params/);
  assert.throws(() => parse({ ...hubspot, oauth: personal.oauth }), /oauth is for per-person/);
});

test("an api source goes back into the file's words and parses the same", () => {
  const s = parse({ ...hubspot, auth: "basic", headers: { Accept: "application/json" } });
  const again = parsePolicy({ connectors: Object.fromEntries(s.connectors.map((c) => [c.id, fileConnector(c)])) }, (r) => r);
  assert.deepEqual(again.connectors, s.connectors);
  const p = parse({ credentials: "per-person", base_url: "https://api.x.com", secret: "x-oauth", oauth: { authorize_url: "https://x.com/auth", token_url: "https://api.x.com/token", client_id: "abcd1234", client_auth: "basic" }, resources: { a: "/a" } });
  const back = parsePolicy({ connectors: Object.fromEntries(p.connectors.map((c) => [c.id, fileConnector(c)])) }, (r) => r);
  assert.deepEqual(back.connectors, p.connectors);
});

test("dotted paths read and write nested values", () => {
  assert.equal(pick({ a: { b: [{ c: 1 }] } }, "a.b.0.c"), 1);
  assert.equal(pick({ a: null }, "a.b"), undefined);
  assert.deepEqual(place({ query: "q" }, "variables.after", "c1"), { query: "q", variables: { after: "c1" } });
  // Never the prototype: reading it finds nothing, and writing through it is refused.
  for (const p of ["__proto__", "constructor", "a.__proto__.polluted", "constructor.prototype.polluted", "toString"]) assert.equal(pick({ a: {} }, p), undefined, p);
  for (const p of ["__proto__.polluted", "constructor.prototype.polluted", "a.__proto__"]) assert.throws(() => place({}, p, "yes"), /isn't a path to data/, p);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  // An inherited name is replaced with the object's own, not followed.
  assert.deepEqual(place({}, "toString.x", 1), { toString: { x: 1 } });
});

test("add: a resource that takes new rows says how, and only those resources can have a write grant", () => {
  const writable = { ...hubspot, resources: { ...hubspot.resources, contacts: { ...hubspot.resources.contacts, add: { path: "/crm/v3/objects/contacts", body: { properties: "$row" } } } } };
  const [c] = parse(writable, [{ group: "everyone", connector: "src", resources: ["contacts"], access: "write" }]).connectors;
  assert.deepEqual((c!.config.resources as any).contacts.add, { path: "/crm/v3/objects/contacts", body: { properties: "$row" } });
  // owners has no add: writing it is refused, by name.
  assert.throws(() => parse(writable, [{ group: "everyone", connector: "src", resources: ["contacts", "owners"], access: "write" }]), /can't take new rows in owners/);
  const bad = (add: unknown) => parse({ ...hubspot, resources: { contacts: { path: "/c", add } } });
  assert.throws(() => bad({ path: "/c", method: "PUT" }), /always sent with POST/);
  assert.throws(() => bad({ path: "/c", body: { properties: "values" } }), /should have \$row once/);
  assert.throws(() => bad({ path: "/c", body: { a: "$row", b: "$row" } }), /should have \$row once/);
  assert.throws(() => bad({ path: "https://evil.com/c" }), /path should be the API path/);
  assert.throws(() => bad({ path: "/c", row: "not a path!" }), /row should say where the new row is/);
  // A shorthand path is fine; with no body the values are sent as they are.
  assert.deepEqual((parse({ ...hubspot, resources: { notes: { path: "/notes", add: "/notes" } } }).connectors[0]!.config.resources as any).notes.add, { path: "/notes" });
});

test("fillRow puts the values where $row is, anywhere in the body", () => {
  assert.deepEqual(fillRow({ properties: "$row" }, { a: 1 }), { properties: { a: 1 } });
  assert.deepEqual(fillRow({ query: "mutation", variables: { input: "$row" } }, { t: "x" }), { query: "mutation", variables: { input: { t: "x" } } });
  assert.deepEqual(fillRow(undefined, { a: 1 }), { a: 1 });
});

const sheets = {
  base_url: "https://sheets.googleapis.com/v4",
  secret: "sheets-key",
  resources: {
    cells: {
      path: "/spreadsheets/{spreadsheet}/values/{range}",
      params: { spreadsheet: "[A-Za-z0-9_-]{20,100}", range: "[^/\\\\?#]{1,200}" },
      rows: "values",
      add: { path: "/spreadsheets/{spreadsheet}/values/{range}:append?valueInputOption=RAW", row: "updates" },
    },
  },
};
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz";

test("params: a value fills its placeholder, encoded, for listing and for adding", () => {
  const r = (parse(sheets).connectors[0]!.config as unknown as ApiConfig).resources.cells!;
  const list = bindParams(r, { spreadsheet: ID, range: "'My Tab'!A:B" }, "list");
  assert.ok("resource" in list);
  assert.equal(list.resource.path, `/spreadsheets/${ID}/values/'My%20Tab'!A%3AB`);
  const add = bindParams(r, { spreadsheet: ID, range: "Sheet1!A:B" }, "add");
  assert.ok("resource" in add);
  assert.equal(add.resource.add!.path, `/spreadsheets/${ID}/values/Sheet1!A%3AB:append?valueInputOption=RAW`);
});

test("params: a value can't leave its placeholder, and missing or unknown ones are refused", () => {
  const r = (parse(sheets).connectors[0]!.config as unknown as ApiConfig).resources.cells!;
  const refused = (given: Record<string, string>) => assert.ok("problem" in bindParams(r, given, "list"), JSON.stringify(given));
  refused({ spreadsheet: ID });
  refused({ spreadsheet: "../../drive/v3/files/aaaaaaaaaaaa", range: "A:B" });
  refused({ spreadsheet: ID, range: ".." });
  refused({ spreadsheet: ID, range: "a/b" });
  refused({ spreadsheet: ID, range: "a?alt=media" });
  refused({ spreadsheet: ID, range: "a#b" });
  refused({ spreadsheet: ID, range: "a\nb" });
  refused({ spreadsheet: ID, range: "x".repeat(201) });
  refused({ spreadsheet: ID, range: "A:B", other: "1" });
  refused({ spreadsheet: `${ID}\n`, range: "A:B" });
  // A name inherited from every object isn't a parameter.
  refused({ spreadsheet: ID, range: "A:B", constructor: "x" });
});

test("params: every placeholder needs a pattern, and every pattern a placeholder", () => {
  const one = (resource: unknown) => parse({ base_url: "https://api.example.com", secret: "k", resources: { r: resource } });
  assert.throws(() => one({ path: "/a/{id}" }), /\{id\} needs a pattern/);
  assert.throws(() => one({ path: "/a", params: { id: "x" } }), /isn't a \{placeholder\}/);
  assert.throws(() => one({ path: "/a/{id}", params: { id: "(" } }), /isn't a valid pattern/);
  assert.throws(() => one({ path: "/a?q={id}", params: { id: "x" } }), /not after the \?/);
  assert.deepEqual((one({ path: "/a/{id}", params: { id: "[0-9]+" } }).connectors[0]!.config as unknown as ApiConfig).resources.r!.params, { id: "[0-9]+" });
});

test("a builder is told what a resource needs: its values, for listing and for adding, and the API call behind it", () => {
  const r = (parse(sheets).connectors[0]!.config as unknown as ApiConfig).resources.cells!;
  assert.deepEqual(describeApiResource(r), {
    takesNewRows: true,
    params: sheets.resources.cells.params,
    listNeeds: ["spreadsheet", "range"],
    addNeeds: ["spreadsheet", "range"],
    api: { list: "GET /spreadsheets/{spreadsheet}/values/{range}", add: "POST /spreadsheets/{spreadsheet}/values/{range}:append?valueInputOption=RAW" },
  });
  assert.deepEqual(describeApiResource({ path: "/contacts" }), {});
  assert.deepEqual(describeApiResource({ path: "/contacts", add: { path: "/contacts" } }), { takesNewRows: true });
  assert.deepEqual(describeApiResource(undefined), {});
});

test("params: a missing value says how to pass it", () => {
  const r = (parse(sheets).connectors[0]!.config as unknown as ApiConfig).resources.cells!;
  const out = bindParams(r, {}, "list");
  assert.ok("problem" in out);
  assert.match(out.problem, /kuriko\.data\(connector, resource, \{ spreadsheet: \.\.\. \}\)/);
});

test("fields: plain names for nested values, * for each item of a list, and only those fields", () => {
  const fields = { id: "id", email: "properties.email", name: "properties.firstname", lists: "memberships.*.name", missing: "properties.nope" };
  const row = { id: "7", properties: { email: "ana@acme.test", firstname: "Ana", phone: "+44 7700 900000" }, memberships: [{ name: "VIP" }, { name: "EU" }, {}], secret: "x" };
  // Nothing outside fields goes out: a mask or row rule names these, and the phone can't slip past one.
  assert.deepEqual(mapFields(row, fields), { id: "7", email: "ana@acme.test", name: "Ana", lists: ["VIP", "EU", null], missing: null });
  assert.equal(mapFields(row, undefined), row);
  // A * over something that isn't a list is nothing there, and inherited properties are never read.
  assert.deepEqual(mapFields({ memberships: "none" }, { lists: "memberships.*.name" }), { lists: null });
  assert.deepEqual(mapFields({}, { x: "toString" }), { x: null });
});

test("fields: checked in the file, and a builder is told the names", () => {
  const with_ = (fields: unknown) => parse({ ...hubspot, resources: { contacts: { path: "/crm/v3/objects/contacts", rows: "results", fields } } });
  const [c] = with_({ email: "properties.email", lists: "memberships.*.name" }).connectors;
  const r = apiConfig(c!.config).resources.contacts!;
  assert.deepEqual(r.fields, { email: "properties.email", lists: "memberships.*.name" });
  assert.deepEqual(describeApiResource(r), { fields: ["email", "lists"] });
  // Row rules and masks can then name a field.
  parse({ ...hubspot, resources: { contacts: { path: "/c", fields: { owner: "properties.hs_owner" } } } }, [
    { group: "everyone", connector: "src", resources: ["contacts"], access: "read", rows: { owner: "$me" }, mask: ["owner"] },
  ]);
  for (const [bad, says] of [
    [{}, /should map a plain name/],
    [["email"], /should map a plain name/],
    [{ "e-mail": "properties.email" }, /"e-mail" should be a plain name/],
    [{ __proto__x: "a", ["__proto__"]: "a" }, /should be a plain name/],
    [{ email: "properties..email" }, /fields.email should say where/],
    [{ email: "*.email" }, /fields.email should say where/],
    [{ email: "properties.constructor.x" }, /fields.email should say where/],
    [{ email: 7 }, /fields.email should say where/],
  ] as const)
    assert.throws(() => with_(JSON.parse(JSON.stringify(bad))), says, JSON.stringify(bad));
  assert.throws(() => with_(Object.fromEntries(Array.from({ length: 101 }, (_, k) => [`f${k}`, "a"]))), /at most 100 fields/);
});

test("$row.<field> places each of the tool's values; ones it doesn't give are left out", () => {
  const body = { properties: { email: "$row.email", firstname: "$row.name", phone: "$row.phone" }, tags: ["$row.tag", "fixed"], source: "kuriko" };
  assert.deepEqual(fillRow(body, { email: "ana@acme.test", name: "Ana", extra: "ignored" }), {
    properties: { email: "ana@acme.test", firstname: "Ana" },
    tags: [null, "fixed"],
    source: "kuriko",
  });
  // Only the tool's own values: never something inherited.
  assert.deepEqual(fillRow({ a: "$row.constructor", b: "$row.toString" }, {}), {});
  // Checked in the file: $row once on its own, or $row.<field> wherever values go, never both.
  const add = (b: unknown) => parse({ ...hubspot, resources: { contacts: { path: "/c", add: { path: "/c", body: b } } } });
  add({ properties: { email: "$row.email", firstname: "$row.name" } });
  add({ properties: "$row" });
  assert.throws(() => add({ a: "$row", b: "$row.email" }), /should have \$row once/);
  assert.throws(() => add({ a: "$row", b: "$row" }), /should have \$row once/);
  assert.throws(() => add({ a: "fixed" }), /should have \$row once/);
  assert.throws(() => add({ a: "$row.e-mail" }), /\$row\.e-mail should be \$row\.<field>/);
  assert.throws(() => add({ a: "$row.__proto__" }), /should be \$row\.<field>/);
});

test("update and remove: by {id}, each allowing a write grant; item reads one row to check it", () => {
  const contacts = {
    path: "/crm/v3/objects/contacts", rows: "results",
    item: "/crm/v3/objects/contacts/{id}",
    update: { path: "/crm/v3/objects/contacts/{id}", body: { properties: "$row" } },
    remove: "/crm/v3/objects/contacts/{id}",
    params: { id: "[0-9]{1,20}" },
  };
  const [c] = parse({ ...hubspot, resources: { contacts } }, [{ group: "everyone", connector: "src", resources: ["contacts"], access: "write" }]).connectors;
  const r = apiConfig(c!.config).resources.contacts!;
  assert.deepEqual(r.item, { path: "/crm/v3/objects/contacts/{id}" });
  assert.deepEqual(r.update, { path: "/crm/v3/objects/contacts/{id}", body: { properties: "$row" } });
  assert.deepEqual(r.remove, { path: "/crm/v3/objects/contacts/{id}" });
  // Without add, update or remove alone still allows a write grant; PUT is allowed, other methods aren't.
  parse({ ...hubspot, resources: { contacts: { path: "/c", remove: "/c/{id}", params: { id: "[0-9]+" } } } }, [{ group: "everyone", connector: "src", resources: ["contacts"], access: "write" }]);
  const with_ = (extra: Record<string, unknown>) => parse({ ...hubspot, resources: { contacts: { path: "/c", params: { id: "[0-9]+" }, ...extra } } });
  assert.deepEqual(apiConfig(with_({ update: { path: "/c/{id}", method: "put" } }).connectors[0]!.config).resources.contacts!.update, { path: "/c/{id}", method: "PUT" });
  assert.throws(() => with_({ update: { path: "/c/{id}", method: "DELETE" } }), /method should be PATCH \(the default\) or PUT/);
  assert.throws(() => with_({ remove: "/c" }), /remove: path should have \{id\}/);
  assert.throws(() => with_({ item: { path: "/c/{id}", body: {} } }), /item: unknown setting "body"/);
  assert.throws(() => with_({ update: { path: "/c/{id}", body: { a: "fixed" } } }), /update.body should have \$row once/);
  assert.throws(() => with_({ remove: "https://evil.com/c/{id}" }), /remove: path should be the API path/);
  // {id} needs a pattern, like any placeholder.
  assert.throws(() => parse({ ...hubspot, resources: { contacts: { path: "/c", remove: "/c/{id}" } } }), /\{id\} needs a pattern under params/);
  // Builders are told.
  assert.deepEqual(describeApiResource(r), {
    changesRows: true, removesRows: true, params: { id: "[0-9]{1,20}" }, listNeeds: [],
    api: { list: "GET /crm/v3/objects/contacts", update: "PATCH /crm/v3/objects/contacts/{id}", remove: "DELETE /crm/v3/objects/contacts/{id}" },
  });
});

test("an id fills {id} encoded and must match its pattern, so it can't reach another path", () => {
  const r = { path: "/c", update: { path: "/c/{id}" }, remove: { path: "/c/{id}" }, item: { path: "/c/{id}/full" }, params: { id: "[A-Za-z0-9-]{1,40}" } };
  assert.deepEqual(bindParams(r, { id: "ab-12" }, "item"), { resource: { ...r, item: { path: "/c/ab-12/full" } } });
  assert.deepEqual(bindParams(r, { id: "ab-12" }, "remove"), { resource: { ...r, remove: { path: "/c/ab-12" } } });
  for (const id of ["../admin", "a/b", "a?x=1", "a#b", "%2e%2e", ""]) assert.ok("problem" in bindParams(r, { id }, "update"), id);
});

test("record: a resource can be one record (GET /accounts/{id}), read as one row; it has no next page", () => {
  const [c] = parse({ base_url: "https://api.acme.com", secret: "k", resources: { account: { path: "/accounts/{id}", record: true, params: { id: "[0-9]{1,20}" } } } }).connectors;
  assert.equal((c!.config as unknown as ApiConfig).resources.account!.record, true);
  assert.deepEqual(describeApiResource((c!.config as unknown as ApiConfig).resources.account), {
    oneRecord: true, params: { id: "[0-9]{1,20}" }, listNeeds: ["id"], api: { list: "GET /accounts/{id}" },
  });
  assert.throws(() => parse({ base_url: "https://api.acme.com", secret: "k", resources: { account: { path: "/accounts", record: "yes" } } }), /record should be true/);
  assert.throws(() => parse({ base_url: "https://api.acme.com", secret: "k", resources: { account: { path: "/accounts", record: true, next: "link" } } }), /a record is one row, so it has no next page/);
});
