// Moving a tool's live version: publish a deploy, or roll back to an earlier one, and sharing it.
// The one place this happens, whether Claude asks (MCP) or someone clicks in Kuriko (the API), so
// the rules and the audit trail are the same either way.
//
// Changing what the whole company sees needs an admin (security review S7). Anyone else publishing
// a new version of an org-wide tool, rolling one back to a version the company never saw, or making
// a published tool org-wide asks for a review instead; an admin approves it (the gateway then makes
// the change, as them) or turns it down. Making a tool private, and anything on a private tool,
// never waits: taking something away from people is always allowed at once. Sharing with people and
// teams never waits either: only "everyone" is a change the whole company sees.
//
// Archiving a tool closes it to everyone until it's restored: its owner or an admin does either, from
// Kuriko or Claude. Nothing here deletes a tool: whoever runs Kuriko picks archived tools to remove
// with `kuriko tools remove`, which removes each from the cloud (with their own rights: the gateway
// has none that delete) and then from the database.
import type { CloudAdapter } from "@kuriko/adapter-core";
import { canAdminister, canBuildTool, canManage, canSee, canView, type EveryoneRole, type Principal, type ShareRole, type ToolShare } from "@kuriko/access";
import {
  closeFixed, decideReview, deploymentForRevision, exportRecords, getDeployment, getReview, getTool, reviewsRequired, latestReadyDeployment, listPublications,
  recordAudit, recordPublication, reopenReview, requestReview, setToolDetails, setToolShare, setToolStatus, setToolVisibility, shareLiveWithEveryone, wasLiveForOrg, withdrawShareReview,
  type Deployment, type PublishReview, type Sql, type Tool, type ToolRecord,
} from "@kuriko/db";

export class LifecycleError extends Error {
  override name = "LifecycleError";
}

/** Missing, or not this person's to change: the same answer, so a tool's existence doesn't leak. */
export class NotYoursError extends LifecycleError {
  override name = "NotYoursError";
}

/** What a person is told when their change waits for an admin. */
export const WAITING =
  "Everyone in the company would see this, so a Kuriko admin reviews it first. Nothing changes until they approve; it's on the tool's page meanwhile. Making the tool private never waits.";

/** Either it happened, or it waits for an admin's review. */
export type Outcome<T> = { done: T } | { review: PublishReview };

/** The tool, if this person may change it. Missing and not-yours give the same answer. */
export async function manageableTool(sql: Sql, p: Principal, id: string, action: string): Promise<Tool> {
  const tool = await getTool(sql, id);
  if (tool && canSee(p, tool) && canManage(p, tool)) return tool;
  await recordAudit(sql, { actor: p.email, action, target: id, result: "denied" });
  throw new NotYoursError(`No tool "${id}" found that you own.`);
}

/** The tool, if this person may change the tool itself (deploy, publish, roll back): its owner, an admin, or a builder. */
export async function buildableTool(sql: Sql, p: Principal, id: string, action: string): Promise<Tool> {
  const tool = await getTool(sql, id);
  if (tool && canBuildTool(p, tool)) return tool;
  await recordAudit(sql, { actor: p.email, action, target: id, result: "denied" });
  throw new NotYoursError(`No tool "${id}" found that you own or build.`);
}

async function readyDeploy(sql: Sql, tool: Tool, deploy?: string) {
  const d = deploy ? await getDeployment(sql, tool.id, deploy) : await latestReadyDeployment(sql, tool.id);
  if (!d || d.state !== "ready" || !d.revisionId)
    throw new LifecycleError(deploy ? `Deploy ${deploy} isn't ready to publish.` : `${tool.id} has no ready deploy. Deploy it first.`);
  if (d.revisionId === tool.liveRevision) throw new LifecycleError(`${d.id} is already live.`);
  return d as Deployment & { revisionId: string };
}

