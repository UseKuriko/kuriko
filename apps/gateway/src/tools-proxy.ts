// Opening a tool: people reach tools only through here, signed in, and only tools they can see.
//
//   <tool's own address>/t/<tool>/...   the tool (its published version, or the owner's chosen preview)
//   POST <tool's own address>/t/_pass   kuriko-web hands over a short-lived pass for that one tool
//   <tool's own address>/t/_pass/check  then: on into the tool if the browser kept the pass's cookie,
//                                       else a page saying the browser blocked it
//   <gateway>/t/<tool>/...              old links: navigations go to kuriko-web's /open, which
//                                       sends them on to the tool's own address; nothing else is served
//
// Every tool has its own address (origin.ts), never kuriko-web's and never another tool's. Browsers
// keep origins apart, so a tool's JavaScript can't read another tool's pages, use its sign-in or call
// its data as the person looking, and never runs where Kuriko's session and admin pages live. Which
// tool a request is for comes from the host it arrived on; a path naming any other tool is refused.
// Nothing on these origins acts on cookies except this proxy, whose pass cookie is HttpOnly and
// never reaches a tool.
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { PREVIEWS_KEPT, type CloudAdapter } from "@kuriko/adapter-core";
import { canBuildTool, canSee, resolvePrincipal, type Principal } from "@kuriko/access";
import { getDeployment, latestReadyDeployment, loadPolicy, recordAudit, toolByOrigin, withDirectoryTeams, type Sql, type Tool } from "@kuriko/db";
import type { VerifyAccessToken } from "./auth.ts";
import { requestOrigin } from "./origins.ts";
import { handleStore } from "./store.ts";
import type { ConnectorReader } from "./connectors.ts";
import { noActivity, type Activity } from "./activity.ts";

export interface ToolsProxyOptions {
  sql: Sql;
  cloud: CloudAdapter;
  /** Verifies passes from kuriko-web (audience <gateway>/t). */
  verifyPass: VerifyAccessToken;
  /** kuriko-web, where people sign in, and the only page allowed to show tools in a frame. */
  webUrl: string;
  /** This gateway's own address. Tools are never served here, only at their own addresses. */
  publicUrl: string;
  /** Company data sources, for tools that declared they use them. */
  connectors: ConnectorReader;
  log: (msg: string) => void;
  /** Counts how tools are used, for their Analytics pages. */
  activity?: Activity;
}

/**
 * Kuriko's own cookies on a tool's address. Over https they're __Host- cookies: browsers only accept
 * those with Secure, Path=/ and no Domain, so a page on another host can never plant or replace one
 * by setting a cookie for a parent domain. That rules out Path=/t/<id>/, so the preview choice carries
 * the tool in its name instead. Plain http (local) can't use them.
 */
const cookieNames = (secure: boolean) => ({
  pass: secure ? "__Host-kuriko_pass" : "kuriko_pass",
  /** Which tool this browser's storage at the address belongs to, where the address was a removed tool's. */
  site: secure ? "__Host-kuriko_site" : "kuriko_site",
  preview: (toolId: string) => (secure ? `__Host-kuriko_preview.${toolId}` : "kuriko_preview"),
  path: (toolPrefix: string) => (secure ? "/" : `${toolPrefix}/`),
  passPath: secure ? "/" : "/t/",
});
/** localhost or a name under it, with any port: a secure context to browsers even over plain http. */
const isLocalhost = (host: string | undefined) => !!host && /^([a-z0-9-]+\.)*localhost(:\d+)?$/i.test(host);
/** Kuriko's cookies in either form: never forwarded to a tool, and never accepted from one. */
const isKurikoCookie = (name: string) => /^(__host-)?kuriko_/i.test(name);
const PREVIEW_PARAM = "kuriko-preview";
/** Where a newly accepted pass checks its cookie was kept. Under /t/, so the pass cookie's path covers it. */
const PASS_CHECK = "/t/_pass/check";
const TOOL_PATH = /^\/t\/([a-z]([a-z0-9-]{0,38}[a-z0-9])?)(\/.*)?$/;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const UPSTREAM_TIMEOUT_MS = 120_000;

