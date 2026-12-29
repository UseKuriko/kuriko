// The Google Cloud calls install makes, as the admin, through gcloud (so it uses their login).
import { CommandError, expiredSignIn, run, runJson } from "./exec.ts";
import { confirm, quiet, warn } from "./ui.ts";

const exists = async (args: string[]) => {
  try {
    await run("gcloud", args);
    return true;
  } catch (e) {
    if (e instanceof CommandError && /NOT_FOUND|not found|does not exist|404/i.test(e.stderr)) return false;
    throw e;
  }
};

export const account = async () => (await run("gcloud", ["config", "get", "account"])).trim();

/**
 * gcloud and Terraform sign in separately (gcloud's own login, and application-default credentials),
 * and Workspace session limits expire both. Their errors for that are hard to read, so check first.
 * `terraformOnly` for commands that never call gcloud; `gcloudOnly` for ones that never run Terraform
 * (an install Kuriko runs, where gcloud only says who you are).
 */
export async function requireSignIn(opts: { terraformOnly?: boolean; gcloudOnly?: boolean } = {}) {
  const check = async (args: string[]) => {
    try {
      await run("gcloud", args);
      return null;
    } catch (e) {
      return e instanceof CommandError && expiredSignIn(e.stderr) ? "expired" : "missing";
    }
  };
  for (let offered = false; ; offered = true) {
    const [gcloud, terraform] = await Promise.all([
      opts.terraformOnly ? null : check(["auth", "print-access-token"]),
      opts.gcloudOnly ? null : check(["auth", "application-default", "print-access-token"]),
    ]);
    if (!gcloud && !terraform) return;
    const who = await account().catch(() => "");
    const what = [gcloud && "gcloud", terraform && "Terraform"].filter(Boolean).join(" and ");
    const expired = gcloud === "expired" || terraform === "expired";
    const problem = `${what}${expired ? `'s Google sign-in${gcloud && terraform ? "s have" : " has"} expired` : ` ${gcloud && terraform ? "aren't" : "isn't"} signed in to Google`}`;
    // Both renew in one browser sign-in when gcloud's is one of them (--update-adc).
    // --force: always the browser sign-in, never gcloud's password prompt for an account it already knows.
    const fix = gcloud ? ["auth", "login", ...(who ? [who] : []), "--force", ...(terraform ? ["--update-adc"] : [])] : ["auth", "application-default", "login"];
    if (!offered && process.stdin.isTTY) {
      warn(`${problem}.`);
      if (await confirm(`  Sign in${who ? ` as ${who}` : ""} now? (opens your browser)`, true)) {
        // The terminal is gcloud's while it runs: it may ask for a password there.
        await quiet(() => run("gcloud", fix, { inherit: true }));
        continue;
      }
    }
    throw new Error(`${problem}. Run:\n  gcloud ${fix.join(" ")}`);
  }
}

export async function organizations() {
  return (await runJson<{ name: string; displayName: string; owner?: { directoryCustomerId?: string } }[]>("gcloud", ["organizations", "list", "--format=json"])).map((o) => ({
    id: o.name.split("/")[1]!,
    name: o.displayName,
    /** The Workspace customer ID (e.g. C01ab2cd3), which new groups are created under. */
    customerId: o.owner?.directoryCustomerId ?? null,
  }));
}

export async function billingAccounts() {
  return (await runJson<{ name: string; displayName: string; open: boolean }[]>("gcloud", ["billing", "accounts", "list", "--format=json"]))
    .filter((b) => b.open)
    .map((b) => ({ id: b.name.split("/")[1]!, name: b.displayName }));
}

export async function project(id: string): Promise<{ number: string; state: string } | null> {
  try {
    const p = await runJson<{ projectNumber: string; lifecycleState: string }>("gcloud", ["projects", "describe", id, "--format=json"]);
    return { number: p.projectNumber, state: p.lifecycleState };
  } catch (e) {
    if (e instanceof CommandError && /not found|does not exist|permission/i.test(e.stderr)) return null;
    throw e;
  }
}

export const createProject = (id: string, org: string) => run("gcloud", ["projects", "create", id, `--organization=${org}`, "--name=Kuriko"]);

