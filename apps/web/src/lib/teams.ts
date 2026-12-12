import "server-only";
// The members of teams tools are shared with, read from the directory where Kuriko can (Google
// Workspace: sign-in only reports the groups policy.yaml names, so a team used only for sharing
// would otherwise never match). kuriko-web holds Groups Reader, so it does the reading and records
// the answer (migrations/0022); the gateway uses it for every access decision (withTeams).
//
// A team is read when it's shared from Kuriko, and again once its last check is more than
// TEAM_MAX_AGE old, when someone signs in, opens a tool shared with it, or loads Kuriko. So joining
// or leaving a team shows within minutes. Elsewhere (Okta, Entra), teams come from sign-in.
import { isSystemGroup } from "@kuriko/access";
import { saveTeam, sharedTeams, staleTeams, type Sql } from "@kuriko/db/client";
import { googleDirectoryGroups, googleGroupMembers, type DirectoryGroup } from "./google-groups.ts";
import { googleGroupsToken } from "./cloud.ts";
import { env } from "./env.ts";

export const TEAM_MAX_AGE_S = 10 * 60;
const getToken = () => googleGroupsToken(env.cloud);
/** How long one refresh may hold up a page or sign-in; whatever's left is read next time. */
const BUDGET_MS = 4000;

let members: ((group: string) => Promise<string[] | null>) | null | undefined;
const directory = () => (members === undefined ? (members = env.idp.groupsSource === "google-workspace" ? googleGroupMembers({ getToken }) : null) : members);

/**
 * Reads these teams' members from the directory now (`force`), or those not read in the last
 * TEAM_MAX_AGE (by default every team any tool is shared with). Never throws: a failed read leaves
 * the last answer in place, and is logged.
 */
export async function refreshTeams(sql: Sql, o: { teams?: string[]; toolId?: string; force?: boolean } = {}): Promise<void> {
  const read = directory();
  if (!read) return;
  try {
    const teams = o.teams ?? (await sharedTeams(sql, o.toolId));
    const due = o.force ? teams : await staleTeams(sql, teams, TEAM_MAX_AGE_S);
    if (!due.length) return;
    const work = Promise.all(
      due.map(async (team) => {
        try {
          await saveTeam(sql, team, await read(team));
        } catch (e) {
          console.error(`Kuriko couldn't read ${team}'s members: ${e instanceof Error ? e.message : e}`);
        }
      }),
    );
    await Promise.race([work, new Promise((r) => setTimeout(r, BUDGET_MS))]);
  } catch (e) {
    console.error(`Kuriko couldn't check teams: ${e instanceof Error ? e.message : e}`);
  }
}

const LISTING_MAX_AGE_MS = 10 * 60 * 1000;
let lister: ((anchors: string[]) => Promise<DirectoryGroup[] | null>) | null | undefined;
let listing: { at: number; groups: DirectoryGroup[] | null } | null = null;

/**
 * Every group in the directory, for the Share panel to search (kept for 10 minutes), or null where
 * Kuriko can't list them (another IdP, or Groups Reader isn't allowed to): then teams are typed in.
 */
export async function directoryGroups(sql: Sql): Promise<DirectoryGroup[] | null> {
  if (lister === undefined) lister = env.idp.groupsSource === "google-workspace" ? googleDirectoryGroups({ getToken }) : null;
  if (!lister) return null;
  if (listing && Date.now() - listing.at < LISTING_MAX_AGE_MS) return listing.groups;
  try {
    // Groups policy.yaml names give the Workspace's customer ID, which the listing needs.
    const anchors = (await sql<{ g: string }[]>`select idp_group as g from role_rules union select idp_group from idp_group_links`).map((r) => r.g);
    // Google's own mailbox groups (abuse@, postmaster@) aren't teams: left out, as `kuriko groups` does.
    const all = await lister(anchors);
    listing = { at: Date.now(), groups: all && all.filter((g) => !isSystemGroup(g.email)) };
  } catch (e) {
    console.error(`Kuriko couldn't list the directory's groups: ${e instanceof Error ? e.message : e}`);
    listing = { at: Date.now(), groups: null };
  }
  return listing.groups;
}