/**
 * What a tool's pages may load and connect to: their own address, and nothing outside it. A tool's
 * code runs in each viewer's browser with that viewer's access, so without this it could send what
 * they see anywhere (the server side is closed by the tools' network). Inline and eval'd scripts are
 * allowed: they don't by themselves reach anywhere.
 *
 * Browsers don't let a policy stop everything: a page can still send the viewer to another address
 * (navigating, a new window, a link). docs/security/threat-model.md says what's left.
 */
export function toolPagePolicy(webOrigin: string) {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "frame-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    // kuriko-web too: a form sent after the sign-in pass ran out is redirected there to sign in.
    `form-action 'self' ${webOrigin}`,
    "webrtc 'block'",
    // Only Kuriko's own pages may show a tool in a frame (no clickjacking from anywhere else).
    `frame-ancestors 'self' ${webOrigin}`,
  ].join("; ");
}

/**
 * Response headers a tool may not send: each can make the browser contact an address of the tool's
 * choosing, outside what its page's policy covers (reports, early connections, timed redirects).
 */
// Service-Worker-Allowed would let a tool's worker control the whole address, past its own /t/<id>/
// (and a later tool's, were the address ever given to another). Clear-Site-Data is Kuriko's to send.
const NOT_FROM_TOOLS = ["content-security-policy-report-only", "report-to", "reporting-endpoints", "nel", "link", "refresh", "x-dns-prefetch-control", "service-worker-allowed", "clear-site-data"];

/** A tool's own Content-Security-Policy, without the directives that report to an address. It can only narrow Kuriko's. */
export const withoutReporting = (policy: string) =>
  policy
    .split(",")
    .map((p) => p.split(";").filter((d) => !/^\s*report-(uri|to)(\s|$)/i.test(d)).join(";").trim())
    .filter(Boolean)
    .join(", ");

