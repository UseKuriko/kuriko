// The `api` connector kind: a JSON API described in policy.yaml instead of written as code. Which URL
// lists each resource, where the rows are in the answer, how to ask for the next page, how Kuriko
// signs in (a shared credential from Secret Manager, or each person's own OAuth sign-in). Pure: this
// checks and normalizes the description; the gateway reads with it (apps/gateway/src/json-api.ts).
//
//   linear:
//     name: Linear
//     kind: api
//     base_url: https://api.linear.app
//     secret: linear-api-key          # shared: the API key, in Secret Manager
//     auth: header Authorization      # bearer (default), basic (secret is user:password), or header <Name>
//     resources:
//       issues:
//         path: /graphql
//         method: POST
//         body: { query: "query($after: String) { issues(first: 100, after: $after) { nodes { id title } pageInfo { hasNextPage endCursor } } }" }
//         rows: data.issues.nodes
//         next: { cursor: data.issues.pageInfo.endCursor, more: data.issues.pageInfo.hasNextPage, body: variables.after }
//
// A resource can be one record rather than a list, e.g. an account looked up by its id (params gives
// the id's pattern; a tool passes it). An answer that's an object with no lists in it reads as one row
// as it is; say record: true when the record has lists in it, which a list's wrapper also has:
//
//       account:
//         path: /accounts/{id}
//         record: true
//         params: { id: "[0-9]{1,20}" }
//
// A resource that takes new rows says how, under add (always a POST under base_url):
//
//       contacts:
//         path: /crm/v3/objects/contacts
//         rows: results
//         add: { path: /crm/v3/objects/contacts, body: { properties: $row }, row: "" }
//
// $row is where the tool's values go; without a body they're sent as they are. row: where the new
// row is in the answer (default: the answer).
//
// Many APIs nest a row's values (HubSpot's properties.email, Airtable's fields.Name). fields gives
// them plain names, from where each is in a row (* for each item of a list). A resource with fields
// hands tools only those fields, so masks and row rules name them, and nothing else in the row goes
// out. In add's body, $row.<field> places one of the tool's values (left out when the tool gives none):
//
//       contacts:
//         path: /crm/v3/objects/contacts
//         rows: results
//         fields: { id: id, email: properties.email, name: properties.firstname, lists: memberships.*.name }
//         add: { path: /crm/v3/objects/contacts, body: { properties: { email: $row.email, firstname: $row.name } } }
//
// A resource whose address depends on what the tool is looking at names the parts under params, each
// with the pattern a value must match in full. Tools pass values with kuriko.data(id, name, { ... }):
//
//       cells:
//         path: /spreadsheets/{spreadsheet}/values/{range}
//         params: { spreadsheet: "[A-Za-z0-9_-]{20,100}", range: "[^/\\\\?#]{1,200}" }
//         rows: values
//
// Values only ever fill a placeholder in the path, encoded, so they can't add a path segment or a query.
//
// A resource whose rows can be changed or removed says how, with {id} standing for the row's id
// (it needs a pattern under params, like any placeholder). item reads one row: with a row rule on
// someone's write grant, Kuriko reads the row first and changes it only if the rule allows it, before
// and after, so nobody changes a row they couldn't add by naming its id. Without item, a write grant
// with a row rule can only add. Under a row rule, a resource with fields whose body sends $row whole
// takes only values named the same in both; place each with $row.<field> to use the fields' own names.
//
//       contacts:
//         item: /crm/v3/objects/contacts/{id}
//         update: { path: /crm/v3/objects/contacts/{id}, method: PATCH, body: { properties: $row } }
//         remove: /crm/v3/objects/contacts/{id}
//         params: { id: "[0-9]{1,20}" }
//
// The credential only ever goes to base_url's host: every page Kuriko follows is checked against it.
import { looksLikeCredential } from "./policy-file.ts";

/** How the next page is asked for. */
export type ApiPaging =
  /** A cursor in the answer (at `cursor`), sent back as a query parameter or in the request body. `more`: a flag saying there is a next page. */
  | { cursor: string; param?: string; body?: string; more?: string }
  /** The next page's URL in the answer. */
  | { url: string }
  /** The next page's URL in the Link header (rel="next"), as GitHub and Shopify do. */
  | "link"
  /** Numbered pages from `start` (default 1), until one comes back empty. */
  | { page: string; start?: number }
  /** A row offset, until a page comes back empty. */
  | { offset: string };

/** One row, by its {id}: a GET to `path`; `row` is where the row is in the answer (missing: the answer). */
export interface ApiItem {
  path: string;
  row?: string;
}

/** How a row's values change: `method` (PATCH unless PUT) to `path`, with $row or $row.<field> in `body`. */
export interface ApiChange {
  path: string;
  method?: "PUT";
  body?: unknown;
  /** Where the changed row is in the answer (dotted); missing: the answer is the row, if it sends one. */
  row?: string;
}