/** Moves traffic and records it: the step every publish and rollback ends in. */
async function promote(sql: Sql, cloud: CloudAdapter, by: string, tool: Tool, d: Deployment & { revisionId: string }, kind: "publish" | "rollback", why?: string) {
  const status = await cloud.runtime.promote(tool.id, d.revisionId);
  await recordPublication(sql, { toolId: tool.id, deploymentId: d.id, revisionId: d.revisionId, kind, byEmail: by, audience: tool.visibility }, status.url);
  await recordAudit(sql, { actor: by, action: kind === "publish" ? "publish_tool" : "rollback_tool", target: tool.id, result: "allowed", detail: `${d.id} → ${d.revisionId}${why ? `; ${why}` : ""}` });
  // Requests and reports this version says it fixes are done now that people have it.
  const closed = await closeFixed(sql, tool.id, d.id, by);
  if (closed.length) await recordAudit(sql, { actor: by, action: "close_fixed", target: tool.id, result: "allowed", detail: `${d.id}: ${closed.map((n) => `#${n}`).join(" ")}` });
}

async function askForReview(sql: Sql, p: Principal, tool: Tool, kind: PublishReview["kind"], deploymentId: string | null) {
  const review = await requestReview(sql, { toolId: tool.id, kind, deploymentId, requestedBy: p.email });
  await recordAudit(sql, { actor: p.email, action: "review_requested", target: tool.id, result: "allowed", detail: `${review.id}: ${kind}${deploymentId ? ` ${deploymentId}` : ""}` });
  return { review };
}

/** Makes a ready deploy the live version (`deploy` defaults to the latest ready one), or asks for a review. */
export async function publish(sql: Sql, cloud: CloudAdapter, p: Principal, tool: Tool, deploy?: string, kind: "publish" | "rollback" = "publish"): Promise<Outcome<Deployment>> {
  const d = await readyDeploy(sql, tool, deploy);
  // Back to a version everyone already had is a known quantity; anything new for everyone isn't.
  const seen = kind === "rollback" && (await wasLiveForOrg(sql, tool.id, d.revisionId));
  if (tool.visibility === "org" && !canAdminister(p) && !seen && (await reviewsRequired(sql))) return askForReview(sql, p, tool, kind, d.id);
  await promote(sql, cloud, p.email, tool, d, kind);
  return { done: d };
}

/** Puts back the version that was live before the current one. */
export async function rollback(sql: Sql, cloud: CloudAdapter, p: Principal, tool: Tool): Promise<Outcome<Deployment>> {
  const history = await listPublications(sql, tool.id);
  const previous = history.find((h) => h.revisionId !== tool.liveRevision);
  if (!previous) throw new LifecycleError(`Nothing to roll back to: ${tool.id} has only had one live version.`);
  return publish(sql, cloud, p, tool, previous.deploymentId, "rollback");
}

/** Shares a tool with everyone its data allows, or with only its owner. Org-wide waits for a review if it's live. */
export async function setVisibility(sql: Sql, p: Principal, tool: Tool, visibility: Tool["visibility"]): Promise<Outcome<Tool["visibility"]>> {
  if (visibility === "org" && tool.visibility !== "org" && tool.liveRevision && !canAdminister(p) && (await reviewsRequired(sql)))
    return askForReview(sql, p, tool, "share", (await deploymentForRevision(sql, tool.id, tool.liveRevision))?.id ?? null);
  await setToolVisibility(sql, tool.id, visibility);
  if (visibility === "private" && (await withdrawShareReview(sql, tool.id)))
    await recordAudit(sql, { actor: p.email, action: "review_withdrawn", target: tool.id, result: "allowed", detail: "share" });
  await recordAudit(sql, { actor: p.email, action: "set_visibility", target: tool.id, result: "allowed", detail: visibility === "org" ? `org; everyone ${tool.everyoneRole}` : visibility });
  return { done: visibility };
}

/** Names and describes a tool (its owner or an admin: callers get it from manageableTool). A string says what's wrong. */
export async function setDetails(sql: Sql, p: Principal, tool: Tool, body: Record<string, unknown>): Promise<{ name: string; description: string } | string> {
  const name = typeof body.name === "string" ? body.name.trim() : tool.name;
  const description = typeof body.description === "string" ? body.description.trim() : tool.description;
  if (!name || name.length > 100) return "name is 1 to 100 characters";
  if (!description || description.length > 2000) return "description is 1 to 2000 characters";
  await setToolDetails(sql, tool.id, { name, description });
  const changed = [name !== tool.name && "name", description !== tool.description && "description"].filter(Boolean).join(", ");
  await recordAudit(sql, { actor: p.email, action: "set_details", target: tool.id, result: "allowed", detail: changed || "unchanged" });
  return { name, description };
}

/** A change to who a tool is shared with. Everyone off makes it private to its owner and the people and teams it lists. */
export interface SharingChange {
  everyone?: "off" | EveryoneRole;
  /** People and teams to share with (or change), and, with role null, to stop sharing with. */
  share?: { kind: ToolShare["kind"]; who: string; role: ShareRole | null }[];
}

/** Who a tool is shared with, as its owner sees it. */
export const sharingOf = (t: Tool) => ({
  everyone: t.visibility === "org" ? t.everyoneRole : ("off" as const),
  people: t.shares.filter((s) => s.kind === "person").map(({ who, role }) => ({ email: who, role })),
  teams: t.shares.filter((s) => s.kind === "team").map(({ who, role }) => ({ team: who, role })),
});
export type Sharing = ReturnType<typeof sharingOf>;

/** A sharing change from outside (the API's JSON body), checked for its shape; a string says what's wrong. */
export function readSharingChange(body: Record<string, unknown>): SharingChange | string {
  const c: SharingChange = {};
  if (body.everyone !== undefined) {
    if (body.everyone !== "off" && body.everyone !== "viewer" && body.everyone !== "editor") return "everyone is off, viewer or editor";
    c.everyone = body.everyone;
  }
  if (body.share !== undefined) {
    if (!Array.isArray(body.share) || body.share.length > 50) return "share is a list of at most 50 { kind, who, role }";
    c.share = [];
    for (const x of body.share as Record<string, unknown>[]) {
      if (!x || (x.kind !== "person" && x.kind !== "team") || typeof x.who !== "string" || (x.role !== "viewer" && x.role !== "editor" && x.role !== "builder" && x.role !== null))
        return "each share is { kind: person | team, who, role: viewer | editor | builder | null }";
      c.share.push({ kind: x.kind, who: x.who.trim(), role: x.role });
    }
  }
  return c;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_SHARES = 200;

/**
 * Changes who a tool is shared with: people and teams at once, everyone at once unless the tool is
 * live and reviews are on (then sharing with everyone waits for an admin, as before). Anything else
 * in the same change still happens. Every change is in the audit log.
 */
export async function share(sql: Sql, p: Principal, tool: Tool, c: SharingChange): Promise<{ sharing: Sharing; review?: PublishReview }> {
  for (const s of c.share ?? []) {
    if (s.kind === "person" && !EMAIL.test(s.who)) throw new LifecycleError(`"${s.who}" isn't an email address.`);
    if (s.kind === "team" && (!s.who.trim() || s.who.length > 320 || /[\x00-\x1f]/.test(s.who)))
      throw new LifecycleError(`"${s.who}" isn't a team: use the group as your identity provider names it (e.g. sales@example.com).`);
    if (s.kind === "person" && s.who.toLowerCase() === tool.ownerEmail.toLowerCase()) throw new LifecycleError(`${s.who} owns ${tool.name} already.`);
  }
  const adding = (c.share ?? []).filter((s) => s.role && !tool.shares.some((x) => x.kind === s.kind && x.who === (s.kind === "person" ? s.who.toLowerCase() : s.who))).length;
  if (tool.shares.length + adding > MAX_SHARES) throw new LifecycleError(`A tool can be shared with at most ${MAX_SHARES} people and teams; share it with a team instead.`);

  for (const s of c.share ?? []) {
    const changed = await setToolShare(sql, tool.id, s, p.email);
    if (changed) await recordAudit(sql, { actor: p.email, action: "share_tool", target: tool.id, result: "allowed", detail: `${s.kind} ${s.who}: ${s.role ?? "removed"}` });
  }
  let review: PublishReview | undefined;
  if (c.everyone === "off") {
    if (tool.visibility === "org") {
      await setToolVisibility(sql, tool.id, "private");
      await recordAudit(sql, { actor: p.email, action: "set_visibility", target: tool.id, result: "allowed", detail: "private" });
    }
    // Asked to share with everyone, then changed their mind: the request no longer stands.
    if (await withdrawShareReview(sql, tool.id)) await recordAudit(sql, { actor: p.email, action: "review_withdrawn", target: tool.id, result: "allowed", detail: "share" });
  } else if (c.everyone) {
    if (tool.visibility === "org") {
      if (tool.everyoneRole !== c.everyone) {
        await setToolVisibility(sql, tool.id, "org", c.everyone);
        await recordAudit(sql, { actor: p.email, action: "set_visibility", target: tool.id, result: "allowed", detail: `org; everyone ${c.everyone}` });
      }
    } else {
      // What everyone may do is set now (nobody gets it while the tool is private); reaching them may wait.
      await setToolVisibility(sql, tool.id, "private", c.everyone);
      const r = await setVisibility(sql, p, { ...tool, everyoneRole: c.everyone }, "org");
      if ("review" in r) review = r.review;
    }
  }
  return { sharing: sharingOf((await getTool(sql, tool.id))!), ...(review && { review }) };
}

/**
 * An admin settles a review: approving makes the change as them (recorded with who asked), turning
 * it down records why. Only admins; the same answer as a missing review otherwise.
 */
export async function decide(sql: Sql, cloud: CloudAdapter, p: Principal, toolId: string, reviewId: string, decision: "approve" | "reject", note?: string): Promise<PublishReview> {
  const tool = await getTool(sql, toolId);
  const review = tool && canAdminister(p) ? await getReview(sql, toolId, reviewId) : null;
  if (!tool || !review) {
    await recordAudit(sql, { actor: p.email, action: "review_decide", target: toolId, result: "denied", detail: reviewId });
    throw new NotYoursError(`No review ${reviewId} for "${toolId}" that you can decide.`);
  }
  if (review.status !== "pending") throw new LifecycleError(`Review ${reviewId} is already ${review.status}.`);
  if (tool.status !== "active") throw new LifecycleError(`${tool.name} is ${tool.status}. Restore it first, then decide.`);
  if (!(await decideReview(sql, toolId, reviewId, { status: decision === "approve" ? "approved" : "rejected", by: p.email, note }))) throw new LifecycleError(`Review ${reviewId} was just decided by someone else.`);
  const why = `review ${reviewId} asked for by ${review.requestedBy}`;
  if (decision === "reject") {
    await recordAudit(sql, { actor: p.email, action: "review_rejected", target: toolId, result: "allowed", detail: `${why}${note ? `: ${note}` : ""}` });
    return { ...review, status: "rejected", decidedBy: p.email, note: note ?? null };
  }
  try {
    if (review.kind === "share") {
      // What everyone gets is the version that was reviewed: not one published since it was asked for.
      const d = review.deploymentId ? await getDeployment(sql, toolId, review.deploymentId) : null;
      if (!d?.revisionId || !(await shareLiveWithEveryone(sql, toolId, d.revisionId)))
        throw new LifecycleError(`${tool.name}'s live version has changed since ${review.requestedBy} asked. They need to ask again, so the version everyone gets is the one reviewed.`);
      await recordAudit(sql, { actor: p.email, action: "set_visibility", target: toolId, result: "allowed", detail: `org; ${review.deploymentId}; ${why}` });
    } else {
      const d = await readyDeploy(sql, tool, review.deploymentId!);
      await promote(sql, cloud, p.email, tool, d, review.kind, why);
    }
  } catch (e) {
    // Nothing changed: the request waits again, for another try.
    await reopenReview(sql, toolId, reviewId);
    throw e;
  }
  return { ...review, status: "approved", decidedBy: p.email, note: note ?? null };
}

/**
 * The tool, whatever its state, if this person may make this move: its owner (whose grants still
 * cover what it reads) or an admin, or an admin only. Missing and not-yours give the same answer.
 */
async function lifecycleTool(sql: Sql, p: Principal, id: string, action: string, who: "owner" | "admin"): Promise<Tool> {
  const tool = await getTool(sql, id);
  const may = tool && (canAdminister(p) || (who === "owner" && canManage(p, tool) && canView(p, tool.needs)));
  if (tool && may) return tool;
  await recordAudit(sql, { actor: p.email, action, target: id, result: "denied" });
  throw new NotYoursError(`No tool "${id}" found that you can ${action.replace(/_.*/, "")}.`);
}

/** Its owner or an admin closes a tool to everyone until it's restored. Its deploys, records and address stay. */
export async function archive(sql: Sql, p: Principal, id: string): Promise<Tool> {
  const tool = await lifecycleTool(sql, p, id, "archive_tool", "owner");
  if (!(await setToolStatus(sql, id, "archive", p.email))) throw new LifecycleError(`${tool.name} is already archived.`);
  await recordAudit(sql, { actor: p.email, action: "archive_tool", target: id, result: "allowed" });
  return (await getTool(sql, id))!;
}

/** Opens an archived tool again, exactly as it was: same live version, sharing and records. */
export async function restore(sql: Sql, p: Principal, id: string): Promise<Tool> {
  const tool = await lifecycleTool(sql, p, id, "restore_tool", "owner");
  if (!(await setToolStatus(sql, id, "restore", p.email))) throw new LifecycleError(`${tool.name} isn't archived.`);
  await recordAudit(sql, { actor: p.email, action: "restore_tool", target: id, result: "allowed" });
  return (await getTool(sql, id))!;
}

/** Every record a tool keeps, in any state, for an admin to save before it's removed. */
export async function exportTool(sql: Sql, p: Principal, id: string): Promise<{ tool: Pick<Tool, "id" | "name" | "ownerEmail" | "status">; exportedAt: Date; collections: Record<string, ToolRecord[]> }> {
  const tool = await lifecycleTool(sql, p, id, "export_tool", "admin");
  const collections = await exportRecords(sql, id);
  const n = Object.values(collections).reduce((sum, c) => sum + c.length, 0);
  await recordAudit(sql, { actor: p.email, action: "export_tool", target: id, result: "allowed", detail: `${n} records` });
  return { tool: { id: tool.id, name: tool.name, ownerEmail: tool.ownerEmail, status: tool.status }, exportedAt: new Date(), collections };
}