export function createToolsProxy(o: ToolsProxyOptions) {
  const activity = o.activity ?? noActivity;
  const secure = (req: IncomingMessage) => req.headers["x-forwarded-proto"] === "https" || o.webUrl.startsWith("https:");
  const webOrigin = new URL(o.webUrl).origin;
  const gatewayOrigin = new URL(o.publicUrl).origin;
  /**
   * Kuriko shows tools inside its own page, where a tool's address is a cross-site frame. Partitioned
   * cookies (CHIPS) work there, and only there: the cookie set inside Kuriko's page is kept apart
   * from every other site's, so it can't follow anyone around. Running locally too: browsers treat
   * localhost as secure even over plain http, and a tool's address (t-….localhost) is another site
   * from kuriko-web's (localhost), so a Lax cookie is refused in the frame and the tool goes round
   * sign-in in a loop. Only plain http anywhere else (no browser would keep a Secure cookie) is Lax.
   */
  const attrs = (req: IncomingMessage) => (secure(req) || isLocalhost(req.headers.host) ? "; HttpOnly; Secure; SameSite=None; Partitioned" : "; HttpOnly; SameSite=Lax");
  const notShared = (res: ServerResponse, toolId: string) =>
    page(res, 404, "Not shared with you", `There's no tool called “${escape(toolId)}” that you can open. If someone sent you this link, ask them to share it.`);

  return async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    // Everything served on a tool's address, Kuriko's own pages included, gets the tools' policy.
    res.setHeader("content-security-policy", toolPagePolicy(webOrigin));
    res.setHeader("x-dns-prefetch-control", "off");
    const unsafe = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const origin = req.headers.origin;
    const m = TOOL_PATH.exec(url.pathname);

    // ---------------------------------------------------------------- which address is this
    const here = requestOrigin(o.publicUrl, req.headers.host);
    if (here === gatewayOrigin) {
      // The gateway's own address serves no tool. An old link (from before tools had their own
      // addresses) still works: kuriko-web signs the person in and sends them to the tool's address.
      if (m && m[1] !== "_pass" && (req.method === "GET" || req.method === "HEAD") && isNavigation(req))
        return redirect(res, 302, `${o.webUrl}/open/${m[1]}?to=${encodeURIComponent(url.pathname + url.search)}`);
      return page(res, 404, "Nothing here", "Tools open at their own address. Open this one from Kuriko.");
    }
    const tool = here ? await toolByOrigin(o.sql, here) : null;
    if (!tool) return page(res, 404, "Nothing here", "That isn't a Kuriko tool address.");

    if (url.pathname === "/t/_pass") {
      // Exactly Kuriko's page (which sends its origin), never "null" or none: otherwise any site could
      // post its own pass from your browser and sign you in to tools as someone else.
      if (origin !== webOrigin) return page(res, 403, "Not allowed", "Sign-ins only come from Kuriko.");
      return acceptPass(req, res, tool);
    }
    if (url.pathname === PASS_CHECK) return passCheck(req, res, url, tool);
    // The pass cookie goes along with cross-site requests (it has to, inside Kuriko's frame), so
    // changes are only accepted from the tool's own pages: no cross-site request forgery.
    if (unsafe && origin && origin !== tool.origin) return page(res, 403, "Not allowed", "Requests that change things must come from the tool itself.");

    if (!m) {
      // The bare address (someone typed or shared it): the tool lives under /t/<id>/.
      if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) return redirect(res, 302, `/t/${tool.id}/`);
      return page(res, 404, "Nothing here", "That isn't a Kuriko tool address.");
    }
    const toolId = m[1]!;
    // This address is this tool's alone. A path naming another tool gets what a tool nobody shared
    // with you gets, so one tool's page can't reach another, nor learn whether it exists.
    if (toolId !== tool.id) return notShared(res, toolId);
    const prefix = `/t/${toolId}`;
    // Relative links in a tool only work under a trailing slash.
    if (!m[3]) return redirect(res, 308, `${prefix}/${url.search}`);

    const cookies = parseCookies(req.headers.cookie);
    const names = cookieNames(secure(req));
    // ---------------------------------------------------------------- an address another tool had
    // Cookies are safe already (a tool's live under /t/<its id>/, ids are never reused, and a pass
    // names its tool), but local storage, IndexedDB, caches and service workers belong to the whole
    // address. The first time a browser opens this tool here, they're cleared before any of its
    // pages run, and a cookie remembers that this browser's storage here is this tool's now.
    if (tool.originReused && cookies.get(names.site) !== tool.id) {
      if (!isNavigation(req)) return page(res, 409, "Reload the page", "This tool's address was another tool's before. Reload the page to open it.");
      res.setHeader("clear-site-data", '"cache", "storage"');
      res.setHeader("set-cookie", `${names.site}=${tool.id}; Path=/; Max-Age=${10 * 365 * 86400}${attrs(req)}`);
      return redirect(res, 303, `${url.pathname}${url.search}`);
    }

    // ---------------------------------------------------------------- who is this
    const PREVIEW = names.preview(toolId);
    const previewPath = names.path(prefix);
    let p: Principal;
    try {
      const pass = cookies.get(names.pass);
      if (!pass) throw new Error("no pass");
      const [claims, policy] = await Promise.all([o.verifyPass(pass), loadPolicy(o.sql)]);
      if (claims.tool !== toolId) throw new Error("a pass for another tool");
      p = await withDirectoryTeams(o.sql, resolvePrincipal(claims, policy));
    } catch {
      // Not signed in (or the pass expired): kuriko-web signs them in and sends them straight back.
      // Calls from a tool's code get a plain 401 instead; the SDK reloads the page to sign in.
      if (m[3].startsWith("/_kuriko/")) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "signed out" }));
      if (req.method === "GET" || req.method === "HEAD") {
        return redirect(res, 302, `${o.webUrl}/open/${toolId}?to=${encodeURIComponent(url.pathname + url.search)}`);
      }
      return page(res, 401, "Signed out", "Your Kuriko sign-in expired. Reload the page to sign in again.");
    }

    // ---------------------------------------------------------------- may they see it
    const navigation = isNavigation(req);
    if (!canSee(p, tool)) {
      if (navigation) {
        await recordAudit(o.sql, { actor: p.email, action: "open", target: toolId, result: "denied" });
        activity.note(toolId, p.email, "denied");
      }
      // Same answer whether it's missing or not shared, so a tool's existence doesn't leak.
      return notShared(res, toolId);
    }
    // Its owner, an admin or a builder: they can try out previews.
    const owner = canBuildTool(p, tool);
    // Someone trying out a preview isn't using the tool: their analytics count the published version.
    const counted = !(owner && cookies.get(PREVIEW));

    // Kuriko's own endpoints for the tool's pages: who's here, and the tool's records.
    if (m[3].startsWith("/_kuriko/")) {
      if (counted) activity.note(toolId, p.email, "seen");
      const onAction = counted ? () => activity.note(toolId, p.email, "action") : () => {};
      return handleStore(req, res, { sql: o.sql, p, tool, path: m[3].slice("/_kuriko/".length), url, connectors: o.connectors, webUrl: o.webUrl, gatewayUrl: o.publicUrl, onAction });
    }

    // ?kuriko-preview=<deploy> switches this browser to a preview (owners and builders only); =off switches back.
    const asked = url.searchParams.get(PREVIEW_PARAM);
    if (asked !== null) {
      url.searchParams.delete(PREVIEW_PARAM);
      const cookie =
        asked === "off" || !owner
          ? `${PREVIEW}=; Path=${previewPath}; Max-Age=0${attrs(req)}`
          : `${PREVIEW}=${encodeURIComponent(asked)}; Path=${previewPath}${attrs(req)}`;
      res.setHeader("set-cookie", cookie);
      return redirect(res, 303, `${url.pathname}${url.search}`);
    }

    // ---------------------------------------------------------------- which version
    let target: string | null = null;
    let preview: string | null = null;
    const chosen = owner ? cookies.get(PREVIEW) : undefined;
    const d = chosen ? await getDeployment(o.sql, toolId, chosen) : null;
    if (chosen && d?.revisionId && d.revisionId === tool.liveRevision) {
      // That preview has been published since: it's simply the live version now.
      res.setHeader("set-cookie", `${PREVIEW}=; Path=${previewPath}; Max-Age=0${attrs(req)}`);
    }
    if (chosen && !(d?.revisionId && d.revisionId === tool.liveRevision)) {
      if (d?.state !== "ready" || !d.previewUrl) {
        const why = d?.state === "ready"
          ? `Preview ${escape(chosen)} of ${escape(tool.name)} is older than the newest ${PREVIEWS_KEPT}, so it can't be opened any more. It can still be published, or its files deployed again.`
          : `Preview ${escape(chosen)} of ${escape(tool.name)} isn't ready (or doesn't exist).`;
        return page(res, 404, "Preview not available", why, [
          [`${prefix}/?${PREVIEW_PARAM}=off`, "Open the published version"],
        ]);
      }
      target = d.previewUrl;
      preview = d.id;
    } else if (tool.liveUrl) {
      target = tool.liveUrl;
    } else {
      const latest = owner ? await latestReadyDeployment(o.sql, toolId) : null;
      return page(
        res,
        404,
        `${tool.name} isn't published yet`,
        owner
          ? "Nobody can open it until you publish a version (ask Claude to publish it)."
          : "Its owner hasn't published it yet.",
        latest ? [[`${prefix}/?${PREVIEW_PARAM}=${latest.id}`, "Open your latest preview"]] : [],
      );
    }

    if (navigation) await recordAudit(o.sql, { actor: p.email, action: "open", target: toolId, result: "allowed", ...(preview ? { detail: `preview ${preview}` } : {}) });
    if (!preview) activity.note(toolId, p.email, navigation ? "open" : "seen");
    await forward(req, res, {
      target, prefix, url, viewer: p, preview, tool, log: o.log,
      // For exactly this call: a cloud may sign its method, path and query (AWS does).
      invoke: await o.cloud.runtime.invokeHeaders({ method: req.method ?? "GET", url: upstreamUrl(target, url).href }),
      // Inside Kuriko's page the shell already says it's a preview.
      navigation: navigation && req.headers["sec-fetch-dest"] !== "iframe",
      manageUrl: `${o.webUrl}/tools/${toolId}?view=versions`,
    });
  };

  async function acceptPass(req: IncomingMessage, res: ServerResponse, tool: Tool) {
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
    const form = new URLSearchParams(await readBody(req, 16 * 1024));
    const pass = form.get("pass") ?? "";
    const to = form.get("to") ?? "";
    let exp: number;
    try {
      // A pass opens one tool: the one whose address it was posted to.
      if ((await o.verifyPass(pass)).tool !== tool.id) throw new Error("a pass for another tool");
      exp = JSON.parse(Buffer.from(pass.split(".")[1]!, "base64url").toString()).exp;
    } catch {
      return page(res, 401, "Couldn't sign you in", "That sign-in link didn't work. Go back and open the tool again.");
    }
    const maxAge = Math.max(0, Math.floor(exp - Date.now() / 1000));
    const names = cookieNames(secure(req));
    res.setHeader("set-cookie", `${names.pass}=${pass}; Path=${names.passPath}; Max-Age=${maxAge}${attrs(req)}`);
    // Through the check first, so a browser that threw the cookie away is told so (see passCheck).
    return redirect(res, 303, `${PASS_CHECK}?to=${encodeURIComponent(intoTool(to, tool))}`);
  }

  /**
   * Right after a pass is accepted: did the browser keep its cookie? Browsers set to block every
   * cookie from another site (Firefox's "All cross-site cookies", say) throw it away inside Kuriko's
   * page. Sent on to the tool, the person would go back to kuriko-web to sign in, whose own session
   * cookie isn't sent on a frame redirect from another site either: sign-in, again and again. So this
   * says what happened and offers the tool in a tab of its own, where its cookie isn't cross-site.
   */
  function passCheck(req: IncomingMessage, res: ServerResponse, url: URL, tool: Tool) {
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
    const to = intoTool(url.searchParams.get("to") ?? "", tool);
    if (parseCookies(req.headers.cookie).has(cookieNames(secure(req)).pass)) return redirect(res, 303, to);
    const name = escape(tool.name);
    if (req.headers["sec-fetch-dest"] === "iframe") {
      return page(
        res,
        403,
        "Your browser blocked signing in here",
        `${name} can't open inside Kuriko's page because your browser is set to block cookies from other sites (in Firefox, Enhanced Tracking Protection set to block all cross-site cookies). It works in a tab of its own.`,
        [[`${o.webUrl}/open/${tool.id}?to=${encodeURIComponent(to)}`, `Open ${tool.name} in a new tab`, true]],
      );
    }
    return page(
      res,
      403,
      "Your browser blocked signing in",
      `Your browser didn't keep the cookie that signs you in to ${name}. Allow cookies for this address (${escape(tool.origin ?? `/t/${tool.id}/`)}), then open it again.`,
      [[`${o.webUrl}/open/${tool.id}?to=${encodeURIComponent(to)}`, "Try again"]],
    );
  }
}