/** How a row is removed: a DELETE to `path`. */
export interface ApiRemove {
  path: string;
}

/** How a resource takes a new row: a POST to `path`, with `$row` in `body` standing for the tool's values. */
export interface ApiWrite {
  path: string;
  body?: unknown;
  /** Where the new row is in the answer (dotted); missing: the answer is the row. */
  row?: string;
}

export interface ApiResource {
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  /** Where the list of rows is in the answer (dotted, e.g. data.items); missing: the answer is the list. */
  rows?: string;
  /**
   * The answer (or what rows points to) is one record, not a list: it's read as one row. An answer
   * that's an object with no lists in it reads as one row without this; a record that has lists in it
   * (an account with its cards) needs it, since that's also how a list's wrapper looks.
   */
  record?: boolean;
  next?: ApiPaging;
  /** Present when the resource takes new rows (so a write grant is allowed). */
  add?: ApiWrite;
  /** One row by {id}: how Kuriko checks a row rule before changing or removing it. */
  item?: ApiItem;
  /** Present when rows can be changed, or removed, by {id} (each also allows a write grant). */
  update?: ApiChange;
  remove?: ApiRemove;
  /** The {placeholders} in path and add.path, each with the pattern its value must match in full. */
  params?: Record<string, string>;
  /** Plain names for a row's values, each from where it is in the row (dotted, * for each item of a list). */
  fields?: Record<string, string>;
}

/** Each person's own sign-in. The client secret is the connector's secret. */
export interface ApiOAuth {
  authorize_url: string;
  token_url: string;
  client_id: string;
  scopes?: string[];
  /** How scopes are joined in the authorize URL: " " (the standard), "," for some providers. */
  scope_separator?: string;
  /** Extra settings for the authorize URL a provider wants (e.g. access_type: offline). */
  authorize_params?: Record<string, string>;
  /** How the client secret is sent to token_url: in the form body (default), or as HTTP Basic. */
  client_auth?: "body" | "basic";
  /** Where the account's name or email is in the token answer, to show who connected (dotted). */
  account?: string;
}

/** An `api` connector's config, as stored (in the file's own words, so it round-trips). */
export interface ApiConfig {
  base_url: string;
  /** For a shared credential. Per-person sources always send the person's token as a bearer token. */
  auth?: "bearer" | "basic" | `header ${string}`;
  headers?: Record<string, string>;
  resources: Record<string, ApiResource>;
  oauth?: ApiOAuth;
}

const RESOURCE = /^[a-z][a-z0-9_-]{0,40}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
/** Headers Kuriko sets itself, or that carry a credential (which goes in Secret Manager, never in the file). */
const RESERVED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "host", "content-length", "content-type", "transfer-encoding", "connection", "user-agent"]);
const DOTTED = /^[A-Za-z0-9_$@-]+(\.[A-Za-z0-9_$@-]+)*$/;
const PARAM = /^[A-Za-z0-9_.[\]-]{1,64}$/;
const MAX_BODY = 20_000;
const PLACEHOLDER = /\{([a-z][a-z0-9_]{0,40})\}/g;
const MAX_PARAM_PATTERN = 200;
const MAX_PARAM_VALUE = 200;
/** A field's name: what tools, masks and row rules call it. */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Where a field is in a row: dotted, with * standing for each item of a list (not first). */
const FIELD_PATH = /^[A-Za-z0-9_$@-]+(\.(\*|[A-Za-z0-9_$@-]+))*$/;
const MAX_FIELDS = 100;

/** The {placeholders} in a path, before any query. */
const placeholders = (path: string) => [...path.split("?")[0]!.matchAll(PLACEHOLDER)].map((m) => m[1]!);

/**
 * A resource with the tool's values in its address, for listing or for adding. Each value must match
 * its pattern in full, and goes in encoded: it fills its placeholder and can't change the rest of the
 * path. Returns why not, in words safe to show the person asking.
 */
export function bindParams(r: ApiResource, given: Record<string, string>, use: ApiUse): { resource: ApiResource } | { problem: string } {
  const patterns = r.params ?? {};
  for (const name of Object.keys(given)) if (!Object.hasOwn(patterns, name)) return { problem: `doesn't take "${name}".` };
  const template = pathFor(r, use);
  const values = new Map<string, string>();
  for (const name of placeholders(template)) {
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    if (value === undefined) return { problem: `needs "${name}". A tool passes it as kuriko.data(connector, resource, { ${name}: ... }); query_data takes it in params. list_connectors shows what each resource needs.` };
    const fits = value.length <= MAX_PARAM_VALUE && !/\p{Cs}/u.test(value) && !/^\.+$/.test(value) && !/[\x00-\x1f\x7f]/.test(value) && new RegExp(`^(?:${patterns[name]})$`).test(value);
    if (!fits) return { problem: `"${name}" isn't a value it accepts.` };
    values.set(name, encodeURIComponent(value));
  }
  const filled = template.replace(PLACEHOLDER, (whole, name: string) => values.get(name) ?? whole);
  if (use === "list") return { resource: { ...r, path: filled } };
  return { resource: { ...r, [use]: { ...r[use]!, path: filled } } };
}

