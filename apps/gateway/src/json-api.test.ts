import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApiConfig } from "@kuriko/access";
import { ApiError, createJsonApi, linkNext, MAX_PAGES } from "./json-api.ts";

type Call = { url: string; init: RequestInit };
const fake = (answer: (url: URL, init: RequestInit, n: number) => Response) => {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => (calls.push({ url, init }), answer(new URL(url), init, calls.length))) as unknown as typeof fetch;
  return { calls, f };
};
const cfg = (resources: ApiConfig["resources"], extra: Partial<ApiConfig> = {}): ApiConfig => ({ base_url: "https://api.acme.com/v1", resources, ...extra });

test("a cursor in the answer, sent back as a query parameter, until there's none", async () => {
  const r = { path: "/contacts?limit=2", rows: "results", next: { cursor: "paging.next.after", param: "after" } };
  const { calls, f } = fake((u) => {
    const after = u.searchParams.get("after");
    return Response.json(!after ? { results: [{ id: 1 }, { id: 2 }], paging: { next: { after: "c2" } } } : { results: [{ id: 3 }] });
  });
  const { rows, more } = await createJsonApi("Acme", cfg({ contacts: r }), { secret: "s3cret" }, f).list("contacts", r);
  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(more, false);
  assert.deepEqual(calls.map((c) => c.url), ["https://api.acme.com/v1/contacts?limit=2", "https://api.acme.com/v1/contacts?limit=2&after=c2"]);
  const h = calls[0]!.init.headers as Record<string, string>;
  assert.equal(h.authorization, "Bearer s3cret");
  assert.equal(calls[0]!.init.redirect, "manual");
});

test("GraphQL: POST, the cursor goes in the body, a has-more flag stops it", async () => {
  const r = {
    path: "/graphql", method: "POST" as const, body: { query: "q" },
    rows: "data.issues.nodes", next: { cursor: "data.issues.pageInfo.endCursor", body: "variables.after", more: "data.issues.pageInfo.hasNextPage" },
  };
  const { calls, f } = fake((_u, init) => {
    const after = JSON.parse(String(init.body)).variables?.after;
    return Response.json({ data: { issues: { nodes: after ? [{ id: "b" }] : [{ id: "a" }], pageInfo: { endCursor: after ? "e2" : "e1", hasNextPage: !after } } } });
  });
  const got = await createJsonApi("Linear", cfg({ issues: r }, { auth: "header Authorization" }), { secret: "lin_api_x" }, f).list("issues", r);
  assert.deepEqual(got.rows, [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(calls.map((c) => JSON.parse(String(c.init.body))), [{ query: "q" }, { query: "q", variables: { after: "e1" } }]);
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "lin_api_x", "header auth sends the secret as it is");
});

test("Link headers and next-page URLs are followed only on base_url: the credential never goes anywhere else", async () => {
  assert.equal(linkNext('<https://api.acme.com/v1/x?page=2>; rel="next", <https://api.acme.com/v1/x?page=9>; rel="last"'), "https://api.acme.com/v1/x?page=2");
  assert.equal(linkNext('<https://a/x>; rel="prev"'), null);

  const r = { path: "/items", next: "link" as const };
  const { f } = fake((u) =>
    u.searchParams.get("page") ? Response.json([{ n: 2 }]) : Response.json([{ n: 1 }], { headers: { link: '<https://api.acme.com/v1/items?page=2>; rel="next"' } }),
  );
  assert.deepEqual((await createJsonApi("Acme", cfg({ items: r }), { secret: "s" }, f).list("items", r)).rows, [{ n: 1 }, { n: 2 }]);

  for (const next of ["https://evil.com/v1/items?page=2", "https://api.acme.com/admin", "http://api.acme.com/v1/items"]) {
    const u = { path: "/items", rows: "items", next: { url: "next" } };
    const { calls, f: g } = fake(() => Response.json({ items: [{ n: 1 }], next }));
    await assert.rejects(createJsonApi("Acme", cfg({ items: u }), { secret: "s" }, g).list("items", u), /outside its base_url/, next);
    assert.equal(calls.length, 1, `nothing was sent to ${next}`);
  }
});

test("redirects aren't followed, so a credential can't be carried off", async () => {
  const r = { path: "/items" };
  const { f } = fake(() => new Response(null, { status: 302, headers: { location: "https://evil.com/" } }));
  await assert.rejects(createJsonApi("Acme", cfg({ items: r }), { secret: "s" }, f).list("items", r), /doesn't follow redirects/);
});

test("row rules are applied as pages arrive; the limit counts only rows the person may see", async () => {
  const r = { path: "/deals", next: { page: "page" } };
  const { calls, f } = fake((u) => {
    const page = Number(u.searchParams.get("page") ?? 1);
    return Response.json(page > 3 ? [] : [{ owner: "ana@acme.com", p: page }, { owner: "bo@acme.com", p: page }]);
  });
  const api = createJsonApi("Acme", cfg({ deals: r }), { secret: "s" }, f);
  const mine = await api.list("deals", r, [{ owner: { any: ["ana@acme.com"], fold: true } }]);
  assert.deepEqual(mine.rows.map((x) => x.p), [1, 2, 3]);
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get("page")), [null, "2", "3", "4"]);
  calls.length = 0;
  assert.equal((await api.list("deals", r, [{ owner: { any: ["ana@acme.com"], fold: true } }], 2)).rows.length, 2);
  assert.equal(calls.length, 2, "stops once it has enough");
});

