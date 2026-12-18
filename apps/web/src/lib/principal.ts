import "server-only";
import { headers } from "next/headers";
import { canSee, resolvePrincipal, type Principal } from "@kuriko/access";
import { listTools, loadPolicy, pictures, withDirectoryTeams } from "@kuriko/db/client";
import { getAuth } from "./auth.ts";
import { db } from "./db.ts";
import type { SessionUser } from "./pass.ts";

/**
 * The signed-in person as Kuriko sees them, or null. Groups come from the IdP at their last sign-in;
 * teams tools are shared with, as the directory last said where Kuriko reads it (lib/teams.ts).
 */
export async function currentPrincipal(): Promise<Principal | null> {
  return (await currentUser())?.principal ?? null;
}

/** The signed-in person and their session user (for passes to the gateway), or null. */
export async function currentUser(): Promise<{ principal: Principal; user: SessionUser } | null> {
  // Request headers first: that marks the page per-request before any install config is read.
  const h = await headers();
  const session = await getAuth().api.getSession({ headers: h });
  if (!session) return null;
  const user = session.user as typeof session.user & { idpGroups?: string[] | string | null };
  const groups = typeof user.idpGroups === "string" ? JSON.parse(user.idpGroups) : (user.idpGroups ?? []);
  const policy = await loadPolicy(db());
  return { principal: await withDirectoryTeams(db(), resolvePrincipal({ email: user.email, name: user.name, idpGroups: groups }, policy)), user };
}

/** Their own picture from their last sign-in, or null if the IdP sent none. */
export async function myPicture(p: Principal): Promise<string | null> {
  return (await pictures(db(), [p.email])).get(p.email.toLowerCase()) ?? null;
}

export { db };

/** The tools this person can open: org-wide ones their grants cover, plus their own private ones. */
export async function visibleTools(p: Principal) {
  return (await listTools(db())).filter((t) => canSee(p, t));
}

/** Tools this person archived or owns that are archived: theirs to restore (admins restore any in Admin → Tools). */
export async function archivedTools(p: Principal) {
  return (await listTools(db())).filter((t) => t.status === "archived" && t.ownerEmail === p.email);
}