/** A managed install's project: in Kuriko's folder for them, named and labelled for the customer. */
export const createManagedProject = (id: string, folder: string, name: string, customer: string) =>
  run("gcloud", ["projects", "create", id, `--folder=${folder}`, `--name=${name}`, `--labels=kuriko-managed=true,kuriko-customer=${customer}`]);

/** A Google identity token for the signed-in account (proves who it is to Kuriko's provisioner; lasts an hour). */
export const identityToken = async () => (await run("gcloud", ["auth", "print-identity-token"])).trim();

/**
 * A managed install's sign-in project: a small project in the customer's own organization holding
 * only the Google OAuth client (and paying for nothing; it needs no billing), so the client can be
 * Internal to their Workspace. Found again by its label.
 */
export const createSigninProject = (id: string, org: string) =>
  run("gcloud", ["projects", "create", id, `--organization=${org}`, "--name=Kuriko sign-in", "--labels=kuriko-signin=true"]);
export async function signinProjects(): Promise<string[]> {
  const out = await run("gcloud", ["projects", "list", "--filter=labels.kuriko-signin=true AND lifecycleState=ACTIVE", "--format=value(projectId)"]);
  return out.split("\n").map((p) => p.trim()).filter(Boolean);
}

/** Folders the signed-in account can see in an organization (for where managed installs go). */
export async function folders(org: string): Promise<{ id: string; name: string }[]> {
  return (await runJson<{ name: string; displayName: string }[]>("gcloud", ["resource-manager", "folders", "list", `--organization=${org}`, "--format=json"])).map((f) => ({
    id: f.name.split("/")[1]!,
    name: f.displayName,
  }));
}

export async function billingEnabled(id: string) {
  return (await runJson<{ billingEnabled?: boolean }>("gcloud", ["billing", "projects", "describe", id, "--format=json"])).billingEnabled === true;
}
export const linkBilling = (id: string, account: string) => run("gcloud", ["billing", "projects", "link", id, `--billing-account=${account}`]);