/** Where a pass goes on to: only ever into this tool, never another site nor another tool. */
const intoTool = (to: string, tool: Tool) => (to.startsWith(`/t/${tool.id}/`) && TOOL_PATH.test(to.split("?")[0]!) ? to : `/t/${tool.id}/`);

/** Whether this is someone opening a page (rather than a page's code fetching something). */
const isNavigation = (req: IncomingMessage) =>
  req.headers["sec-fetch-mode"] === "navigate" || (req.method === "GET" && /text\/html/.test(req.headers.accept ?? ""));

interface Forward {
  target: string;
  prefix: string;
  url: URL;
  viewer: Principal;
  preview: string | null;
  tool: Tool;
  invoke: Record<string, string>;
  navigation: boolean;
  manageUrl: string;
  log: (msg: string) => void;
}

/** The path and query a request is sent on to the tool with: the person's, under the tool's address. */
const upstreamPath = (target: URL, url: URL) => `${target.pathname.replace(/\/$/, "")}${url.pathname}${url.search}`;
/** The full address a request is sent on to: what the runtime's invoke headers are for. */
const upstreamUrl = (target: string, url: URL) => {
  const t = new URL(target);
  // Joined, not resolved: a path starting "//" must stay a path on the tool's host.
  return new URL(`${t.origin}${upstreamPath(t, url)}`);
};

