// A tool's feature requests and bug reports (GET ?kind=feature|bug|all), and opening a new one (POST).
// Anyone who can see the tool may do both, as themselves: who it is comes from their session only.
import { checkIssue, kindLabel } from "@kuriko/access";
import { openIssue } from "@kuriko/db/client";
import { env } from "@/lib/env.ts";
import { isFilter, isKind, issueList, issueTool } from "@/lib/issues.ts";
import { currentUser, db } from "@/lib/principal.ts";

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request, ctx: RouteContext<"/tools/[id]/issues">) {
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const kind = new URL(request.url).searchParams.get("kind");
  if (!isFilter(kind)) return Response.json({ error: "kind is feature, bug or all" }, { status: 400 });
  const tool = await issueTool(me.principal, (await ctx.params).id);
  if (!tool) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(await issueList(me.principal, tool, kind), { headers: NO_STORE });
}

export async function POST(request: Request, ctx: RouteContext<"/tools/[id]/issues">) {
  // Only this site's own pages may ask (the session cookie is also SameSite=Lax).
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  const me = await currentUser();
  if (!me) return Response.json({ error: "signed out" }, { status: 401 });
  const tool = await issueTool(me.principal, (await ctx.params).id);
  if (!tool) return Response.json({ error: "not found" }, { status: 404 });
  const body = (await request.json().catch(() => ({}))) as { kind?: unknown; title?: unknown; body?: unknown };
  if (!isKind(body.kind)) return Response.json({ error: "kind is feature or bug" }, { status: 400 });
  const checked = checkIssue(body);
  if ("error" in checked) return Response.json(checked, { status: 400 });
  const number = await openIssue(db(), tool.id, {
    kind: body.kind,
    ...checked,
    labels: [kindLabel(body.kind)],
    author: me.principal.email,
  });
  return Response.json({ number });
}
