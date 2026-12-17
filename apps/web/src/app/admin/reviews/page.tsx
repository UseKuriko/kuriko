import type { Metadata } from "next";
import { listReviews, listTools, type PublishReview } from "@kuriko/db/client";
import { AdminRetry, AdminShell, Empty, Panel, Section, when } from "@/components/admin-shell.tsx";
import { Badge } from "@/components/ui.tsx";
import { requireAdmin } from "@/lib/admin.ts";
import { db } from "@/lib/principal.ts";
import { openHref } from "@/lib/tool-page.ts";
import { Decide } from "./decide-buttons.tsx";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Reviews · Admin" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const WHAT: Record<PublishReview["kind"], string> = { publish: "publish", rollback: "roll back to", share: "share with everyone" };

export default async function AdminReviews({ searchParams }: { searchParams: Search }) {
  const gate = await requireAdmin("/admin/reviews", await searchParams);
  if (!gate.ok) return <AdminRetry retry={gate.retry} />;
  const [{ pending, decided }, tools] = await Promise.all([listReviews(db()), listTools(db())]);
  const names = new Map(tools.map((t) => [t.id, t.name]));

  return (
    <AdminShell
      p={gate.p}
      active="/admin/reviews"
      title="Reviews"
      intro="Changes everyone in the company would see, waiting for an admin: a new version of an org-wide tool, or sharing a published one. Open the version to try it first. Approving makes the change as you; turning it down tells the owner why. Owners can make a tool private at any time without waiting."
    >
      <Section title="Waiting" detail={pending.length ? `${pending.length} waiting` : undefined}>
        {pending.length ? (
          <ul className="space-y-3">
            {pending.map((r) => (
              <li key={r.id}>
                <Panel>
                  <ReviewLine r={r} name={names.get(r.toolId) ?? r.toolId} />
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <a className="text-sm underline underline-offset-4" href={openHref(r.toolId, r.deploymentId && r.kind !== "share" ? `/t/${r.toolId}/?kuriko-preview=${r.deploymentId}` : `/t/${r.toolId}/?kuriko-preview=off`)} target="_blank" rel="noreferrer">
                      Open {r.deploymentId && r.kind !== "share" ? `version ${r.deploymentId}` : "the live version"}
                    </a>
                    <a className="text-sm underline underline-offset-4" href={`/tools/${r.toolId}?view=versions`}>
                      Tool page
                    </a>
                  </div>
                  <Decide tool={r.toolId} review={r.id} />
                </Panel>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>Nothing waiting.</Empty>
        )}
      </Section>

      {decided.length > 0 && (
        <Section title="Decided">
          <ul className="space-y-3">
            {decided.map((r) => (
              <li key={r.id}>
                <Panel>
                  <ReviewLine r={r} name={names.get(r.toolId) ?? r.toolId} />
                </Panel>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </AdminShell>
  );
}

function ReviewLine({ r, name }: { r: PublishReview; name: string }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div>
        <p className="text-sm">
          <span className="font-medium">{r.requestedBy}</span> <span className="text-muted-foreground">asks to {WHAT[r.kind]}</span>{" "}
          {r.deploymentId && <span className="font-mono text-xs">{r.deploymentId}</span>} <span className="text-muted-foreground">of</span>{" "}
          <span className="font-medium">{name}</span>
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {when(r.requestedAt)}
          {r.decidedBy && r.decidedAt ? ` · ${r.status} by ${r.decidedBy}, ${when(r.decidedAt)}` : ""}
        </p>
        {r.note && <blockquote className="mt-2 border-l-2 pl-3 text-sm text-muted-foreground">{r.note}</blockquote>}
      </div>
      {r.status !== "pending" && <Badge tone={r.status === "approved" ? "green" : "muted"}>{r.status}</Badge>}
    </div>
  );
}