test("an API that never stops paging is cut off at MAX_PAGES, and says there may be more", async () => {
  const r = { path: "/x", next: { offset: "offset" } };
  const { calls, f } = fake(() => Response.json([{ a: 1 }]));
  const got = await createJsonApi("Acme", cfg({ x: r }), { secret: "s" }, f).list("x", r, [{ a: { any: ["2"], fold: false } }]);
  assert.deepEqual(got, { rows: [], more: true });
  assert.equal(calls.length, MAX_PAGES);
  // A cursor that repeats ends the read instead of looping.
  const c = { path: "/x", next: { cursor: "c", param: "c" } };
  const { calls: again, f: g } = fake(() => Response.json({ items: [{ a: 1 }], c: "same" }));
  await createJsonApi("Acme", cfg({ x: { ...c, rows: "items" } }), { secret: "s" }, g).list("x", { ...c, rows: "items" });
  assert.equal(again.length, 2);
});

test("the API's refusals become messages an admin can act on; a person's token is a bearer token", async () => {
  const r = { path: "/x", rows: "items" };
  const said = (res: Response, cred: { secret: string } | { token: string } = { secret: "s" }) => createJsonApi("Acme", cfg({ x: r }, { auth: "basic" }), cred, fake(() => res.clone()).f).list("x", r);
  await assert.rejects(said(Response.json({ message: "bad key" }, { status: 401 })), (e: ApiError) => e.status === 401 && /didn't accept Kuriko's credential \(bad key\)/.test(e.message));
  await assert.rejects(said(Response.json({}, { status: 404 })), /nothing at \/v1\/x/);
  await assert.rejects(said(Response.json({}, { status: 429 })), /limiting/);
  await assert.rejects(said(Response.json({ data: [] })), /no list at items \(it has: data\)/);
  await assert.rejects(said(Response.json({ errors: [{ message: "Field 'x' doesn't exist" }] })), /Field 'x' doesn't exist/);
  await assert.rejects(said(new Response("<html>", { status: 200 })), /with JSON/);

  const { calls, f } = fake(() => Response.json({ items: ["a", { b: 1 }] }));
  const got = await createJsonApi("Acme", cfg({ x: r }, { auth: "basic" }), { token: "person-token" }, f).list("x", r);
  assert.deepEqual(got.rows, [{ value: "a" }, { b: 1 }]);
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer person-token");
  const { calls: b, f: g } = fake(() => Response.json({ items: [] }));
  await createJsonApi("Acme", cfg({ x: r }, { auth: "basic" }), { secret: "user:pw" }, g).list("x", r);
  assert.equal((b[0]!.init.headers as Record<string, string>).authorization, `Basic ${Buffer.from("user:pw").toString("base64")}`);
});

test("add: the tool's values go where $row is, by POST under base_url, and the new row comes back", async () => {
  const r = { path: "/contacts", rows: "results", add: { path: "/contacts", body: { properties: "$row" }, row: "created" } };
  const { calls, f } = fake(() => Response.json({ created: { id: 9, properties: { email: "ana@acme.com" } } }, { status: 201 }));
  const row = await createJsonApi("Acme", cfg({ contacts: r }), { secret: "s3cret" }, f).add("contacts", r, { email: "ana@acme.com" });
  assert.deepEqual(row, { id: 9, properties: { email: "ana@acme.com" } });
  assert.equal(calls[0]!.url, "https://api.acme.com/v1/contacts");
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.redirect, "manual");
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { properties: { email: "ana@acme.com" } });
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer s3cret");
});

