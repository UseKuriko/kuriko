import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CloudAdapter } from "@kuriko/adapter-core";
import { resolvePrincipal } from "@kuriko/access";
import { loadPolicy, withDirectoryTeams, type Sql } from "@kuriko/db";
import { AuthError, type VerifyAccessToken } from "./auth.ts";
import { createApi } from "./api.ts";
import type { ConnectorReader } from "./connectors.ts";
import { createServer } from "./server.ts";
import { holderOnly } from "./people.ts";
import { createToolsProxy } from "./tools-proxy.ts";
import { createConnect } from "./connect.ts";
import type { Connections } from "./connections.ts";
import type { Activity } from "./activity.ts";

export interface GatewayOptions {
  port: number;
  /** Externally reachable base URL, used in OAuth discovery metadata. Defaults to http://localhost:<port>. */
  publicUrl?: string;
  issuer: string;
  sql: Sql;
  verify: VerifyAccessToken;
  connectors: ConnectorReader;
  /** Builds and runs tools. */
  cloud: CloudAdapter;
  /** Makes the verifier for kuriko-web's passes, given their audience (<public url>/t). */
  verifyPass: (audience: string) => VerifyAccessToken;
  /** kuriko-web, where people sign in before opening a tool. */
  webUrl: string;
  /** People's own connections to per-person data sources; without it, /connect isn't served. */
  connections?: Connections;
  /** Counts how tools are used, for their Analytics pages. Unset: nothing is counted. */
  activity?: Activity;
  log?: (msg: string) => void;
}

/** Room for deploy_files: a tool's files (up to 3 MB) inside one MCP call, base64 included. */
const MAX_BODY = 6 * 1024 * 1024;

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new RangeError("body too large");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

export async function startGateway(options: GatewayOptions) {
  // Every token, MCP or pass, counts only for whoever holds its email address now (people.ts).
  const o = { ...options, verify: holderOnly(options.sql, options.verify), verifyPass: (audience: string) => holderOnly(options.sql, options.verifyPass(audience)) };
  const log = o.log ?? ((m) => console.log(m));
  let base = o.publicUrl;
  const metadataUrl = () => `${base}/.well-known/oauth-protected-resource`;
  let tools: ReturnType<typeof createToolsProxy> | undefined;
  let apis: ReturnType<typeof createApi> | undefined;
  let connect: ReturnType<typeof createConnect> | undefined;

  const http = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;

      // A tool's own address serves that tool only: every path there goes to the tools proxy.
      if (path === "/t" || path.startsWith("/t/") || (!!req.headers.host && o.cloud.addresses.isToolHost(req.headers.host))) {
        tools ??= createToolsProxy({ sql: o.sql, cloud: o.cloud, verifyPass: o.verifyPass(`${base}/t`), webUrl: o.webUrl, publicUrl: base!, connectors: o.connectors, log, activity: o.activity });
        return await tools(req, res, url);
      }

      if (path.startsWith("/api/") || path.startsWith("/hooks/")) {
        apis ??= createApi({
          sql: o.sql,
          cloud: o.cloud,
          verifyPass: o.verifyPass(`${base}/api`),
          publicUrl: base!,
          log,
        });
        return await (path.startsWith("/api/") ? apis.api(req, res, path) : apis.hook(req, res, path));
      }

      if (path.startsWith("/connect/") && o.connections) {
        connect ??= createConnect({ sql: o.sql, connections: o.connections, verifyPass: o.verifyPass(`${base}/connect`), webUrl: o.webUrl, secure: base!.startsWith("https:"), log });
        return await connect(req, res, url);
      }

      if (path === "/healthz") {
        await o.sql`select 1`;
        return json(res, 200, { ok: true });
      }

      // RFC 9728: tells MCP clients which authorization server issues tokens for this gateway.
      if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
        return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [o.issuer], bearer_methods_supported: ["header"] });
      }

      if (path !== "/mcp") return json(res, 404, { error: "not found" });
      // Stateless: no sessions, so GET (SSE) and DELETE don't apply.
      if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end();

      const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
      const challenge = { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl()}"` };
      if (!token) return json(res, 401, { error: "sign in required" }, challenge);

      let principal;
      try {
        // Grants are loaded per request, so an admin's change applies to the very next call.
        const [claims, policy] = await Promise.all([o.verify(token), loadPolicy(o.sql)]);
        // Teams as the directory last said (withTeams), for who each tool is shared with.
        principal = await withDirectoryTeams(o.sql, resolvePrincipal(claims, policy));
      } catch (e) {
        if (e instanceof AuthError) {
          return json(res, 401, { error: "invalid token" }, { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${metadataUrl()}"` });
        }
        throw e;
      }

      const server = createServer(principal, { sql: o.sql, connectors: o.connectors, cloud: o.cloud, publicUrl: base!, webUrl: o.webUrl, connections: o.connections });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, await readJson(req));
    } catch (e) {
      if (e instanceof RangeError) return json(res, 413, { error: "request too large" });
      if (e instanceof SyntaxError) return json(res, 400, { error: "invalid JSON" });
      log(`[gateway] error: ${e instanceof Error ? e.stack : String(e)}`);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });

  await new Promise<void>((resolve) => http.listen(o.port, resolve));
  const { port } = http.address() as AddressInfo;
  base ??= `http://localhost:${port}`;

  return {
    url: base,
    port,
    close: () => new Promise<void>((resolve, reject) => http.close((e) => (e ? reject(e) : resolve()))),
  };
}