/** What a request to a resource is for. */
export type ApiUse = "list" | "add" | "item" | "update" | "remove";

/** The path a request for `use` goes to ("" when the resource doesn't describe one). */
const pathFor = (r: ApiResource, use: ApiUse) => (use === "list" ? r.path : (r[use]?.path ?? ""));

/** Whether a write grant means anything on this resource: it adds, changes or removes rows. */
export const takesWrites = (r: ApiResource) => !!(r.add || r.update || r.remove);

/**
 * What someone building on a resource needs to know: whether it takes new rows, and which values
 * listing and adding each need. Holds nothing secret: paths and patterns, never a credential.
 */
export function describeApiResource(r: ApiResource | undefined) {
  if (!r) return {};
  return {
    // list() then gives one row: the record (an account looked up by its id).
    ...(r.record && { oneRecord: true }),
    ...(r.add && { takesNewRows: true }),
    ...(r.update && { changesRows: true }),
    ...(r.remove && { removesRows: true }),
    ...(r.fields && { fields: Object.keys(r.fields) }),
    ...(r.params && {
      params: r.params,
      listNeeds: placeholders(r.path),
      ...(r.add && { addNeeds: placeholders(r.add.path) }),
      api: {
        list: `${r.method ?? "GET"} ${r.path}`,
        ...(r.add && { add: `POST ${r.add.path}` }),
        ...(r.update && { update: `${r.update.method ?? "PATCH"} ${r.update.path}` }),
        ...(r.remove && { remove: `DELETE ${r.remove.path}` }),
      },
    }),
  };
}

