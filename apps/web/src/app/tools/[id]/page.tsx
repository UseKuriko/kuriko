import { notFound, redirect } from "next/navigation";
import { currentUser } from "@/lib/principal.ts";
import { issueBadges, issueTool } from "@/lib/issues.ts";
import { toolBasics, toolView } from "@/lib/tool-page.ts";
import { analyticsOn, toolUsage } from "@/lib/analytics.ts";
import { ToolShell, type View } from "./tool-shell.tsx";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: PageProps<"/tools/[id]">) {
  return { title: (await params).id };
}

/** A tool in Kuriko: the tool itself by default, and its deployments for its owner. */
export default async function ToolPage({ params, searchParams }: PageProps<"/tools/[id]">) {
  const { id } = await params;
  const q = await searchParams;
  const me = await currentUser();
  if (!me) redirect(`/sign-in?next=${encodeURIComponent(`/tools/${id}`)}`);
  const basics = await toolBasics(me.principal, id);
  if (!basics) notFound();
  const deploys = basics.manage ? await toolView(me.principal, id) : null;
  const analytics = await analyticsOn();
  const view: View =
    (q.view === "versions" || q.view === "deployments") && deploys ? "versions"
    : q.view === "general" && deploys?.canShare ? "general"
    : q.view === "feedback" || q.view === "requests" || q.view === "bugs" ? "feedback"
    : q.view === "analytics" && analytics ? "analytics"
    : "app";
  const usage = view === "analytics" ? await toolUsage(me.principal, id) : null;
  const issue = view === "feedback" ? (q.issue === "new" ? "new" : typeof q.issue === "string" && /^[1-9][0-9]{0,8}$/.test(q.issue) ? Number(q.issue) : null) : null;
  const tool = await issueTool(me.principal, id);
  const unread = tool ? await issueBadges(me.principal, tool) : null;
  const asked = typeof q.preview === "string" && /^d-[0-9a-f]{10}$/.test(q.preview) ? q.preview : null;
  // Owners can look at previews; for an unpublished tool, the latest one.
  const preview = basics.manage ? (asked ?? (basics.published ? null : basics.latestReady)) : null;
  return (
    <ToolShell
      basics={basics}
      deploys={deploys}
      view={view}
      preview={preview}
      viewer={me.principal.email}
      viewerName={me.user.name || me.principal.email}
      issue={issue}
      unread={unread}
      analytics={analytics}
      usage={usage}
    />
  );
}
