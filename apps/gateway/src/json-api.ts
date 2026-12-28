// A JSON API as a Kuriko data source, read (and written, where a resource says how) the way its
// connector describes in policy.yaml (the `api` kind: packages/access/src/api-source.ts). It lists a
// resource page by page, picks the rows out of each answer, and keeps only rows the person's row
// rules allow (the API can't filter for Kuriko).
//
// The credential goes only to base_url: every request, including next-page URLs the API itself hands
// back, is checked against it, and redirects aren't followed (they'd carry the credential elsewhere).
import { fillRow, mapFields, pick, place, resolvePath, rowMatches, within, type ApiConfig, type ApiResource, type Row, type RowCondition } from "@kuriko/access";
import { MAX_ROWS } from "./max-rows.ts";

/** The most pages one read follows. A read with a row rule can scan this many before giving up. */
export const MAX_PAGES = 200;
const TIMEOUT_MS = 30_000;

export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** How a request signs in: the connector's shared secret (as its auth says), or a person's OAuth token. */
export type ApiCredential = { secret: string } | { token: string };

function authHeader(cfg: ApiConfig, cred: ApiCredential): [string, string] {
  if ("token" in cred) return ["authorization", `Bearer ${cred.token}`];
  const auth = cfg.auth ?? "bearer";
  if (auth === "bearer") return ["authorization", `Bearer ${cred.secret}`];
  if (auth === "basic") return ["authorization", `Basic ${Buffer.from(cred.secret).toString("base64")}`];
  return [auth.slice("header ".length).toLowerCase(), cred.secret];
}

/** The URL Link: rel="next" points at, if any. */
export function linkNext(header: string | null): string | null {
  for (const part of header?.split(",") ?? []) {
    const m = /<([^>]+)>\s*;(.*)$/.exec(part.trim());
    if (m && /(^|;)\s*rel="?([^";]*\s)?next(\s[^";]*)?"?\s*(;|$)/i.test(m[2]!)) return m[1]!;
  }
  return null;
}

/** An API's own error message, from the usual places. */
function message(body: unknown, status: number): string {
  const m = pick(body, "message") ?? pick(body, "error.message") ?? pick(body, "error_description") ?? pick(body, "errors.0.message") ?? pick(body, "error");
  return typeof m === "string" ? m.slice(0, 300) : String(status);
}