/** Checks a resource's params against the placeholders its paths use. */
function checkParams(raw: unknown, r: ApiResource, at: string, problems: string[]): Record<string, string> | null {
  const paths = (["list", "add", "item", "update", "remove"] as const).map((u) => pathFor(r, u));
  const used = new Set(paths.flatMap(placeholders));
  for (const path of paths) if ((path.split("?")[1] ?? "").includes("{")) problems.push(`${at}: placeholders go in the path, not after the ?.`);
  if (raw !== undefined && !isObject(raw)) return void problems.push(`${at}.params should map each {placeholder} to the pattern its value must match.`), null;
  const declared = (raw ?? {}) as Record<string, unknown>;
  for (const name of used) if (!Object.hasOwn(declared, name)) problems.push(`${at}: {${name}} needs a pattern under params, saying which values are allowed.`);
  const out: Record<string, string> = {};
  for (const [name, pattern] of Object.entries(declared)) {
    if (!used.has(name)) problems.push(`${at}.params: "${name}" isn't a {placeholder} in the resource's paths.`);
    else if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PARAM_PATTERN) problems.push(`${at}.params.${name} should be a pattern of up to ${MAX_PARAM_PATTERN} characters.`);
    else {
      try {
        new RegExp(pattern);
        out[name] = pattern;
      } catch {
        problems.push(`${at}.params.${name} isn't a valid pattern.`);
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * An address Kuriko may send a credential to: https, a real hostname (not an IP address, localhost or
 * an internal name such as metadata.google.internal), no user or password in it. Returns why not, or null.
 */
export function unsafeUrl(s: string): string | null {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return "isn't a URL";
  }
  if (u.protocol !== "https:") return "should start with https://";
  if (u.username || u.password) return "shouldn't have a user or password in it";
  const host = u.hostname.toLowerCase();
  if (/^\[|^[0-9.]+$/.test(host)) return "should be a hostname, not an IP address";
  if (!host.includes(".") || /(^|\.)(localhost|internal|local|localdomain|home\.arpa)$/.test(host)) return "should be a public hostname";
  return null;
}

/** Keys a dotted path may never name: they reach an object's prototype, not its data. */
const notData = (k: string) => k === "__proto__" || k === "prototype" || k === "constructor";

/** A value at a dotted path (data.items, errors.0.message), or undefined. Only an object's own data. */
export function pick(v: unknown, path: string | undefined): unknown {
  if (!path) return v;
  let at: unknown = v;
  for (const k of path.split(".")) {
    if (at === null || typeof at !== "object" || notData(k) || !Object.hasOwn(at, k)) return undefined;
    at = (at as Record<string, unknown>)[k];
  }
  return at;
}

/**
 * A copy of `v` with `value` at a dotted path (made as it goes). A path naming __proto__, prototype
 * or constructor is refused, so it can never write to Object.prototype.
 */
export function place(v: unknown, path: string, value: unknown): Record<string, unknown> {
  const keys = path.split(".");
  const out = structuredClone(v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  let at = out;
  for (const [i, k] of keys.entries()) {
    if (k === "__proto__" || k === "prototype" || k === "constructor") throw new Error(`"${path}" isn't a path to data`);
    if (i === keys.length - 1) at[k] = value;
    else {
      if (!Object.hasOwn(at, k) || !at[k] || typeof at[k] !== "object") at[k] = {};
      at = at[k] as Record<string, unknown>;
    }
  }
  return out;
}

/** The full URL for a resource's path, or null if it would leave base_url. */
export function resolvePath(baseUrl: string, path: string): URL | null {
  const u = new URL(baseUrl + path);
  return within(baseUrl, u) ? u : null;
}

/** Whether `u` is on base_url's host and under its path, so the credential may go there. */
export function within(baseUrl: string, u: URL): boolean {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/$/, "");
  return u.protocol === "https:" && u.origin === base.origin && !u.username && !u.password && (u.pathname === prefix || u.pathname.startsWith(prefix + "/") || !prefix);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks an `api` connector's settings (besides name, kind, secret, credentials). */
export interface CheckedApi {
  /** As stored: the file's own words. */
  config: Record<string, unknown>;
  /** The resource names tools use, and the ones that take new rows. */
  resources: string[];
  writable: string[];
  problems: string[];
}

/** Checks an `api` connector's settings (besides name, kind, secret, credentials). */
export function checkApi(c: Record<string, unknown>, at: string, perPerson: boolean): CheckedApi {
  const problems: string[] = [];
  const config: ApiConfig = { base_url: "", resources: {} };

  const why = typeof c.base_url === "string" ? unsafeUrl(c.base_url.trim()) : "is missing";
  if (why) problems.push(`${at}: base_url ${why} (e.g. https://api.hubapi.com).`);
  else {
    const u = new URL((c.base_url as string).trim());
    if (u.search || u.hash) problems.push(`${at}: base_url shouldn't have a ? or # part; put query settings in each resource's path.`);
    config.base_url = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  }

  if (perPerson) {
    if (c.auth !== undefined) problems.push(`${at}: a per-person source signs in with each person's own token; leave auth out.`);
  } else if (c.auth !== undefined) {
    const auth = typeof c.auth === "string" ? c.auth.trim() : "";
    const header = /^header\s+(\S+)$/i.exec(auth)?.[1];
    if (auth === "bearer" || auth === "basic") config.auth = auth;
    else if (header && HEADER.test(header) && !["cookie", "host"].includes(header.toLowerCase())) config.auth = `header ${header}`;
    else problems.push(`${at}: auth should be bearer, basic, or header <Name> (e.g. header X-Api-Key).`);
  }

  if (c.headers !== undefined) {
    if (!isObject(c.headers)) problems.push(`${at}.headers should map a header name to its value.`);
    else {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.headers)) {
        const value = typeof v === "number" ? String(v) : v;
        if (!HEADER.test(k)) problems.push(`${at}.headers: "${k}" isn't a header name.`);
        else if (RESERVED_HEADERS.has(k.toLowerCase())) problems.push(`${at}.headers: Kuriko sets ${k} itself${/auth/i.test(k) ? " (the credential goes in Secret Manager: name it in secret)" : ""}.`);
        else if (typeof value !== "string" || /[\r\n]/.test(value) || value.length > 500) problems.push(`${at}.headers.${k} should be one line of text.`);
        else if (looksLikeCredential(value) || /key|token|secret|auth/i.test(k)) problems.push(`${at}.headers.${k} looks like it carries a credential. Put it in Secret Manager and use auth: header ${k}.`);
        else headers[k] = value;
      }
      if (Object.keys(headers).length) config.headers = headers;
    }
  }

  const res = c.resources;
  if (!isObject(res) || !Object.keys(res).length) problems.push(`${at}.resources should map a name tools use to the API path that lists it.`);
  else
    for (const [name, r] of Object.entries(res)) {
      const rat = `${at}.resources.${name}`;
      if (!RESOURCE.test(name)) problems.push(`${at}.resources: "${name}" should be lowercase letters, digits, - and _.`);
      const spec = typeof r === "string" ? { path: r } : r;
      if (!isObject(spec)) {
        problems.push(`${rat} should be a path (e.g. /v1/contacts), or settings with a path.`);
        continue;
      }
      for (const k of Object.keys(spec)) if (!["path", "method", "body", "rows", "record", "next", "add", "item", "update", "remove", "params", "fields"].includes(k)) problems.push(`${rat}: unknown setting "${k}".`);
      const out: ApiResource = { path: "" };
      const path = checkPath(spec.path, config.base_url, rat, "/crm/v3/objects/contacts?limit=100", problems);
      if (path) out.path = path;

      if (spec.method !== undefined) {
        const m = typeof spec.method === "string" ? spec.method.toUpperCase() : "";
        if (m !== "GET" && m !== "POST") problems.push(`${rat}: method should be GET or POST (POST for search or GraphQL endpoints). It's how the resource is listed; adding rows goes under add.`);
        else if (m === "POST") out.method = "POST";
      }
      if (spec.body !== undefined) {
        if (out.method !== "POST") problems.push(`${rat}: a body needs method: POST.`);
        else if (!isObject(spec.body)) problems.push(`${rat}.body should be the JSON object sent.`);
        else if (JSON.stringify(spec.body).length > MAX_BODY) problems.push(`${rat}.body is too long.`);
        else out.body = spec.body;
      }
      if (spec.rows !== undefined) {
        if (typeof spec.rows !== "string" || !DOTTED.test(spec.rows)) problems.push(`${rat}: rows should say where the list is in the answer, e.g. results or data.items.`);
        else out.rows = spec.rows;
      }
      if (spec.record !== undefined) {
        if (typeof spec.record !== "boolean") problems.push(`${rat}: record should be true (the answer is one record, e.g. GET /accounts/{id}) or left out.`);
        else if (spec.record && spec.next !== undefined) problems.push(`${rat}: a record is one row, so it has no next page. Leave out next or record.`);
        else if (spec.record) out.record = true;
      }
      if (spec.next !== undefined) {
        const next = checkPaging(spec.next, `${rat}.next`, out.method === "POST", problems);
        if (next) out.next = next;
      }
      if (spec.add !== undefined) {
        const add = checkWrite(spec.add, `${rat}.add`, config.base_url, problems);
        if (add) out.add = add;
      }
      if (spec.item !== undefined) {
        const item = checkById(spec.item, `${rat}.item`, config.base_url, ["path", "row"], problems);
        if (item) out.item = item as ApiItem;
      }
      if (spec.update !== undefined) {
        const update = checkById(spec.update, `${rat}.update`, config.base_url, ["path", "method", "body", "row"], problems);
        if (update) out.update = update as ApiChange;
      }
      if (spec.remove !== undefined) {
        const remove = checkById(spec.remove, `${rat}.remove`, config.base_url, ["path"], problems);
        if (remove) out.remove = remove as ApiRemove;
      }
      const params = checkParams(spec.params, out, rat, problems);
      if (params) out.params = params;
      if (spec.fields !== undefined) {
        const fields = checkFields(spec.fields, rat, problems);
        if (fields) out.fields = fields;
      }
      config.resources[name] = out;
    }

  if (perPerson) {
    const o = c.oauth;
    if (!isObject(o)) problems.push(`${at}: a per-person source needs oauth (authorize_url, token_url, client_id, scopes).`);
    else {
      for (const k of Object.keys(o))
        if (!["authorize_url", "token_url", "client_id", "scopes", "scope_separator", "authorize_params", "client_auth", "account"].includes(k)) problems.push(`${at}.oauth: unknown setting "${k}".`);
      const oauth: Partial<ApiOAuth> = {};
      for (const k of ["authorize_url", "token_url"] as const) {
        const w = typeof o[k] === "string" ? unsafeUrl(o[k].trim()) : "is missing";
        if (w) problems.push(`${at}.oauth: ${k} ${w}.`);
        else oauth[k] = (o[k] as string).trim();
      }
      const id = checkClientId(o.client_id, at, problems);
      if (id) oauth.client_id = id;
      const scopes = checkScopes(o.scopes, at, problems);
      if (scopes) oauth.scopes = scopes;
      if (o.scope_separator !== undefined) {
        if (o.scope_separator !== " " && o.scope_separator !== ",") problems.push(`${at}.oauth: scope_separator should be " " or ",".`);
        else if (o.scope_separator === ",") oauth.scope_separator = ",";
      }
      if (o.authorize_params !== undefined) {
        const RESERVED = new Set(["client_id", "redirect_uri", "state", "response_type", "scope"]);
        if (!isObject(o.authorize_params) || !Object.entries(o.authorize_params).every(([k, v]) => PARAM.test(k) && !RESERVED.has(k) && typeof v === "string" && v.length <= 200))
          problems.push(`${at}.oauth: authorize_params should map extra settings to text (not client_id, redirect_uri, state, response_type or scope).`);
        else if (Object.keys(o.authorize_params).length) oauth.authorize_params = o.authorize_params as Record<string, string>;
      }
      if (o.client_auth !== undefined) {
        if (o.client_auth !== "body" && o.client_auth !== "basic") problems.push(`${at}.oauth: client_auth should be body or basic.`);
        else if (o.client_auth === "basic") oauth.client_auth = "basic";
      }
      if (o.account !== undefined) {
        if (typeof o.account !== "string" || !DOTTED.test(o.account)) problems.push(`${at}.oauth: account should say where the account's email or name is in the token answer, e.g. user.email.`);
        else oauth.account = o.account;
      }
      if (oauth.authorize_url && oauth.token_url && oauth.client_id) config.oauth = oauth as ApiOAuth;
    }
  } else if (c.oauth !== undefined) problems.push(`${at}: oauth is for per-person sources (credentials: per-person).`);

  const names = Object.keys(config.resources);
  return { config: config as unknown as Record<string, unknown>, resources: names, writable: names.filter((n) => takesWrites(config.resources[n]!)), problems };
}

function checkClientId(v: unknown, at: string, problems: string[]): string | null {
  if (typeof v !== "string" || !/^[A-Za-z0-9._~:@-]{4,200}$/.test(v.trim())) return void problems.push(`${at}.oauth: client_id should be your OAuth app's client ID.`), null;
  if (looksLikeCredential(v.trim()) && /secret/i.test(v)) return void problems.push(`${at}.oauth: client_id looks like a client secret; that goes in Secret Manager.`), null;
  return v.trim();
}

function checkScopes(v: unknown, at: string, problems: string[]): string[] | null {
  if (v === undefined) return null;
  const scopes = Array.isArray(v) ? v : typeof v === "string" ? v.split(/\s+/).filter(Boolean) : null;
  if (!scopes || !scopes.every((s) => typeof s === "string" && /^[\x21-\x7e]{1,200}$/.test(s) && !s.includes(","))) return void problems.push(`${at}.oauth: scopes should be a list, e.g. [crm.objects.contacts.read].`), null;
  return scopes.length ? (scopes as string[]) : null;
}

/** A path under base_url, or null (with the problem said). */
function checkPath(v: unknown, baseUrl: string, at: string, example: string, problems: string[]): string | null {
  const path = typeof v === "string" ? v.trim() : "";
  if (!/^\/(?!\/)[^\s#\\]*$/.test(path) || path.length > 1000 || /(^|\/)\.\.?(\/|\?|$)/.test(path) || /%2e|%2f/i.test(path))
    return void problems.push(`${at}: path should be the API path under base_url, starting with / (e.g. ${example}).`), null;
  if (baseUrl && !resolvePath(baseUrl, path)) return void problems.push(`${at}: path leaves base_url.`), null;
  return path;
}

/** Every string in a body template (to find where $row and $row.<field> stand). */
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : isObject(v) ? Object.values(v).flatMap(strings) : [];
const ROW = "$row";
const ROW_FIELD = "$row.";

/** Checks a resource's fields: plain names, each from a place in the row. */
function checkFields(raw: unknown, at: string, problems: string[]): Record<string, string> | null {
  if (!isObject(raw) || !Object.keys(raw).length) return void problems.push(`${at}.fields should map a plain name to where it is in each row, e.g. { email: properties.email }.`), null;
  if (Object.keys(raw).length > MAX_FIELDS) return void problems.push(`${at}.fields: at most ${MAX_FIELDS} fields.`), null;
  const out: Record<string, string> = {};
  for (const [name, path] of Object.entries(raw)) {
    if (!FIELD_NAME.test(name) || notData(name)) problems.push(`${at}.fields: "${name}" should be a plain name: letters, digits and _, not starting with a digit.`);
    else if (typeof path !== "string" || !FIELD_PATH.test(path) || path.split(".").some(notData))
      problems.push(`${at}.fields.${name} should say where it is in each row, e.g. properties.email, or labels.*.name for each item of a list.`);
    else out[name] = path;
  }
  return Object.keys(out).length === Object.keys(raw).length ? out : null;
}

function checkWrite(raw: unknown, at: string, baseUrl: string, problems: string[]): ApiWrite | null {
  const spec = typeof raw === "string" ? { path: raw } : raw;
  if (!isObject(spec)) return void problems.push(`${at} should be a path (e.g. /v1/contacts), or settings with a path.`), null;
  for (const k of Object.keys(spec))
    if (!["path", "body", "row"].includes(k))
      problems.push(k === "method" ? `${at}: new rows are always sent with POST; leave method out.` : `${at}: unknown setting "${k}" (add takes path, body and row).`);
  const out: ApiWrite = { path: "" };
  const path = checkPath(spec.path, baseUrl, at, "/crm/v3/objects/contacts", problems);
  if (path) out.path = path;
  if (spec.body !== undefined && checkBody(spec.body, at, problems)) out.body = spec.body;
  if (spec.row !== undefined && spec.row !== "") {
    if (typeof spec.row !== "string" || !DOTTED.test(spec.row)) problems.push(`${at}: row should say where the new row is in the answer, e.g. data.issueCreate.issue (or leave it out if the answer is the row).`);
    else out.row = spec.row;
  }
  return path ? out : null;
}

/** Whether a body template is a JSON object with $row once, or $row.<field> wherever values go. */
function checkBody(body: unknown, at: string, problems: string[]): boolean {
  if (!isObject(body)) return void problems.push(`${at}.body should be the JSON object sent, with $row where the tool's values go, e.g. { properties: $row }.`), false;
  if (JSON.stringify(body).length > MAX_BODY) return void problems.push(`${at}.body is too long.`), false;
  const slots = strings(body).filter((x) => x === ROW || x.startsWith(ROW_FIELD));
  const whole = slots.filter((x) => x === ROW).length;
  const bad = slots.find((x) => x !== ROW && (!FIELD_NAME.test(x.slice(ROW_FIELD.length)) || notData(x.slice(ROW_FIELD.length))));
  if (bad) return void problems.push(`${at}.body: ${bad} should be $row.<field>, with the field's plain name.`), false;
  if (whole > 1 || (whole === 1 && slots.length > 1) || slots.length === 0)
    return void problems.push(`${at}.body should have $row once, where all the tool's values go (e.g. { properties: $row }), or $row.<field> where each one goes (e.g. { properties: { email: $row.email } }).`), false;
  return true;
}

/** item, update or remove: a path with {id} in it, and the settings each takes. */
function checkById(raw: unknown, at: string, baseUrl: string, takes: string[], problems: string[]): ApiItem | ApiChange | ApiRemove | null {
  const spec = typeof raw === "string" ? { path: raw } : raw;
  const example = "/crm/v3/objects/contacts/{id}";
  if (!isObject(spec)) return void problems.push(`${at} should be a path with {id} in it (e.g. ${example}), or settings with one.`), null;
  for (const k of Object.keys(spec)) if (!takes.includes(k)) problems.push(`${at}: unknown setting "${k}" (it takes ${takes.join(", ")}).`);
  const path = checkPath(spec.path, baseUrl, at, example, problems);
  const hasId = !!path && placeholders(path).includes("id");
  if (path && !hasId) problems.push(`${at}: path should have {id} where the row's id goes, e.g. ${example}.`);
  const out: Record<string, unknown> = { path };
  if (takes.includes("method") && spec.method !== undefined) {
    const m = typeof spec.method === "string" ? spec.method.toUpperCase() : "";
    if (m === "PUT") out.method = "PUT";
    else if (m !== "PATCH") problems.push(`${at}: method should be PATCH (the default) or PUT.`);
  }
  if (takes.includes("body") && spec.body !== undefined && checkBody(spec.body, at, problems)) out.body = spec.body;
  if (takes.includes("row") && spec.row !== undefined && spec.row !== "") {
    if (typeof spec.row !== "string" || !DOTTED.test(spec.row)) problems.push(`${at}: row should say where the row is in the answer, e.g. data (or leave it out if the answer is the row).`);
    else out.row = spec.row;
  }
  return hasId ? (out as unknown as ApiItem) : null;
}

/**
 * The body for adding `row`: the template with $row replaced by the tool's values, and each
 * $row.<field> by that one value (left out when the tool gave none), or the row itself.
 */
export function fillRow(template: unknown, row: unknown): unknown {
  if (template === undefined) return row;
  const gone = Symbol("left out");
  const values = isObject(row) ? row : {};
  const fill = (v: unknown): unknown => {
    if (v === ROW) return row;
    if (typeof v === "string" && v.startsWith(ROW_FIELD)) {
      const k = v.slice(ROW_FIELD.length);
      return !notData(k) && Object.hasOwn(values, k) && values[k] !== undefined ? values[k] : gone;
    }
    if (Array.isArray(v)) return v.map(fill).map((x) => (x === gone ? null : x));
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)] as const).filter(([, x]) => x !== gone));
    return v;
  };
  const out = fill(template);
  return out === gone ? null : out;
}