/** Projects linked to a billing account. Null when the admin can't list them. */
export async function linkedProjects(account: string): Promise<string[] | null> {
  try {
    const out = await run("gcloud", ["billing", "projects", "list", `--billing-account=${account}`, "--format=value(projectId)"]);
    return out.split("\n").map((p) => p.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** Google refused to link one more project: the billing account is at its limit. */
export const isBillingQuota = (e: unknown) => e instanceof CommandError && /billing quota exceeded|QuotaFailure/i.test(e.stderr);

export const enableApis = (id: string, apis: string[]) => run("gcloud", ["services", "enable", ...apis, `--project=${id}`]);

export async function ensureBucket(name: string, projectId: string, region: string): Promise<"created" | "exists"> {
  if (await exists(["storage", "buckets", "describe", `gs://${name}`, "--format=json"])) return "exists";
  await run("gcloud", ["storage", "buckets", "create", `gs://${name}`, `--project=${projectId}`, `--location=${region}`, "--uniform-bucket-level-access", "--public-access-prevention"]);
  await run("gcloud", ["storage", "buckets", "update", `gs://${name}`, "--versioning"]);
  return "created";
}

export async function sqlInstances(projectId: string) {
  return (await runJson<{ name: string; settings?: { userLabels?: Record<string, string> } }[]>("gcloud", ["sql", "instances", "list", `--project=${projectId}`, "--format=json"])).map((i) => ({
    name: i.name,
    kuriko: i.settings?.userLabels?.["managed-by"] === "kuriko",
  }));
}

export async function kmsLeftovers(projectId: string, region: string, ring: string, key: string) {
  const loc = [`--location=${region}`, `--project=${projectId}`, "--format=json"];
  const hasRing = await exists(["kms", "keyrings", "describe", ring, ...loc]);
  return { ring: hasRing, key: hasRing && (await exists(["kms", "keys", "describe", key, `--keyring=${ring}`, ...loc])) };
}

/** Which of these service account IDs already exist in the project (an earlier install's, say). */
export async function existingServiceAccounts(projectId: string, ids: readonly string[]): Promise<string[]> {
  const emails = (await run("gcloud", ["iam", "service-accounts", "list", `--project=${projectId}`, "--format=value(email)"])).split("\n").map((e) => e.trim());
  return ids.filter((id) => emails.includes(`${id}@${projectId}.iam.gserviceaccount.com`));
}

export async function imageExists(ref: string) {
  return exists(["artifacts", "docker", "images", "describe", ref, "--format=json"]);
}

// ---------------------------------------------------------------- secrets

export async function secretHasVersion(projectId: string, name: string) {
  if (!(await exists(["secrets", "describe", name, `--project=${projectId}`, "--format=json"]))) return null;
  const versions = await runJson<unknown[]>("gcloud", ["secrets", "versions", "list", name, `--project=${projectId}`, "--filter=state:ENABLED", "--format=json"]);
  return versions.length > 0;
}

/** Stores a secret value: passed on stdin, never as an argument, never written to disk. */
export async function storeSecret(projectId: string, name: string, value: string, labels = "managed-by=kuriko-security-team") {
  const created = await secretHasVersion(projectId, name);
  if (created === null)
    await run("gcloud", ["secrets", "create", name, `--project=${projectId}`, "--replication-policy=automatic", `--labels=${labels}`, "--data-file=-"], { input: value });
  else await run("gcloud", ["secrets", "versions", "add", name, `--project=${projectId}`, "--data-file=-"], { input: value });
}

/**
 * Checks a client ID and secret belong together without signing anyone in: Google answers a made-up
 * code with invalid_grant when the client is right, and invalid_client when it isn't.
 */
export async function oauthClientWorks(clientId: string, secret: string, redirectUri: string, tokenEndpoint = "https://oauth2.googleapis.com/token"): Promise<boolean | null> {
  try {
    const res = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: secret, code: "kuriko-install-check", redirect_uri: redirectUri, grant_type: "authorization_code" }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (body.error === "invalid_client" || body.error === "unauthorized_client") return false;
    return body.error === "invalid_grant" ? true : null;
  } catch {
    return null; // offline or blocked: can't tell
  }
}

/**
 * An OIDC provider's discovery document, checked: it must name the same issuer (as kuriko-web will
 * check) and have a token endpoint. Throws with the reason when it can't be used.
 */
export async function oidcDiscovery(issuer: string): Promise<{ issuer: string; tokenEndpoint: string }> {
  const url = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  let res: Response;
  try {
    res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new Error(`Couldn't reach ${url} (${e instanceof Error ? e.message : String(e)}).`);
  }
  if (!res.ok) throw new Error(`${url} answered ${res.status}: that isn't an OIDC issuer, or it's a different address.`);
  const doc = (await res.json().catch(() => ({}))) as { issuer?: unknown; token_endpoint?: unknown };
  if (doc.issuer !== issuer) throw new Error(`${url} says its issuer is ${JSON.stringify(doc.issuer)}, not ${issuer}. Use exactly the issuer it names.`);
  if (typeof doc.token_endpoint !== "string" || !doc.token_endpoint.startsWith("https://")) throw new Error(`${url} has no https token endpoint.`);
  return { issuer, tokenEndpoint: doc.token_endpoint };
}

// ---------------------------------------------------------------- Google Workspace groups, as the admin

async function identity<T>(projectId: string, path: string, params: Record<string, string>): Promise<T | null> {
  const token = (await run("gcloud", ["auth", "print-access-token"])).trim();
  const url = new URL(`https://cloudidentity.googleapis.com/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, "x-goog-user-project": projectId } });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Cloud Identity ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

/** A Cloud Identity write, as the admin. Returns the status, so callers can treat "already exists" as done. */
async function identityWrite(projectId: string, path: string, params: Record<string, string>, body: unknown): Promise<{ status: number; text: string }> {
  const token = (await run("gcloud", ["auth", "print-access-token"])).trim();
  const url = new URL(`https://cloudidentity.googleapis.com/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-goog-user-project": projectId, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/**
 * Creates a Google Group in the company's Workspace. With `owner`, the admin running this becomes its
 * owner and first member. Returns "exists" if a group (or user) already has that email.
 */
export async function createGroup(
  projectId: string,
  g: { customerId: string; email: string; name: string; description: string; owner: boolean },
): Promise<"created" | "exists"> {
  const r = await identityWrite(projectId, "groups", { initialGroupConfig: g.owner ? "WITH_INITIAL_OWNER" : "EMPTY" }, {
    parent: `customers/${g.customerId}`,
    groupKey: { id: g.email },
    displayName: g.name,
    description: g.description,
    labels: { "cloudidentity.googleapis.com/groups.discussion_forum": "" },
  });
  if (r.status === 409) return "exists";
  if (r.status >= 300) throw new Error(`Couldn't create ${g.email} (${r.status}): ${r.text.slice(0, 300)}`);
  return "created";
}

export interface WorkspaceGroup {
  email: string;
  name: string;
  description: string;
}

/**
 * Every group in the Workspace the admin can see, for choosing Kuriko's roles from groups the
 * company already has. Null if the admin's account can't list them (then they type a group instead).
 */
export async function listGroups(projectId: string, customerId: string): Promise<WorkspaceGroup[] | null> {
  const out: WorkspaceGroup[] = [];
  let page = "";
  do {
    const body = await identity<{ groups?: { groupKey?: { id?: string }; displayName?: string; description?: string }[]; nextPageToken?: string }>(
      projectId,
      "groups",
      { parent: `customers/${customerId}`, view: "BASIC", pageSize: "500", ...(page ? { pageToken: page } : {}) },
    );
    if (!body) return out.length ? out : null;
    for (const g of body.groups ?? [])
      if (g.groupKey?.id) out.push({ email: g.groupKey.id.toLowerCase(), name: g.displayName ?? "", description: g.description ?? "" });
    page = body.nextPageToken ?? "";
  } while (page && out.length < 20_000);
  return out.sort((a, b) => a.email.localeCompare(b.email));
}

/** Adds someone to a group as a member. Returns "exists" if they already are. */
export async function addMember(projectId: string, group: string, member: string): Promise<"added" | "exists"> {
  const found = await identity<{ name?: string }>(projectId, "groups:lookup", { "groupKey.id": group });
  if (!found?.name) throw new Error(`Group ${group} not found`);
  const r = await identityWrite(projectId, `${found.name}/memberships`, {}, { preferredMemberKey: { id: member }, roles: [{ name: "MEMBER" }] });
  if (r.status === 409) return "exists";
  if (r.status >= 300) throw new Error(`Couldn't add ${member} to ${group} (${r.status}): ${r.text.slice(0, 300)}`);
  return "added";
}

type IdentityRead = <T>(projectId: string, path: string, params: Record<string, string>) => Promise<T | null>;

/**
 * Checks whether `member` belongs to `groupName` (`groups/{id}`): tries transitive search first
 * (follows nested groups on Workspace Enterprise / Cloud Identity Premium), and falls back to
 * listing direct memberships (`view=FULL`) when transitive search returns 403/404.
 * On the fallback path, a missing direct match with any nested `GROUP` returns `"unknown"`.
 */
async function membershipIn(
  projectId: string,
  groupName: string,
  member: string,
  read: IdentityRead,
): Promise<"member" | "not-member" | "unknown"> {
  const target = member.toLowerCase();
  let page = "";
  let transitive = true;
  do {
    const body = await read<{ memberships?: { preferredMemberKey?: { id?: string }[] }[]; nextPageToken?: string }>(
      projectId,
      `${groupName}/memberships:searchTransitiveMemberships`,
      { pageSize: "500", ...(page ? { pageToken: page } : {}) },
    );
    if (!body) {
      transitive = false;
      break;
    }
    if (body.memberships?.some((m) => m.preferredMemberKey?.some((k) => k.id?.toLowerCase() === target))) return "member";
    page = body.nextPageToken ?? "";
  } while (page);
  if (transitive) return "not-member";

  // Transitive search requires Workspace Enterprise / Cloud Identity Premium; list direct members instead.
  let hasNestedGroup = false;
  page = "";
  do {
    const body = await read<{ memberships?: { preferredMemberKey?: { id?: string }; type?: string }[]; nextPageToken?: string }>(
      projectId,
      `${groupName}/memberships`,
      { view: "FULL", pageSize: "500", ...(page ? { pageToken: page } : {}) },
    );
    if (!body) return "unknown";
    for (const m of body.memberships ?? []) {
      if (m.preferredMemberKey?.id?.toLowerCase() === target) return "member";
      if (m.type === "GROUP") hasNestedGroup = true;
    }
    page = body.nextPageToken ?? "";
  } while (page);
  return hasNestedGroup ? "unknown" : "not-member";
}

/**
 * Whether `member` is in `group` (directly or through nested groups), via Cloud Identity.
 * Falls back to direct memberships when transitive search is unavailable (e.g. non-Enterprise plans).
 * `unknown`: the group or its effective members couldn't be determined.
 */
export async function groupMembership(
  projectId: string,
  group: string,
  member: string,
  read: IdentityRead = identity,
): Promise<"member" | "not-member" | "unknown"> {
  const found = await read<{ name?: string }>(projectId, "groups:lookup", { "groupKey.id": group });
  if (!found?.name) return "unknown";
  return membershipIn(projectId, found.name, member, read);
}

/**
 * Whether a group exists, and whether `member` is in it (directly, or through nested groups when
 * transitive search is available). Falls back to direct memberships when transitive search returns 403/404.
 */
export async function groupStatus(
  projectId: string,
  group: string,
  member: string,
  read: IdentityRead = identity,
): Promise<{ exists: boolean; isMember: boolean }> {
  const found = await read<{ name?: string }>(projectId, "groups:lookup", { "groupKey.id": group });
  if (!found?.name) return { exists: false, isMember: false };
  return { exists: true, isMember: (await membershipIn(projectId, found.name, member, read)) === "member" };
}

// ---------------------------------------------------------------- running a task in the cloud

/** Whether a Cloud Run job exists (the install's kuriko-migrate, for a command that has no install folder to ask). */
export const jobExists = (projectId: string, region: string, name: string) =>
  exists(["run", "jobs", "describe", name, `--project=${projectId}`, `--region=${region}`, "--format=value(name)"]);

/** The gateway's Cloud Run service as Cloud Run describes it (its tags are the tool addresses). */
export const gatewayService = (projectId: string, region: string) =>
  runJson<unknown>("gcloud", ["run", "services", "describe", "kuriko-gateway", `--project=${projectId}`, `--region=${region}`, "--format=json"]);

/**
 * Runs the migrate job once (optionally with other arguments) and waits. Returns the task's exit
 * code and its log lines, so a failure can be explained rather than just reported.
 */
export async function runJob(projectId: string, region: string, job: string, args?: string[]): Promise<{ code: number | null; logs: string[] }> {
  const loc = [`--project=${projectId}`, `--region=${region}`];
  const exec = await runJson<{ metadata: { name: string } }>("gcloud", [
    "run", "jobs", "execute", job, ...loc, "--async", "--format=json",
    ...(args ? [`--args=^;;^${args.join(";;")}`] : []),
  ]);
  const name = exec.metadata.name;
  type Status = { completionTime?: string; succeededCount?: number; conditions?: { type?: string; state?: string; status?: string; message?: string }[] };
  let status: Status = {};
  for (;;) {
    status = (await runJson<{ status?: Status }>("gcloud", ["run", "jobs", "executions", "describe", name, ...loc, "--format=json"])).status ?? {};
    if (status.completionTime) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  // Logs arrive a little after the task ends; wait for the line that records the exit code.
  for (let i = 0; i < 12; i++) {
    const entries = await runJson<{ textPayload?: string }[]>("gcloud", [
      "logging", "read",
      `resource.type="cloud_run_job" AND labels."run.googleapis.com/execution_name"="${name}"`,
      `--project=${projectId}`, "--freshness=1h", "--order=asc", "--format=json",
    ]);
    const logs = entries.map((e) => e.textPayload ?? "").filter(Boolean);
    const exit = logs.map((l) => /Container called exit\((\d+)\)/.exec(l)).find(Boolean);
    if (exit) return { code: Number(exit[1]), logs: logs.filter((l) => !/Container called exit/.test(l)) };
    await new Promise((r) => setTimeout(r, 5000));
  }
  // No exit line: the container never ran (a secret it couldn't read, an image it couldn't pull).
  // Cloud Run says why on the execution, not in the container's logs.
  const why = (status.conditions ?? []).filter((c) => c.message && (c.state ?? c.status) !== "CONDITION_SUCCEEDED" && c.status !== "True").map((c) => `${c.type}: ${c.message}`);
  return { code: null, logs: why.length ? why : ["(the job never started, and Cloud Run gave no reason)"] };
}

// ---------------------------------------------------------------- Kuriko's private images

/** The newest enabled version number of a secret (Artifact Registry needs a fixed version). */
export async function latestSecretVersion(projectId: string, name: string): Promise<string | null> {
  const out = await run("gcloud", ["secrets", "versions", "list", name, `--project=${projectId}`, "--filter=state:ENABLED", "--sort-by=~createTime", "--limit=1", "--format=value(name)"]);
  const v = out.trim().split("/").pop();
  return v || null;
}

/** A secret's enabled versions, newest first (version numbers). */
export async function enabledSecretVersions(projectId: string, name: string): Promise<string[]> {
  const out = await run("gcloud", ["secrets", "versions", "list", name, `--project=${projectId}`, "--filter=state:ENABLED", "--sort-by=~createTime", "--format=value(name)"]);
  return out.split("\n").map((l) => l.trim().split("/").pop() ?? "").filter(Boolean);
}

/** Destroys one secret version for good (its value can't be read again by anyone). */
export async function destroySecretVersion(projectId: string, name: string, version: string) {
  await run("gcloud", ["secrets", "versions", "destroy", version, `--secret=${name}`, `--project=${projectId}`, "--quiet"]);
}

/** Reads a secret the admin's own account can read (only to check it still works; never printed). */
export async function readSecret(projectId: string, name: string): Promise<string> {
  return (await run("gcloud", ["secrets", "versions", "access", "latest", `--secret=${name}`, `--project=${projectId}`])).trim();
}

/**
 * Makes sure a Google service's own service account exists (Artifact Registry's reads the token).
 *
 * On a project created moments ago, Google can refuse this with a 403 ("Caller does not have
 * required permission to use project") for a minute or two: the creator's Owner grant hasn't yet
 * reached Service Usage's check on x-goog-user-project. So a 403 is retried for a while before it
 * counts as a real refusal.
 */
export async function ensureServiceIdentity(projectId: string, service: string, waitMs = 180_000) {
  const token = (await run("gcloud", ["auth", "print-access-token"])).trim();
  const giveUp = Date.now() + waitMs;
  for (;;) {
    const res = await fetch(`https://serviceusage.googleapis.com/v1beta1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(service)}:generateServiceIdentity`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-goog-user-project": projectId },
    });
    if (res.ok) return;
    const text = await res.text();
    if (res.status !== 403 || Date.now() > giveUp) {
      throw new Error(`Couldn't set up ${service}'s service account (${res.status}): ${text.slice(0, 200)}`);
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

/**
 * Whether a registry username and token can pull one of Kuriko's images, asked the way Docker would:
 * get a pull token for the repository, then look the image version up.
 */
/**
 * Where a registry hands out pull tokens, from its answer to an unsigned request (Kuriko's registry
 * says /token; Azure's say /oauth2/token). Only ever an address on the registry's own host.
 */
export async function tokenRealm(host: string, f: typeof fetch = fetch): Promise<string> {
  const fallback = `https://${host}/token`;
  const r = await f(`https://${host}/v2/`);
  const realm = /realm="([^"]+)"/.exec(r.headers.get("www-authenticate") ?? "")?.[1];
  if (!realm) return fallback;
  const u = new URL(realm);
  return u.protocol === "https:" && u.host === host ? `${u.origin}${u.pathname}` : fallback;
}

export async function registryAccess(
  reg: { host: string; owner: string },
  username: string,
  secret: string,
  image: string,
  version: string,
): Promise<"ok" | "denied" | "missing" | "unreachable"> {
  try {
    const repo = `${reg.owner}/${image}`;
    const basic = Buffer.from(`${username}:${secret}`).toString("base64");
    // A registry that asks for Basic sign-in (ECR does) takes it on each request, with no token to get.
    const challenge = (await fetch(`https://${reg.host}/v2/`)).headers.get("www-authenticate") ?? "";
    let authorization = `Basic ${basic}`;
    if (!/^basic\b/i.test(challenge)) {
      const t = await fetch(`${await tokenRealm(reg.host)}?service=${encodeURIComponent(reg.host)}&scope=repository:${repo}:pull`, { headers: { authorization } });
      if (t.status === 401 || t.status === 403) return "denied";
      if (!t.ok) return "unreachable";
      // The Docker registry spec allows either name (Azure's registries answer access_token).
      const body = (await t.json()) as { token?: string; access_token?: string };
      authorization = `Bearer ${body.token ?? body.access_token}`;
    }
    const m = await fetch(`https://${reg.host}/v2/${repo}/manifests/${version}`, {
      method: "HEAD",
      headers: {
        authorization,
        accept: "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json",
      },
    });
    if (m.ok) return "ok";
    // ECR answers a key it can't read with 400.
    if (m.status === 401 || m.status === 403 || (m.status === 400 && authorization.startsWith("Basic"))) return "denied";
    return m.status === 404 ? "missing" : "unreachable";
  } catch {
    return "unreachable";
  }
}

// ---------------------------------------------------------------- data source credentials: who may read which secret

const ACCESSOR = "roles/secretmanager.secretAccessor";
/** projects/<p>/secrets/<name> → [project, name]. */
const splitSecret = (ref: string) => {
  const m = /^projects\/([^/]+)\/secrets\/([^/]+)$/.exec(ref);
  if (!m) throw new Error(`Not a secret reference: ${ref}`);
  return [m[1]!, m[2]!] as const;
};

/** Whether the secret exists and the admin can see it. */
export async function secretExists(ref: string): Promise<boolean> {
  const [project, name] = splitSecret(ref);
  return run("gcloud", ["secrets", "describe", name, `--project=${project}`, "--format=value(name)"]).then(() => true, () => false);
}

/** Whether `member` can read the secret through a binding on the secret itself (unconditional). */
export async function canReadSecret(ref: string, member: string): Promise<boolean> {
  const [project, name] = splitSecret(ref);
  const p = await runJson<{ bindings?: { role: string; members?: string[]; condition?: unknown }[] }>("gcloud", ["secrets", "get-iam-policy", name, `--project=${project}`, "--format=json"]);
  return !!p.bindings?.some((b) => b.role === ACCESSOR && !b.condition && b.members?.includes(member));
}

/** Lets `member` read this one secret (and no other). */
export async function allowSecret(ref: string, member: string) {
  const [project, name] = splitSecret(ref);
  await run("gcloud", ["secrets", "add-iam-policy-binding", name, `--project=${project}`, `--member=${member}`, `--role=${ACCESSOR}`, "--condition=None", "--format=none"]);
}

/** Takes that away again. Missing secrets and bindings count as done. */
export async function disallowSecret(ref: string, member: string) {
  const [project, name] = splitSecret(ref);
  if (!(await secretExists(ref))) return;
  if (!(await canReadSecret(ref, member))) return;
  await run("gcloud", ["secrets", "remove-iam-policy-binding", name, `--project=${project}`, `--member=${member}`, `--role=${ACCESSOR}`, "--condition=None", "--format=none"]);
}

// ---------------------------------------------------------------- BigQuery: which datasets Kuriko's identity can read
// Read-only. Kuriko never changes who can read a dataset: whoever manages the data grants that, in
// their own Terraform (policy plan prints what to add).

type DatasetAccess = { role?: string; userByEmail?: string; groupByEmail?: string; iamMember?: string; specialGroup?: string; domain?: string; view?: unknown; dataset?: unknown; routine?: unknown };

/** BigQuery's REST API as the admin's gcloud account. Errors come back as statuses for the caller to handle. */
async function bigquery<T>(path: string): Promise<{ status: number; body: T }> {
  const token = (await run("gcloud", ["auth", "print-access-token"])).trim();
  const res = await fetch(`https://bigquery.googleapis.com/bigquery/v2/${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}

/** The datasets in a project the admin can see. Null when BigQuery is off there, or the admin can't list it. */
export async function listDatasets(project: string): Promise<{ id: string; location: string }[] | null> {
  const r = await bigquery<{ datasets?: { datasetReference: { datasetId: string }; location: string }[] }>(`projects/${encodeURIComponent(project)}/datasets?maxResults=1000`).catch(() => null);
  if (!r || r.status !== 200) return null;
  return (r.body.datasets ?? []).map((d) => ({ id: d.datasetReference.datasetId, location: d.location }));
}

const DATASET_READ = new Set(["READER", "WRITER", "OWNER", "roles/bigquery.dataViewer", "roles/bigquery.dataEditor", "roles/bigquery.dataOwner", "roles/bigquery.admin"]);
const PROJECT_READ = new Set(["roles/bigquery.dataViewer", "roles/bigquery.dataEditor", "roles/bigquery.dataOwner", "roles/bigquery.admin", "roles/viewer", "roles/editor", "roles/owner"]);

export interface DatasetAccessDeps {
  /** Install project charged for Cloud Identity lookups (defaults to the dataset's project). */
  quotaProject?: string;
  dataset?: (project: string, dataset: string) => Promise<{ status: number; body: { access?: DatasetAccess[] } }>;
  projectIam?: (project: string) => Promise<{ bindings?: { role: string; members?: string[]; condition?: unknown }[] } | null>;
  inGroup?: (quotaProject: string, group: string, email: string) => Promise<"member" | "not-member" | "unknown">;
}

const groupFromIam = (member: string | undefined) => (member && /^group:/i.test(member) ? member.slice(6).toLowerCase() : null);

/**
 * Whether `email` (a service account) can read the dataset: through the dataset's own access list
 * (as Terraform's google_bigquery_dataset_iam_member or access blocks set it), the project's IAM,
 * a group granted either one (followed through Cloud Identity), or because the dataset is public.
 * `unknown`: the admin can't see enough to say.
 */
export async function datasetAccess(
  project: string,
  dataset: string,
  email: string,
  deps: DatasetAccessDeps = {},
): Promise<"readable" | "not-readable" | "unknown" | "missing"> {
  const member = `serviceAccount:${email}`;
  const groups = new Set<string>();
  const d = await (deps.dataset ?? ((p, ds) => bigquery<{ access?: DatasetAccess[] }>(`projects/${encodeURIComponent(p)}/datasets/${encodeURIComponent(ds)}`)))(project, dataset);
  if (d.status === 404) return "missing";
  if (d.status === 200) {
    const entries = d.body.access ?? [];
    const named = (a: DatasetAccess) =>
      a.userByEmail?.toLowerCase() === email.toLowerCase() || a.iamMember === member ||
      a.specialGroup === "allAuthenticatedUsers" || a.iamMember === "allAuthenticatedUsers" || a.iamMember === "allUsers";
    if (entries.some((a) => named(a) && DATASET_READ.has(a.role ?? ""))) return "readable";
    for (const a of entries) {
      if (!DATASET_READ.has(a.role ?? "")) continue;
      const g = a.groupByEmail?.toLowerCase() ?? groupFromIam(a.iamMember);
      if (g) groups.add(g);
    }
  }
  const p = await (deps.projectIam ?? ((proj) =>
    runJson<{ bindings?: { role: string; members?: string[]; condition?: unknown }[] }>("gcloud", ["projects", "get-iam-policy", proj, "--format=json"]).catch(() => null)))(project);
  if (p?.bindings?.some((b) => PROJECT_READ.has(b.role) && !b.condition && b.members?.includes(member))) return "readable";
  for (const b of p?.bindings ?? []) {
    if (!PROJECT_READ.has(b.role) || b.condition) continue;
    for (const m of b.members ?? []) {
      const g = groupFromIam(m);
      if (g) groups.add(g);
    }
  }
  if (groups.size) {
    const quotaProject = deps.quotaProject ?? project;
    const check = deps.inGroup ?? groupMembership;
    let sawUnknown = false;
    for (const g of groups) {
      const state = await check(quotaProject, g, email).catch(() => "unknown" as const);
      if (state === "member") return "readable";
      if (state === "unknown") sawUnknown = true;
    }
    if (sawUnknown) return "unknown";
  }
  return d.status === 200 && p ? "not-readable" : "unknown";
}
