// Two small HTTP surfaces next to MCP:
//
//   /api/tools/<id>/...  what a tool's page in kuriko-web does for the person looking at it
//                        (publish, roll back, share, follow a deploy and its build log), the
//                        tool's own address for opening it, archiving and restoring it (its owner or
//                        an admin), and what Admin → Tools does (export, delete, undo a delete). kuriko-web sends a pass for that person
//                        with each call, so the same rules as MCP apply.
//   /hooks/<event>       the cloud telling the gateway an upload landed or a build finished, so deploys
//                        finish on their own. Each cloud checks its own calls (CloudAdapter.events).
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventRefusedError, type CloudAdapter, type DeployEvent } from "@kuriko/adapter-core";
import { canSee, resolvePrincipal, type Principal } from "@kuriko/access";
import { deploymentByBuild, deploymentBySource, getDeployment, getTool, loadPolicy, recordAudit, withDirectoryTeams, type Deployment, type PublishReview, type Sql } from "@kuriko/db";
import type { VerifyAccessToken } from "./auth.ts";
import { advance } from "./deploys.ts";
import { LifecycleError, NotYoursError, WAITING, archive, buildableTool, decide, exportTool, manageableTool, publish, readSharingChange, restore, rollback, setDetails, setVisibility, share } from "./lifecycle.ts";
import { toolOrigin } from "./origins.ts";

export interface ApiOptions {
  sql: Sql;
  cloud: CloudAdapter;
  /** Verifies kuriko-web's passes for this API (audience <gateway>/api). */
  verifyPass: VerifyAccessToken;
  /** This gateway's own address, which tools' addresses are made under. */
  publicUrl: string;
  log: (msg: string) => void;
}

const ROUTE = /^\/api\/tools\/([a-z][a-z0-9-]{0,39})\/(origin|publish|rollback|visibility|sharing|details|archive|restore|export|deploys\/(d-[0-9a-f]{10})(\/log)?|reviews\/r-[0-9a-f]{10})$/;
const MAX_BODY = 16 * 1024;

const json = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new RangeError("body too large");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