test("add: no body sends the values as they are; GraphQL puts them in variables and finds the row deep in the answer", async () => {
  const plain = { path: "/notes", add: { path: "/notes" } };
  const a = fake(() => Response.json({ id: 1, text: "hi" }));
  assert.deepEqual(await createJsonApi("Acme", cfg({ notes: plain }), { token: "t" }, a.f).add("notes", plain, { text: "hi" }), { id: 1, text: "hi" });
  assert.deepEqual(JSON.parse(String(a.calls[0]!.init.body)), { text: "hi" });

  const gql = { path: "/graphql", method: "POST" as const, add: { path: "/graphql", body: { query: "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id title } } }", variables: { input: "$row" } }, row: "data.issueCreate.issue" } };
  const b = fake(() => Response.json({ data: { issueCreate: { issue: { id: "i1", title: "Fix it" } } } }));
  assert.deepEqual(await createJsonApi("Linear", cfg({ issues: gql }), { secret: "k" }, b.f).add("issues", gql, { title: "Fix it" }), { id: "i1", title: "Fix it" });
  assert.deepEqual(JSON.parse(String(b.calls[0]!.init.body)).variables, { input: { title: "Fix it" } });
});

test("add: a resource without add is read-only, and a write is refused like a read when it would leave base_url or redirect", async () => {
  const ro = { path: "/contacts" };
  await assert.rejects(createJsonApi("Acme", cfg({ contacts: ro }), { secret: "s" }, fake(() => Response.json({})).f).add("contacts", ro, {}), /doesn't take new rows/);
  const away = { path: "/contacts", add: { path: "/../../evil.com/x" } };
  await assert.rejects(createJsonApi("Acme", cfg({ contacts: away }), { secret: "s" }, fake(() => Response.json({})).f).add("contacts", away, {}), /leaves/);
  const moved = { path: "/contacts", add: { path: "/contacts" } };
  const redirect = fake(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/contacts" } }));
  await assert.rejects(createJsonApi("Acme", cfg({ contacts: moved }), { secret: "s" }, redirect.f).add("contacts", moved, {}), /doesn't follow redirects/);
  assert.equal(redirect.calls.length, 1);
});

test("fields: rows reach row rules (and tools) as plain names, with nothing else in them", async () => {
  const r = { path: "/contacts", rows: "results", fields: { email: "properties.email", owner: "properties.hs_owner", lists: "lists.*.name" } };
  const { f } = fake(() =>
    Response.json({
      results: [
        { id: 1, properties: { email: "ana@acme.com", hs_owner: "bo@acme.com", phone: "+1 555" }, lists: [{ name: "VIP" }] },
        { id: 2, properties: { email: "cy@acme.com", hs_owner: "di@acme.com", phone: "+1 556" }, lists: [] },
      ],
    }),
  );
  const api = createJsonApi("HubSpot", cfg({ contacts: r }), { secret: "s" }, f);
  assert.deepEqual((await api.list("contacts", r)).rows, [
    { email: "ana@acme.com", owner: "bo@acme.com", lists: ["VIP"] },
    { email: "cy@acme.com", owner: "di@acme.com", lists: [] },
  ]);
  // A row rule names the plain field.
  assert.deepEqual((await api.list("contacts", r, [{ owner: { any: ["bo@acme.com"], fold: true } }])).rows.map((x) => x.email), ["ana@acme.com"]);
});

test("fields: an add places each value with $row.<field>, and the new row comes back with the same names", async () => {
  const r = {
    path: "/contacts", rows: "results", fields: { id: "id", email: "properties.email", name: "properties.firstname" },
    add: { path: "/contacts", body: { properties: { email: "$row.email", firstname: "$row.name", phone: "$row.phone" } } },
  };
  const { calls, f } = fake(() => Response.json({ id: "9", properties: { email: "ana@acme.com", firstname: "Ana", createdate: "2026-11-30" } }, { status: 201 }));
  const row = await createJsonApi("HubSpot", cfg({ contacts: r }), { secret: "s" }, f).add("contacts", r, { email: "ana@acme.com", name: "Ana" });
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { properties: { email: "ana@acme.com", firstname: "Ana" } });
  assert.deepEqual(row, { id: "9", email: "ana@acme.com", name: "Ana" });
});

test("update, remove and item: each to its own path under base_url, a 204 is fine, rows come back by their fields", async () => {
  const r = {
    path: "/contacts", fields: { id: "id", email: "properties.email", owner: "properties.owner" },
    item: { path: "/contacts/42" },
    update: { path: "/contacts/42", body: { properties: { email: "$row.email" } } },
    remove: { path: "/contacts/42" },
  };
  const { calls, f } = fake((_u, init) =>
    init.method === "DELETE" ? new Response(null, { status: 204 })
    : init.method === "PATCH" ? Response.json({ id: "42", properties: { email: "new@acme.com", owner: "ana@acme.com" } })
    : Response.json({ id: "42", properties: { email: "old@acme.com", owner: "ana@acme.com", secret: "x" } }),
  );
  const api = createJsonApi("HubSpot", cfg({ contacts: r }), { secret: "s" }, f);
  assert.deepEqual(await api.item("contacts", r), { id: "42", email: "old@acme.com", owner: "ana@acme.com" });
  assert.deepEqual(await api.update("contacts", r, { email: "new@acme.com" }), { id: "42", email: "new@acme.com", owner: "ana@acme.com" });
  await api.remove("contacts", r);
  assert.deepEqual(calls.map((c) => `${c.init.method} ${c.url}`), [
    "GET https://api.acme.com/v1/contacts/42",
    "PATCH https://api.acme.com/v1/contacts/42",
    "DELETE https://api.acme.com/v1/contacts/42",
  ]);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { properties: { email: "new@acme.com" } });
  assert.equal(calls[2]!.init.body, undefined);
  assert.ok(calls.every((c) => c.init.redirect === "manual" && (c.init.headers as Record<string, string>).authorization === "Bearer s"));
  // An update the API answers with nothing hands back null; the caller says what changed.
  const empty = fake(() => new Response(null, { status: 204 }));
  assert.equal(await createJsonApi("HubSpot", cfg({ contacts: r }), { secret: "s" }, empty.f).update("contacts", r, { email: "x@acme.com" }), null);
  // A read still needs JSON.
  await assert.rejects(createJsonApi("HubSpot", cfg({ contacts: r }), { secret: "s" }, empty.f).item("contacts", r), /didn't answer \/v1\/contacts\/42 with JSON/);
});

test("one record: an object with no list in it is one row; with lists in it, record: true says it's one", async () => {
  const account = { id: 7, status: "open", balance: { current: 120 } };
  const r = { path: "/accounts/7" };
  const one = await createJsonApi("Acme", cfg({ a: r }), { secret: "s" }, fake(() => Response.json(account)).f).list("a", r);
  assert.deepEqual(one, { rows: [account], more: false });
  // Under rows too, and fields name its values as usual.
  const at = { path: "/accounts/7", rows: "data", fields: { id: "id", current: "balance.current" } };
  const named = await createJsonApi("Acme", cfg({ a: at }), { secret: "s" }, fake(() => Response.json({ data: account })).f).list("a", at);
  assert.deepEqual(named.rows, [{ id: 7, current: 120 }]);

  // A record with lists in it looks like a list's wrapper: refused, saying both ways out...
  const withCards = { ...account, cards: [{ last4: "4242" }] };
  const said = (res: () => Response, x: typeof r & { record?: boolean }) => createJsonApi("Acme", cfg({ a: x }), { secret: "s" }, fake(res).f).list("a", x);
  await assert.rejects(said(() => Response.json(withCards), r), /has a list at cards\. If that's the rows, set rows: cards in policy\.yaml; if the answer is one record, set record: true/);
  // ...and read as one row with record: true.
  assert.deepEqual((await said(() => Response.json(withCards), { ...r, record: true })).rows, [withCards]);
  // A row rule still decides whether the person sees it.
  const theirs = await createJsonApi("Acme", cfg({ a: r }), { secret: "s" }, fake(() => Response.json(account)).f).list("a", r, [{ status: { any: ["closed"], fold: false } }]);
  assert.deepEqual(theirs.rows, []);
  // GraphQL's errors-only answer is still an error, not a row.
  await assert.rejects(said(() => Response.json({ errors: [{ message: "nope" }] }), r), /nope/);
  await assert.rejects(said(() => Response.json({ errors: [{ message: "nope" }] }), { ...r, record: true }), /nope/);
});