/** Pages bigger than this are passed through without the preview bar. */
const MAX_BAR_PAGE = 5 * 1024 * 1024;

/** Streams the request to the tool and its response back, without the pass or anyone else's identity. */
function forward(req: IncomingMessage, res: ServerResponse, f: Forward) {
  const t = new URL(f.target);
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k) || k === "authorization" || k === "cookie" || k.startsWith("x-kuriko-")) continue;
    headers[k] = v;
  }
  const kept = [...parseCookies(req.headers.cookie)].filter(([k]) => !isKurikoCookie(k));
  if (kept.length) headers.cookie = kept.map(([k, v]) => `${k}=${v}`).join("; ");
  // A preview page gets the preview bar, which needs it uncompressed.
  const withBar = !!f.preview && f.navigation;
  if (withBar) delete headers["accept-encoding"];
  Object.assign(headers, f.invoke, {
    host: t.host,
    "x-forwarded-host": req.headers.host ?? "",
    "x-forwarded-prefix": f.prefix,
    // Who is looking. Only Kuriko can call a tool, so a tool can trust these.
    "x-kuriko-user-email": f.viewer.email,
    "x-kuriko-user-name": encodeURIComponent(f.viewer.name),
    ...(f.preview ? { "x-kuriko-preview": f.preview } : {}),
  });

  return new Promise<void>((resolve) => {
    const send = t.protocol === "https:" ? httpsRequest : httpRequest;
    const up = send(
      { protocol: t.protocol, hostname: t.hostname, port: t.port || undefined, method: req.method ?? "GET", path: upstreamPath(t, f.url), headers, timeout: UPSTREAM_TIMEOUT_MS },
      (ur) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) out[k] = v;
        if (typeof out.location === "string") out.location = sameOriginPath(out.location, t);
        if (out["set-cookie"]) out["set-cookie"] = [out["set-cookie"]].flat().flatMap((c) => scopeCookie(c, f.prefix));
        for (const h of NOT_FROM_TOOLS) delete out[h];
        // Kuriko's policy stays, alongside any the tool sets itself: a browser enforces both, so a
        // tool's can only narrow it.
        const own = [out["content-security-policy"] ?? []].flat().map(withoutReporting).filter(Boolean);
        out["content-security-policy"] = [String(res.getHeader("content-security-policy")), ...own];
        delete out["x-frame-options"];
        const html = /^text\/html/i.test(String(ur.headers["content-type"] ?? "")) && !ur.headers["content-encoding"];
        if (withBar && html && Number(ur.headers["content-length"] ?? 0) <= MAX_BAR_PAGE) {
          // Buffered only up to MAX_BAR_PAGE, whatever content-length said (a streamed page has
          // none): past that, what's held is sent on and the rest streams through without the bar.
          const chunks: Buffer[] = [];
          let held = 0;
          const onData = (c: Buffer) => {
            held += c.length;
            chunks.push(c);
            if (held <= MAX_BAR_PAGE) return;
            ur.off("data", onData);
            ur.removeAllListeners("end");
            res.writeHead(ur.statusCode ?? 502, out);
            for (const x of chunks) res.write(x);
            chunks.length = 0;
            ur.pipe(res);
            ur.on("end", resolve);
          };
          ur.on("data", onData);
          ur.on("end", () => {
            const page = withPreviewBar(Buffer.concat(chunks).toString("utf8"), f);
            delete out["content-length"];
            res.writeHead(ur.statusCode ?? 502, { ...out, "content-length": String(Buffer.byteLength(page)) }).end(page);
            resolve();
          });
          ur.on("error", () => (res.destroy(), resolve()));
          return;
        }
        res.writeHead(ur.statusCode ?? 502, out);
        ur.pipe(res);
        ur.on("end", resolve);
        ur.on("error", () => resolve());
      },
    );
    up.on("timeout", () => up.destroy(new Error("timed out")));
    up.on("error", (e) => {
      f.log(`[gateway] tool ${f.tool.id}: ${e.message}`);
      if (!res.headersSent) page(res, 502, `${f.tool.name} didn't answer`, "The tool isn't responding. Try again in a moment; if it keeps happening, tell its owner.");
      else res.destroy();
      resolve();
    });
    req.pipe(up);
  });
}