export function createApi(o: ApiOptions) {
  const auditDone = (p: string) => (d: Deployment) =>
    recordAudit(o.sql, { actor: p, action: "deploy", target: d.toolId, result: d.state === "ready" ? "allowed" : "denied", detail: d.state === "ready" ? `${d.id} → ${d.revisionId}` : `${d.id}: ${d.error}` });

  async function api(req: IncomingMessage, res: ServerResponse, path: string) {
    const m = ROUTE.exec(path);
    if (!m) return json(res, 404, { error: "not found" });
    const [, id, action, deploy, log] = m as unknown as [string, string, string, string | undefined, string | undefined];

    let p: Principal;
    try {
      const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!token) throw new Error("no token");
      const [claims, policy] = await Promise.all([o.verifyPass(token), loadPolicy(o.sql)]);
      p = await withDirectoryTeams(o.sql, resolvePrincipal(claims, policy));
    } catch {
      return json(res, 401, { error: "sign in required" });
    }

    try {
      if (action === "origin") {
        // Where to open the tool: anyone who can see it may ask (made the first time it's asked for).
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const tool = await getTool(o.sql, id);
        if (!tool || !canSee(p, tool)) return json(res, 404, { error: `No tool "${id}" that you can open.` });
        return json(res, 200, { origin: await toolOrigin(o.sql, o.cloud, o.publicUrl, tool) });
      }
      if (action.startsWith("reviews/")) {
        // An admin approving or turning down a change for everyone (lifecycle.ts checks they're one).
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const body = await readJson(req);
        if (body.decision !== "approve" && body.decision !== "reject") return json(res, 400, { error: "decision is approve or reject" });
        const note = typeof body.note === "string" ? body.note.slice(0, 2000) : undefined;
        const r = await decide(o.sql, o.cloud, p, id, action.slice("reviews/".length), body.decision, note);
        return json(res, 200, { review: r.id, status: r.status });
      }
      if (action === "export") {
        if (req.method !== "GET") return json(res, 405, { error: "GET only" });
        return json(res, 200, await exportTool(o.sql, p, id));
      }
      if (action === "archive" || action === "restore") {
        // lifecycle.ts checks who: its owner or an admin.
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const t = action === "archive" ? await archive(o.sql, p, id) : await restore(o.sql, p, id);
        return json(res, 200, { status: t.status });
      }
      // Deploys, publishing and rolling back are the tool itself (builders too); sharing is its owner's.
      const building = !!deploy || action === "publish" || action === "rollback";
      const tool = await (building ? buildableTool : manageableTool)(o.sql, p, id, `api:${action.split("/")[0]}`);
      if (deploy) {
        if (req.method !== "GET") return json(res, 405, { error: "GET only" });
        const d = await getDeployment(o.sql, id, deploy);
        if (!d) return json(res, 404, { error: `No deploy ${deploy}` });
        // Following a deploy also moves it along, as deploy_status does (events usually got there first).
        const view = await advance(o.sql, o.cloud, d, auditDone(p.email));
        if (!log) return json(res, 200, view);
        const fresh = (await getDeployment(o.sql, id, deploy))!;
        const text = fresh.buildId ? await o.cloud.builder.log(fresh.buildId) : "";
        return json(res, 200, { state: view.state, log: text || fresh.log || "" });
      }
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      const body = await readJson(req);
      // A change that waits for an admin answers 202, with the review it's waiting on.
      const waiting = (r: { review: PublishReview }) => json(res, 202, { review: r.review.id, waiting: WAITING });
      if (action === "publish") {
        const r = await publish(o.sql, o.cloud, p, tool, typeof body.deploy === "string" ? body.deploy : undefined);
        return "review" in r ? waiting(r) : json(res, 200, { live: r.done.id });
      }
      if (action === "rollback") {
        const r = await rollback(o.sql, o.cloud, p, tool);
        return "review" in r ? waiting(r) : json(res, 200, { live: r.done.id });
      }
      if (action === "sharing") {
        const change = readSharingChange(body);
        if (typeof change === "string") return json(res, 400, { error: change });
        const r = await share(o.sql, p, tool, change);
        return json(res, r.review ? 202 : 200, { sharing: r.sharing, ...(r.review && { review: r.review.id, waiting: WAITING }) });
      }
      if (action === "details") {
        const r = await setDetails(o.sql, p, tool, body);
        return typeof r === "string" ? json(res, 400, { error: r }) : json(res, 200, r);
      }
      if (body.visibility !== "private" && body.visibility !== "org") return json(res, 400, { error: "visibility is private or org" });
      const r = await setVisibility(o.sql, p, tool, body.visibility);
      return "review" in r ? waiting(r) : json(res, 200, { visibility: r.done });
    } catch (e) {
      if (e instanceof NotYoursError) return json(res, 404, { error: e.message });
      if (e instanceof LifecycleError) return json(res, 409, { error: e.message });
      throw e;
    }
  }

  async function hook(req: IncomingMessage, res: ServerResponse, path: string) {
    if (req.method !== "POST") return void res.writeHead(405).end();
    const events = o.cloud.events;
    if (!events) return json(res, 404, { error: "not found" });
    let about: DeployEvent | null;
    try {
      about = await events.read({ path, authorization: req.headers.authorization, audience: `${o.publicUrl}/hooks`, body: () => readJson(req) });
    } catch (e) {
      if (e instanceof EventRefusedError) return json(res, 401, { error: "not the cloud's own events" });
      throw e;
    }
    // Builds and uploads that aren't Kuriko deploys, and calls that can't be read, are answered and not retried.
    const d = !about ? null : "build" in about ? await deploymentByBuild(o.sql, about.build) : await deploymentBySource(o.sql, about.source);
    // Builds and uploads that aren't Kuriko deploys (or already finished) are acknowledged and ignored.
    if (d && d.state !== "ready" && d.state !== "failed") {
      const v = await advance(o.sql, o.cloud, d, auditDone(d.createdBy));
      o.log(`[gateway] ${path.slice(7)} event: ${d.toolId} ${d.id} → ${v.state}`);
    }
    res.writeHead(204).end(); // an error above answers 500, so Pub/Sub retries
  }

  return { api, hook };
}
