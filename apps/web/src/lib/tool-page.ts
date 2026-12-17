import "server-only";
import { canAdminister, canBuildTool, canManage, canSee, resolvePrincipal, type EveryoneRole, type Principal, type ShareRole } from "@kuriko/access";
import { fixesByDeploy, getTool, loadPolicy, latestReview, listDeployments, reviewsRequired, listPublications, people, pictures, teamChecks, type Deployment } from "@kuriko/db/client";
import { db } from "./principal.ts";
import { teamLabel } from "./usage.ts";

export interface DeployRow {
  id: string;
  state: Deployment["state"];
  message: string | null;
  by: string;
  /** Who made it, as Kuriko knows them from sign-in: their name and picture, if any. */
  byName: string | null;
  byImage: string | null;
  /** Their profile, for the card on their picture: role, teams, and how many of this tool's versions they made. */
  byProfile: { role: "Admin" | "Builder" | "Viewer"; teams: string[]; versions: number; owner: boolean } | null;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  live: boolean;
  /** When it was last live, if it has been (and isn't now). */
  wasLiveAt: string | null;
  /** Opens this deploy as a preview (signed in, through Kuriko). */
  previewHref: string | null;
  /** Feature requests and bug reports it says it fixes (deploy_files' fixes). */
  fixes: number[];
}

export interface ToolView {
  /** When the server read this (ISO): the page's first render counts times from it, so it matches the server's. */
  at: string;
  id: string;
  name: string;
  description: string;
  owner: string;
  visibility: "private" | "org";
  /** Who it's shared with (set through the gateway), and who could be added. */
  sharing: {
    everyone: "off" | EveryoneRole;
    people: { email: string; name: string | null; image: string | null; role: ShareRole }[];
    /** checked: what the directory last said (members, or not found), where Kuriko reads it; null elsewhere. */
    teams: { team: string; role: ShareRole; checked: { found: boolean; members: number } | null }[];
  };
  /** Its owner (or an admin): may change who it's shared with. Builders see the page without the Share panel. */
  canShare: boolean;
  openHref: string | null;
  live: { deploy: string; at: string; by: string; kind: "publish" | "rollback" } | null;
  /** What Instant rollback would put back. */
  rollbackTo: string | null;
  deploys: DeployRow[];
  inFlight: boolean;
  /** Publishing waits for a Kuriko admin's review for this person (policy.yaml reviews, and it reaches everyone). */
  reviewsApply: boolean;
  /** A change for everyone, waiting for an admin's review (S7), or the last one decided. */
  review: { id: string; kind: "publish" | "rollback" | "share"; deploy: string | null; status: "pending" | "rejected"; by: string; at: string; note: string | null } | null;
}

export const openHref = (tool: string, to = `/t/${tool}/`) => `/open/${tool}?to=${encodeURIComponent(to)}`;

/** What anyone who can see a tool gets: enough to show it. */
export interface ToolBasics {
  id: string;
  name: string;
  description: string;
  owner: string;
  published: boolean;
  /** Owner, admin or builder: sees deployments and previews. */
  manage: boolean;
  /** The latest ready deploy, for an owner whose tool isn't published yet. */
  latestReady: string | null;
}

export async function toolBasics(p: Principal, id: string): Promise<ToolBasics | null> {
  const tool = await getTool(db(), id);
  if (!tool || !canSee(p, tool)) return null;
  const manage = canBuildTool(p, tool);
  const latestReady = manage && !tool.liveUrl ? ((await listDeployments(db(), id, 20)).find((d) => d.state === "ready")?.id ?? null) : null;
  return { id: tool.id, name: tool.name, description: tool.description, owner: tool.ownerEmail, published: !!tool.liveUrl, manage, latestReady };
}

