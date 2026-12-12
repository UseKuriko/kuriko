/** Where Google's OIDC endpoints live besides the issuer; Better Auth must trust them to sign people in. */
export const GOOGLE_OIDC_ORIGINS = ["https://oauth2.googleapis.com", "https://openidconnect.googleapis.com", "https://www.googleapis.com"];

const EMAIL = /^[^\s'"\\]+@[^\s'"\\]+$/;

export type GroupLookup = (email: string, candidates: string[]) => Promise<string[]>;

/**
 * Google Workspace doesn't put groups in sign-in tokens, so they're looked up at every sign-in.
 * Only the groups Kuriko's policy names are checked (`candidates`, by group email such as
 * `kuriko-builders@company.com`): for each, Kuriko lists its members, nested groups included, and
 * looks for the person. Kuriko never learns which other groups someone is in.
 *
 * Runs as the web app's own identity, which a Workspace admin gives the Groups Reader role: the
 * token comes from the cloud Kuriko runs in (lib/cloud.ts), so this works wherever Kuriko runs. That role can list a group's members but can't ask "which groups
 * is this person in?", which is why the lookup starts from the groups.
 */
export function googleWorkspaceGroups(opts: { getToken: () => Promise<string | null | undefined>; fetch?: typeof fetch }): GroupLookup {
  const getToken = opts.getToken;
  const doFetch = opts.fetch ?? fetch;

  async function call<T>(token: string | null | undefined, path: string, params: Record<string, string>): Promise<T | null> {
    const url = new URL(`https://cloudidentity.googleapis.com/v1/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await doFetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Google group lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  }

  async function isMember(token: string | null | undefined, group: string, email: string) {
    // A group that policy names but Workspace doesn't have (renamed, deleted) gives no access.
    const found = await call<{ name?: string }>(token, "groups:lookup", { "groupKey.id": group });
    if (!found?.name) return false;
    let page = "";
    do {
      const body = await call<{ memberships?: { preferredMemberKey?: { id?: string }[] }[]; nextPageToken?: string }>(
        token,
        `${found.name}/memberships:searchTransitiveMemberships`,
        { pageSize: "500", ...(page ? { pageToken: page } : {}) },
      );
      for (const m of body?.memberships ?? []) if (m.preferredMemberKey?.some((k) => k.id?.toLowerCase() === email)) return true;
      page = body?.nextPageToken ?? "";
    } while (page);
    return false;
  }

  const lookup = async (rawEmail: string, candidates: string[]) => {
    const email = rawEmail.toLowerCase();
    if (!EMAIL.test(email)) throw new Error("Can't look up groups for that email address");
    // Policy can also name groups that aren't Workspace groups (no @); those can't match here.
    const groups = [...new Set(candidates.map((g) => g.toLowerCase()).filter((g) => EMAIL.test(g)))].sort();
    if (!groups.length) return [];
    const token = await getToken();
    const member = await Promise.all(groups.map((g) => isMember(token, g, email)));
    return groups.filter((_, i) => member[i]);
  };
  return lookup;
}

/**
 * Everyone in a group, nested groups included, by email: the members of a team a tool is shared
 * with (lib/teams.ts). Null when Workspace has no such group. Same role and identity as above:
 * Groups Reader can list a group's members, which is all this asks.
 */
export function googleGroupMembers(opts: { getToken: () => Promise<string | null | undefined>; fetch?: typeof fetch }): (group: string) => Promise<string[] | null> {
  const getToken = opts.getToken;
  const doFetch = opts.fetch ?? fetch;
  return async (group) => {
    if (!EMAIL.test(group)) return null; // not a Workspace group's email: Workspace can't have it
    const token = await getToken();
    const call = async <T,>(path: string, params: Record<string, string>): Promise<T | null> => {
      const url = new URL(`https://cloudidentity.googleapis.com/v1/${path}`);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const res = await doFetch(url, { headers: { authorization: `Bearer ${token}` } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Google group lookup failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      return (await res.json()) as T;
    };
    const found = await call<{ name?: string }>("groups:lookup", { "groupKey.id": group.toLowerCase() });
    if (!found?.name) return null;
    const members = new Set<string>();
    let page = "";
    do {
      const body = await call<{ memberships?: { preferredMemberKey?: { id?: string }[] }[]; nextPageToken?: string }>(
        `${found.name}/memberships:searchTransitiveMemberships`,
        { pageSize: "500", ...(page ? { pageToken: page } : {}) },
      );
      for (const m of body?.memberships ?? []) for (const k of m.preferredMemberKey ?? []) if (k.id && EMAIL.test(k.id)) members.add(k.id.toLowerCase());
      page = body?.nextPageToken ?? "";
    } while (page);
    return [...members].sort();
  };
}

export interface DirectoryGroup {
  email: string;
  name: string;
}

/**
 * Every group in the Workspace, for choosing a team to share a tool with. The listing needs the
 * Workspace's customer ID, which a group knows: `anchors` are groups Kuriko already uses (the ones
 * policy.yaml names), and the first one Workspace has gives it. Null if there's none to start from,
 * or Groups Reader isn't allowed to list groups; the Share panel then lets people type a team.
 */
export function googleDirectoryGroups(opts: { getToken: () => Promise<string | null | undefined>; fetch?: typeof fetch }): (anchors: string[]) => Promise<DirectoryGroup[] | null> {
  const getToken = opts.getToken;
  const doFetch = opts.fetch ?? fetch;
  let customer: string | null = null;
  return async (anchors) => {
    const token = await getToken();
    const call = async <T,>(path: string, params: Record<string, string> = {}): Promise<T | null> => {
      const url = new URL(`https://cloudidentity.googleapis.com/v1/${path}`);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const res = await doFetch(url, { headers: { authorization: `Bearer ${token}` } });
      if (res.status === 404 || res.status === 403) return null;
      if (!res.ok) throw new Error(`Google group listing failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      return (await res.json()) as T;
    };
    if (!customer) {
      for (const g of anchors.filter((a) => EMAIL.test(a))) {
        const found = await call<{ name?: string }>("groups:lookup", { "groupKey.id": g.toLowerCase() });
        const group = found?.name ? await call<{ parent?: string }>(found.name) : null;
        if (group?.parent?.startsWith("customers/")) {
          customer = group.parent;
          break;
        }
      }
      if (!customer) return null;
    }
    const out: DirectoryGroup[] = [];
    let page = "";
    do {
      const body = await call<{ groups?: { groupKey?: { id?: string }; displayName?: string }[]; nextPageToken?: string }>("groups", {
        parent: customer,
        view: "BASIC",
        pageSize: "500",
        ...(page ? { pageToken: page } : {}),
      });
      if (!body) return out.length ? out : null;
      for (const g of body.groups ?? []) if (g.groupKey?.id) out.push({ email: g.groupKey.id.toLowerCase(), name: g.displayName ?? "" });
      page = body.nextPageToken ?? "";
    } while (page && out.length < 20_000);
    return out.sort((a, b) => a.email.localeCompare(b.email));
  };
}