/** Adds Kuriko's preview bar to a preview page: which version this is, and the way back to live. */
export function withPreviewBar(html: string, f: Pick<Forward, "preview" | "prefix" | "manageUrl">) {
  const bar =
    `<div id="kuriko-preview-bar" style="all:initial;position:fixed;z-index:2147483647;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;gap:12px;` +
    `padding:8px 8px 8px 14px;border-radius:999px;background:#18181b;color:#fafafa;font:500 13px/1.2 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);white-space:nowrap">` +
    `<span style="all:initial;width:8px;height:8px;border-radius:50%;background:#ff8a00"></span>` +
    `<span style="all:initial;color:#fafafa;font:inherit">Preview <span style="all:initial;color:#a1a1aa;font:12px ui-monospace,monospace">${escape(f.preview ?? "")}</span></span>` +
    `<a href="${escape(f.prefix)}/?kuriko-preview=off" style="all:initial;cursor:pointer;color:#fafafa;font:inherit;padding:6px 10px;border-radius:999px;background:#3f3f46">View live</a>` +
    `<a href="${escape(f.manageUrl)}" style="all:initial;cursor:pointer;color:#18181b;font:inherit;padding:6px 10px;border-radius:999px;background:#fafafa">Versions</a></div>`;
  const i = html.toLowerCase().lastIndexOf("</body>");
  return i === -1 ? html + bar : html.slice(0, i) + bar + html.slice(i);
}