/**
 * The row as a change or addition would leave it, for checking row rules: every one of these must meet
 * the rule, because what a tool sends isn't always under the names the rule uses. `before` is the row
 * as it is (null when adding). Refused where Kuriko can't tell what would be written.
 */
export function writtenRows(r: Pick<ApiResource, "add" | "update" | "fields">, before: Record<string, unknown> | null, values: Record<string, unknown>): { rows: Record<string, unknown>[] } | { refused: string } {
  const template = (before ? r.update : r.add)?.body;
  const asSent = { ...before, ...values };
  const sent = fillRow(template, values);
  // The tool's values go out as they are (no body, or $row in it), so a resource with fields has its
  // own names for the rule, and the source's names for what's sent. Only a key that is both is checkable.
  if (r.fields && sendsWhole(template)) {
    const paths = r.fields;
    const unclear = Object.keys(values).filter((k) => !Object.hasOwn(paths, k) || paths[k]!.split(".").at(-1) !== k);
    if (unclear.length) return { refused: `Kuriko can't tell which of its fields ${unclear.map((k) => `"${k}"`).join(", ")} would change` };
  }
  const rows = [asSent];
  // What goes out, read back by the names the rule uses, where it has any of them.
  if (isObject(sent)) {
    const out = merged(r.fields ? {} : (before ?? {}), sent);
    if (!r.fields) rows.push(out);
    else {
      const named = Object.fromEntries(Object.entries(r.fields).map(([name, path]) => [name, at(out, path.split("."))] as const).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length)));
      rows.push({ ...asSent, ...named });
    }
  }
  // A key with a dot in it can stand for a nested value in a rule; where the row really has that
  // nested value, it's the one that counts.
  for (const row of [...rows]) {
    const dotted = Object.keys(row).filter((k) => k.includes(".") && !(before && Object.hasOwn(before, k)) && pick(row, k) !== undefined);
    if (dotted.length) rows.push(Object.fromEntries(Object.entries(row).filter(([k]) => !dotted.includes(k))));
  }
  return { rows };
}