/** The page's data, or null if this person may not change the tool (same answer as missing). */
export async function toolView(p: Principal, id: string): Promise<ToolView | null> {
  const tool = await getTool(db(), id);
  if (!tool || !canBuildTool(p, tool)) return null;
  // Builders see deploys, not who it's shared with: that's its owner's to see and change.
  const canShare = canManage(p, tool);
  const shares = canShare ? tool.shares : [];
  const shared = shares.filter((s) => s.kind === "team").map((s) => s.who);
  const [deploys, history, review, everyone, checks, fixes, reviews, policy] = await Promise.all([
    listDeployments(db(), id), listPublications(db(), id), latestReview(db(), id), people(db()), shared.length ? teamChecks(db(), shared) : [], fixesByDeploy(db(), id),
    reviewsRequired(db()), loadPolicy(db()),
  ]);
  // Each author's role and teams, as policy.yaml sees them now (the same as their next sign-in).
  const profiles = new Map(
    everyone
      .filter((x) => deploys.some((d) => d.createdBy.toLowerCase() === x.email.toLowerCase()))
      .map((x) => {
        const who = resolvePrincipal({ email: x.email, name: x.name, idpGroups: x.idpGroups }, policy);
        const mine = new Set(x.idpGroups);
        const teams = [...new Set(who.groups.flatMap((g) => g.idpGroups.filter((i) => mine.has(i))))].map(teamLabel);
        const versions = deploys.filter((d) => d.createdBy.toLowerCase() === x.email.toLowerCase()).length;
        return [x.email.toLowerCase(), { role: who.role, teams, versions, owner: x.email.toLowerCase() === tool.ownerEmail.toLowerCase() }] as const;
      }),
  );
  const names = new Map(everyone.map((x) => [x.email.toLowerCase(), x.name]));
  const faces = await pictures(db(), [...new Set([...shares.filter((s) => s.kind === "person").map((s) => s.who), ...deploys.map((d) => d.createdBy)])]);
  const liveDeploy = deploys.find((d) => d.revisionId && d.revisionId === tool.liveRevision) ?? null;
  const current = history.find((h) => h.revisionId === tool.liveRevision) ?? null;
  const lastLive = new Map<string, Date>();
  for (const h of history) if (!lastLive.has(h.deploymentId)) lastLive.set(h.deploymentId, h.at);
  const rollbackTo = history.find((h) => h.revisionId !== tool.liveRevision)?.deploymentId ?? null;

  return {
    at: new Date().toISOString(),
    id: tool.id,
    name: tool.name,
    description: tool.description,
    owner: tool.ownerEmail,
    visibility: tool.visibility,
    sharing: {
      everyone: canShare && tool.visibility === "org" ? tool.everyoneRole : "off",
      people: shares.filter((s) => s.kind === "person").map((s) => ({ email: s.who, name: names.get(s.who) ?? null, image: faces.get(s.who) ?? null, role: s.role })),
      teams: shares.filter((s) => s.kind === "team").map((s) => {
        const c = checks.find((x) => x.team === s.who);
        return { team: s.who, role: s.role, checked: c ? { found: c.found, members: c.members } : null };
      }),
    },
    canShare,
    // Always the live version, even in a browser that last looked at a preview.
    openHref: tool.liveUrl ? openHref(id, `/t/${id}/?kuriko-preview=off`) : null,
    live: liveDeploy && current ? { deploy: liveDeploy.id, at: current.at.toISOString(), by: current.byEmail, kind: current.kind } : null,
    rollbackTo,
    // The same rule the gateway applies when publishing (lifecycle.ts publish).
    reviewsApply: reviews && tool.visibility === "org" && !canAdminister(p),
    inFlight: deploys.some((d) => d.state === "uploading" || d.state === "building" || d.state === "deploying"),
    // Waiting, or turned down (so the owner sees why); an approved one is simply what's live now.
    review:
      review && (review.status === "pending" || review.status === "rejected")
        ? {
            id: review.id,
            kind: review.kind,
            deploy: review.deploymentId,
            status: review.status,
            by: review.status === "pending" ? review.requestedBy : (review.decidedBy ?? ""),
            at: (review.decidedAt ?? review.requestedAt).toISOString(),
            note: review.note,
          }
        : null,
    deploys: deploys.map((d) => {
      const live = d.id === liveDeploy?.id;
      return {
        id: d.id,
        state: d.state,
        message: d.message,
        by: d.createdBy,
        byName: names.get(d.createdBy.toLowerCase()) ?? null,
        byImage: faces.get(d.createdBy.toLowerCase()) ?? null,
        byProfile: profiles.get(d.createdBy.toLowerCase()) ?? null,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
        error: d.error,
        live,
        wasLiveAt: !live && lastLive.has(d.id) ? lastLive.get(d.id)!.toISOString() : null,
        previewHref: d.state === "ready" ? openHref(id, `/t/${id}/?kuriko-preview=${d.id}`) : null,
        fixes: fixes.get(d.id) ?? [],
      };
    }),
  };
}