/** A redirect to the tool's own address becomes a path on this origin. */
function sameOriginPath(location: string, target: URL) {
  try {
    const l = new URL(location);
    return l.origin === target.origin ? `${l.pathname}${l.search}${l.hash}` : location;
  } catch {
    return location;
  }
}

/** Keeps a tool's cookies inside its own path, and away from Kuriko's own. */
export function scopeCookie(cookie: string, prefix: string): string[] {
  const [pair, ...attrs] = cookie.split(";").map((s) => s.trim());
  // Never Kuriko's names; and never __Host- ones, which require Path=/ and so can't live under the
  // tool's path (browsers would drop them anyway). __Secure- ones only need Secure, so they're kept.
  if (!pair || isKurikoCookie(pair) || /^__host-/i.test(pair)) return [];
  const kept = attrs.filter((a) => !/^(domain|path)=/i.test(a));
  const path = attrs.find((a) => /^path=/i.test(a))?.slice(5) || "/";
  const scoped = path === prefix || path.startsWith(`${prefix}/`) ? path : `${prefix}${path.startsWith("/") ? path : `/${path}`}`;
  return [[pair, `Path=${scoped}`, ...kept].join("; ")];
}

function parseCookies(header: string | undefined) {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

async function readBody(req: IncomingMessage, max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new RangeError("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

const redirect = (res: ServerResponse, status: number, location: string) => void res.writeHead(status, { location, "cache-control": "no-store" }).end();

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain Kuriko page for when there's no tool to show. */
function page(res: ServerResponse, status: number, title: string, body: string, links: [href: string, label: string, newTab?: boolean][] = []) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · Kuriko</title><style>
:root{color-scheme:light dark;--fg:#18181b;--muted:#71717a;--bg:#fafafa;--card:#fff;--line:#e4e4e7}
@media (prefers-color-scheme:dark){:root{--fg:#fafafa;--muted:#a1a1aa;--bg:#09090b;--card:#18181b;--line:#27272a}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:28rem;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 8px}p{margin:0;color:var(--muted)}a{display:inline-block;margin-top:18px;color:inherit;font-weight:500}
.k{font-weight:700;letter-spacing:-.02em;margin-bottom:18px;display:block}</style></head>
<body><main><span class="k">kuriko</span><h1>${escape(title)}</h1><p>${body}</p>${links.map(([h, l, newTab]) => `<a href="${escape(h)}"${newTab ? ` target="_blank" rel="noopener"` : ""}>${escape(l)} →</a>`).join(" ")}</main></body></html>`;
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
}
