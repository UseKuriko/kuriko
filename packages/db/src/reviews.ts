// An admin's review before a change reaches the whole company (migrations/0017, security review S7).
// The rules for when one is needed live in the gateway (lifecycle.ts); this keeps the requests.
import { randomBytes } from "node:crypto";
import type { Sql } from "postgres";

export type ReviewKind = "publish" | "rollback" | "share";
export type ReviewStatus = "pending" | "approved" | "rejected" | "superseded";

export interface PublishReview {
  id: string;
  toolId: string;
  kind: ReviewKind;
  /** What would go live, or for a share, the live version everyone would see (null on requests from before 0027). */
  deploymentId: string | null;
  requestedBy: string;
  requestedAt: Date;
  status: ReviewStatus;
  decidedBy: string | null;
  decidedAt: Date | null;
  note: string | null;
}

const reviewSelect = (sql: Sql) => sql`
  select id, tool_id as "toolId", kind, deployment_id as "deploymentId", requested_by as "requestedBy", requested_at as "requestedAt",
    status, decided_by as "decidedBy", decided_at as "decidedAt", note
  from publish_reviews`;

/** Asks for a review, replacing any request already waiting for this tool (only the newest counts). */
export async function requestReview(sql: Sql, r: { toolId: string; kind: ReviewKind; deploymentId: string | null; requestedBy: string }): Promise<PublishReview> {
  const id = `r-${randomBytes(5).toString("hex")}`;
  return sql.begin(async (tx) => {
    await tx`update publish_reviews set status = 'superseded', decided_at = now() where tool_id = ${r.toolId} and status = 'pending'`;
    await tx`insert into publish_reviews (id, tool_id, kind, deployment_id, requested_by) values (${id}, ${r.toolId}, ${r.kind}, ${r.deploymentId}, ${r.requestedBy.toLowerCase()})`;
    const [row] = await tx<PublishReview[]>`${reviewSelect(tx as unknown as Sql)} where id = ${id}`;
    return row!;
  });
}

export async function getReview(sql: Sql, toolId: string, id: string): Promise<PublishReview | null> {
  const [r] = await sql<PublishReview[]>`${reviewSelect(sql)} where tool_id = ${toolId} and id = ${id}`;
  return r ?? null;
}

/** Withdraws a share waiting for review: its owner took everyone off again. True if one was waiting. */
export async function withdrawShareReview(sql: Sql, toolId: string): Promise<boolean> {
  const r = await sql`update publish_reviews set status = 'superseded', decided_at = now() where tool_id = ${toolId} and status = 'pending' and kind = 'share'`;
  return r.count > 0;
}

/** The request waiting for this tool, if any. */
export async function pendingReview(sql: Sql, toolId: string): Promise<PublishReview | null> {
  const [r] = await sql<PublishReview[]>`${reviewSelect(sql)} where tool_id = ${toolId} and status = 'pending'`;
  return r ?? null;
}

/** Every request waiting, oldest first, for the admin page; and the latest decided ones. */
export async function listReviews(sql: Sql, decidedLimit = 30): Promise<{ pending: PublishReview[]; decided: PublishReview[] }> {
  const pending = await sql<PublishReview[]>`${reviewSelect(sql)} where status = 'pending' order by requested_at`;
  const decided = await sql<PublishReview[]>`${reviewSelect(sql)} where status in ('approved', 'rejected') order by decided_at desc limit ${decidedLimit}`;
  return { pending: [...pending], decided: [...decided] };
}

/**
 * Settles a waiting request, once: true if this call decided it (false if it was already decided or
 * superseded, so two admins clicking at once can't both act on it).
 */
export async function decideReview(sql: Sql, toolId: string, id: string, d: { status: "approved" | "rejected"; by: string; note?: string }): Promise<boolean> {
  const rows = await sql`
    update publish_reviews set status = ${d.status}, decided_by = ${d.by.toLowerCase()}, decided_at = now(), note = ${d.note ?? null}
    where tool_id = ${toolId} and id = ${id} and status = 'pending' returning 1`;
  return rows.length === 1;
}

/** Whether this revision of the tool has been live for everyone it's shared with (org-wide). */
export async function wasLiveForOrg(sql: Sql, toolId: string, revisionId: string): Promise<boolean> {
  const [r] = await sql`select 1 from publications where tool_id = ${toolId} and revision_id = ${revisionId} and audience = 'org' limit 1`;
  return !!r;
}

/** Puts an approved request back to waiting, when making its change failed (so nothing changed). */
export async function reopenReview(sql: Sql, toolId: string, id: string) {
  await sql`update publish_reviews set status = 'pending', decided_by = null, decided_at = null where tool_id = ${toolId} and id = ${id} and status = 'approved'`;
}

/** The tool's newest request, whatever became of it (the tool page shows a waiting or turned-down one). */
export async function latestReview(sql: Sql, toolId: string): Promise<PublishReview | null> {
  const [r] = await sql<PublishReview[]>`${reviewSelect(sql)} where tool_id = ${toolId} and status <> 'superseded' order by requested_at desc limit 1`;
  return r ?? null;
}