/** Whether a body sends the tool's values whole: no body, or $row somewhere in it. */
function sendsWhole(template: unknown): boolean {
  if (template === undefined || template === ROW) return true;
  if (Array.isArray(template)) return template.some(sendsWhole);
  return isObject(template) && Object.values(template).some((v) => v !== undefined && sendsWhole(v));
}

/** `over` laid on `under`: objects together, anything else replaced. */
function merged(under: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  return { ...under, ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, isObject(v) && isObject(under[k]) ? merged(under[k] as Record<string, unknown>, v) : v])) };
}

/**
 * A row as its resource's fields name it: only those fields, each from its place in the row (a list
 * for a place with *), null where the row has nothing there. Without fields, the row as it is.
 */
export function mapFields(row: Record<string, unknown>, fields: Record<string, string> | undefined): Record<string, unknown> {
  if (!fields) return row;
  return Object.fromEntries(Object.entries(fields).map(([name, path]) => [name, at(row, path.split(".")) ?? null]));
}

/** The value at a path, following own properties only; * maps the rest of the path over a list. */
function at(v: unknown, path: string[]): unknown {
  const star = path.indexOf("*");
  if (star === -1) return pick(v, path.join("."));
  const list = star === 0 ? v : pick(v, path.slice(0, star).join("."));
  return Array.isArray(list) ? list.map((x) => at(x, path.slice(star + 1)) ?? null) : undefined;
}