export function createJsonApi(name: string, cfg: ApiConfig, cred: ApiCredential, fetcher: typeof fetch = fetch) {
  const [authName, authValue] = authHeader(cfg, cred);
  // Lowercased, so a configured Accept replaces Kuriko's default instead of joining it.
  const custom = Object.fromEntries(Object.entries(cfg.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

  async function send(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: URL, body: unknown): Promise<{ out: unknown; link: string | null }> {
    const sends = method !== "GET" && method !== "DELETE";
    // Checked again here, whatever built the URL: the credential only goes to base_url.
    if (!within(cfg.base_url, url)) throw new ApiError(502, `${name} pointed Kuriko at ${url.origin}, which isn't its base_url; Kuriko only sends the credential to ${cfg.base_url}.`);
    let res: Response;
    try {
      res = await fetcher(url.toString(), {
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          accept: "application/json",
          "user-agent": "kuriko",
          ...custom,
          [authName]: authValue,
          ...(sends ? { "content-type": "application/json" } : {}),
        },
        body: sends ? JSON.stringify(body ?? {}) : undefined,
      });
    } catch (e) {
      throw new ApiError(502, `${name} didn't answer (${e instanceof Error ? e.message : e}).`);
    }
    const text = await res.text().catch(() => "");
    let out: unknown;
    try {
      out = text ? JSON.parse(text) : undefined;
    } catch {
      out = undefined;
    }
    if (res.status >= 300 && res.status < 400)
      throw new ApiError(502, `${name} redirected ${url.pathname} elsewhere; Kuriko doesn't follow redirects with a credential. Point base_url or the path at where it ends up.`);
    if (res.status === 401 || res.status === 403) throw new ApiError(res.status === 401 ? 401 : 403, `${name} didn't accept Kuriko's credential (${message(out, res.status)}).`);
    if (res.status === 404) throw new ApiError(404, `${name} has nothing at ${url.pathname} (${message(out, res.status)}). Check the resource's path in policy.yaml.`);
    if (res.status === 429) throw new ApiError(429, `${name} is limiting how fast Kuriko asks. Try again in a minute.`);
    if (!res.ok) throw new ApiError(res.status >= 500 ? 502 : 400, `${name}: ${message(out, res.status)}`);
    // A change or removal may answer with nothing (204); a read must answer with JSON.
    if (out === undefined && (method === "GET" || method === "POST" || text)) throw new ApiError(502, `${name} didn't answer ${url.pathname} with JSON.`);
    return { out, link: res.headers.get("link") };
  }

  /**
   * The rows in one answer. Each is an object; anything else is put in { value }. With fields, each
   * is only those fields, named as the resource says, before any row rule or mask sees it.
   * An answer that's one object (GET /accounts/{id}) is one row. One with a list inside it is one row
   * only with record: true; without it, it's most likely a list's wrapper that rows should point to,
   * so it's refused, saying which, rather than read as a single row.
   */
  function rowsOf(r: ApiResource, out: unknown, resource: string): Row[] {
    const found = pick(out, r.rows);
    const object = found && typeof found === "object" && !Array.isArray(found) ? (found as Record<string, unknown>) : null;
    if (object && (r.record || !wrapsList(object))) {
      // GraphQL answers 200 with errors and no data: an error, even where the answer is a record.
      const errors = pick(out, "errors");
      if (Array.isArray(errors) && errors.length) throw new ApiError(400, `${name}: ${message(out, 400)}`);
      return [mapFields(object as Row, r.fields) as Row];
    }
    const list = found;
    if (!Array.isArray(list)) {
      // GraphQL answers 200 with errors and no data.
      const errors = pick(out, "errors");
      if (Array.isArray(errors) && errors.length) throw new ApiError(400, `${name}: ${message(out, 400)}`);
      const keys = out && typeof out === "object" ? Object.keys(out).slice(0, 12).join(", ") : typeof out;
      const inner = object && Object.keys(object).find((k) => Array.isArray(object[k]));
      throw new ApiError(
        502,
        inner
          ? `${name}'s answer for ${resource} has a list at ${inner}${r.rows ? ` (inside ${r.rows})` : ""}. If that's the rows, set rows: ${r.rows ? `${r.rows}.` : ""}${inner} in policy.yaml; if the answer is one record, set record: true.`
          : `${name}'s answer for ${resource} has no list at ${r.rows ?? "the top"} (it has: ${keys}). Fix rows in policy.yaml.`,
      );
    }
    return list.map((x) => mapFields(x && typeof x === "object" && !Array.isArray(x) ? (x as Row) : { value: x }, r.fields) as Row);
  }

  /** An object with a list in it, at its top: a list's wrapper ({ data: [...] }) more than a record. */
  function wrapsList(o: Record<string, unknown>) {
    return Object.values(o).some(Array.isArray);
  }

  return {
    /**
     * The rows the person may see (up to `limit`), following the API's paging. `where`: row rules,
     * applied here as each page arrives. `more`: it stopped at MAX_PAGES with pages left.
     */
    async list(resource: string, r: ApiResource, where: RowCondition[] | null = null, limit = MAX_ROWS): Promise<{ rows: Row[]; more: boolean }> {
      const first = resolvePath(cfg.base_url, r.path);
      if (!first) throw new ApiError(400, `${resource}'s path leaves ${cfg.base_url}.`);
      const rows: Row[] = [];
      let url = first;
      let body = r.body;
      let seen = 0;
      const cursors = new Set<string>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const { out, link } = await send(r.method ?? "GET", url, body);
        const got = rowsOf(r, out, resource);
        seen += got.length;
        rows.push(...(where ? got.filter((row) => where.some((c) => rowMatches(row, c))) : got));
        if (rows.length >= limit) return { rows: rows.slice(0, limit), more: false };

        const next = r.next;
        if (!next) return { rows, more: false };
        let to: URL | null = null;
        if (next === "link" || "url" in next) {
          const n = next === "link" ? linkNext(link) : pick(out, next.url);
          if (typeof n !== "string" || !n) return { rows, more: false };
          to = new URL(n, url);
          if (!within(cfg.base_url, to)) throw new ApiError(502, `${name}'s next page is at ${to.origin}, outside its base_url; Kuriko only sends the credential to ${cfg.base_url}.`);
        } else if ("cursor" in next) {
          const c = pick(out, next.cursor);
          if (next.more && !pick(out, next.more)) return { rows, more: false };
          if ((typeof c !== "string" && typeof c !== "number") || c === "" || cursors.has(String(c))) return { rows, more: false };
          cursors.add(String(c));
          if (next.param) {
            to = new URL(first);
            to.searchParams.set(next.param, String(c));
          } else {
            to = first;
            body = place(r.body, next.body!, c);
          }
        } else {
          if (!got.length) return { rows, more: false };
          to = new URL(first);
          if ("page" in next) to.searchParams.set(next.page, String((next.start ?? 1) + page + 1));
          else to.searchParams.set(next.offset, String(seen));
        }
        url = to;
      }
      return { rows, more: true };
    },

    /** One row by its {id} (already in r.item's path), as its fields name it. Callers must authorize first. */
    async item(resource: string, r: ApiResource): Promise<Row> {
      if (!r.item) throw new ApiError(400, `${name}'s ${resource} has no item: Kuriko can't read one row to check it.`);
      const url = resolvePath(cfg.base_url, r.item.path);
      if (!url) throw new ApiError(400, `${resource}'s item path leaves ${cfg.base_url}.`);
      const row = pick((await send("GET", url, undefined)).out, r.item.row);
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new ApiError(502, `${name}'s answer for one of ${resource} has no row at ${r.item.row ?? "the top"}. Fix item.row in policy.yaml.`);
      return mapFields(row as Row, r.fields) as Row;
    },

    /** Changes one row (its {id} already in r.update's path); hands back the changed row, or null if the API sends none. Callers must check first. */
    async update(resource: string, r: ApiResource, values: Record<string, unknown>): Promise<Row | null> {
      if (!r.update) throw new ApiError(400, `${name}'s ${resource} can't be changed: its connector in policy.yaml has no update for it.`);
      const url = resolvePath(cfg.base_url, r.update.path);
      if (!url) throw new ApiError(400, `${resource}'s update path leaves ${cfg.base_url}.`);
      const row = pick((await send(r.update.method ?? "PATCH", url, fillRow(r.update.body, values))).out, r.update.row);
      return row && typeof row === "object" && !Array.isArray(row) ? (mapFields(row as Row, r.fields) as Row) : null;
    },

    /** Removes one row (its {id} already in r.remove's path). Callers must check first. */
    async remove(resource: string, r: ApiResource): Promise<void> {
      if (!r.remove) throw new ApiError(400, `${name}'s ${resource} can't be removed from: its connector in policy.yaml has no remove for it.`);
      const url = resolvePath(cfg.base_url, r.remove.path);
      if (!url) throw new ApiError(400, `${resource}'s remove path leaves ${cfg.base_url}.`);
      await send("DELETE", url, undefined);
    },

    /** Adds one row, as the resource's add describes, and hands back the new row. Callers must authorize write first. */
    async add(resource: string, r: ApiResource, values: Record<string, unknown>): Promise<Row> {
      if (!r.add) throw new ApiError(400, `${name}'s ${resource} doesn't take new rows: its connector in policy.yaml has no add for it.`);
      const url = resolvePath(cfg.base_url, r.add.path);
      if (!url) throw new ApiError(400, `${resource}'s add path leaves ${cfg.base_url}.`);
      const { out } = await send("POST", url, fillRow(r.add.body, values));
      const row = pick(out, r.add.row);
      return mapFields(row && typeof row === "object" && !Array.isArray(row) ? (row as Row) : { value: row ?? null }, r.fields) as Row;
    },
  };
}
