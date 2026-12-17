// Publish, roll back, share (with everyone, people or teams), rename, archive or restore: done by the gateway as the person clicking, like the same request
// made from Claude, so the rules and the audit log are the same.
import { env } from "@/lib/env.ts";
import { gatewayApi } from "@/lib/pass.ts";
import { currentUser, db } from "@/lib/principal.ts";
import { refreshTeams } from "@/lib/teams.ts";

export async function POST(request: Request, ctx: RouteContext<"/tools/[id]/action">) {
  // Only this site's own pages may ask (the session cookie is also SameSite=Lax).
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  const { id } = await ctx.params;
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { action?: string; deploy?: string; visibility?: string; everyone?: unknown; share?: unknown; name?: unknown; description?: unknown };
  const call =
    body.action === "publish" ? gatewayApi(me.user, `/tools/${id}/publish`, { method: "POST", body: { deploy: body.deploy } })
    : body.action === "rollback" ? gatewayApi(me.user, `/tools/${id}/rollback`, { method: "POST", body: {} })
    : body.action === "visibility" ? gatewayApi(me.user, `/tools/${id}/visibility`, { method: "POST", body: { visibility: body.visibility } })
    // The gateway checks the change; this only passes it on.
    : body.action === "sharing" ? gatewayApi(me.user, `/tools/${id}/sharing`, { method: "POST", body: { everyone: body.everyone, share: body.share } })
    : body.action === "details" ? gatewayApi(me.user, `/tools/${id}/details`, { method: "POST", body: { name: body.name, description: body.description } })
    // Its owner or an admin (the gateway checks); deleting is Admin → Tools' alone.
    : body.action === "archive" || body.action === "restore" ? gatewayApi(me.user, `/tools/${id}/${body.action}`, { method: "POST", body: {} })
    : null;
  if (!call) return Response.json({ error: "unknown action" }, { status: 400 });
  const r = await call;
  // Teams it's now shared with are read from the directory straight away (lib/teams.ts).
  if (body.action === "sharing" && r.ok && Array.isArray(body.share)) {
    const teams = (body.share as { kind?: unknown; who?: unknown; role?: unknown }[]).filter((s) => s?.kind === "team" && typeof s.who === "string" && s.role).map((s) => String(s.who).trim());
    if (teams.length) await refreshTeams(db(), { teams, force: true });
  }
  return Response.json(r.body, { status: r.status });
}