/** An `api` connector's stored config, typed. */
export const apiConfig = (stored: Record<string, unknown>): ApiConfig => stored as unknown as ApiConfig;

function checkPaging(raw: unknown, at: string, post: boolean, problems: string[]): ApiPaging | null {
  const bad = (m: string) => (problems.push(`${at}: ${m}`), null);
  if (raw === "link") return "link";
  if (!isObject(raw)) return bad("should be link, or { cursor, param }, { cursor, body }, { url }, { page } or { offset }.");
  const keys = Object.keys(raw);
  const dotted = (k: string) => typeof raw[k] === "string" && DOTTED.test(raw[k] as string);
  const param = (k: string) => typeof raw[k] === "string" && PARAM.test(raw[k] as string);
  if ("cursor" in raw) {
    if (keys.some((k) => !["cursor", "param", "body", "more"].includes(k))) return bad("a cursor takes cursor, param or body, and more.");
    if (!dotted("cursor")) return bad("cursor should say where the next cursor is in the answer, e.g. paging.next.after.");
    if (("param" in raw) === ("body" in raw)) return bad("say where the cursor goes: param (a query parameter) or body (a field in a POST's body).");
    if ("param" in raw && !param("param")) return bad("param should be a query parameter name, e.g. after.");
    if ("body" in raw && (!post || !dotted("body"))) return bad(post ? "body should be the field it goes in, e.g. variables.after." : "body needs method: POST.");
    if ("more" in raw && !dotted("more")) return bad("more should say where the has-more flag is, e.g. has_more.");
    return { cursor: raw.cursor as string, ...("param" in raw ? { param: raw.param as string } : { body: raw.body as string }), ...("more" in raw ? { more: raw.more as string } : {}) };
  }
  if ("url" in raw) return keys.length === 1 && dotted("url") ? { url: raw.url as string } : bad("url should say where the next page's URL is in the answer, e.g. links.next.");
  if ("page" in raw) {
    if (keys.some((k) => k !== "page" && k !== "start") || !param("page")) return bad("page should be the page-number parameter, e.g. page.");
    if ("start" in raw && (typeof raw.start !== "number" || !Number.isInteger(raw.start) || raw.start < 0)) return bad("start should be the first page's number (0 or 1).");
    return { page: raw.page as string, ...(raw.start !== undefined && raw.start !== 1 ? { start: raw.start as number } : {}) };
  }
  if ("offset" in raw) return keys.length === 1 && param("offset") ? { offset: raw.offset as string } : bad("offset should be the offset parameter, e.g. offset.");
  return bad("should be link, or { cursor, param }, { cursor, body }, { url }, { page } or { offset }.");
}

