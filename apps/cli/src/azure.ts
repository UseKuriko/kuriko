// The Azure CLI (az) calls the kuriko command makes for an Azure install. Secret values reach az on
// stdin only: never as an argument, never written to disk.
import { CommandError, run, runJson } from "./exec.ts";

/** Azure's rule for a subscription id. */
export const isSubscriptionId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
/** Key Vault's rule for a vault's name: 3 to 24 letters, digits and hyphens, starting with a letter. */
export const isVaultName = (s: string) => /^[a-zA-Z](?!.*--)[a-zA-Z0-9-]{1,22}[a-zA-Z0-9]$/.test(s);
/** Azure Database for PostgreSQL's rule for a server's name (it's part of its address). */
export const isPostgresServerName = (s: string) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(s);

/** Fails with what to do if az isn't signed in. */
export async function requireSignIn() {
  try {
    await run("az", ["account", "show", "-o", "none"]);
  } catch (e) {
    if (e instanceof CommandError && e.code === null) throw new Error("The Azure CLI (az) isn't installed: https://learn.microsoft.com/cli/azure/install-azure-cli");
    throw new Error("The Azure CLI isn't signed in. Run az login, then this again.");
  }
}

/** The names of a vault's secrets (never their values). */
export async function secretNames(vault: string): Promise<string[]> {
  return runJson<string[]>("az", ["keyvault", "secret", "list", "--vault-name", vault, "--query", "[].name", "-o", "json"]);
}

/** Whether the vault has the secret (with any value). */
export async function secretExists(vault: string, name: string): Promise<boolean> {
  return (await secretNames(vault)).includes(name);
}

/** Stores a secret's value as a new version, on stdin. */
export async function storeSecret(vault: string, name: string, value: string, tags = "managed-by=kuriko") {
  await run("az", ["keyvault", "secret", "set", "--vault-name", vault, "--name", name, "--file", "/dev/stdin", "--tags", tags, "-o", "none"], { input: value });
}

/** The names of the subscription's PostgreSQL flexible servers. */
export async function postgresServers(subscription: string): Promise<string[]> {
  return runJson<string[]>("az", ["postgres", "flexible-server", "list", "--subscription", subscription, "--query", "[].name", "-o", "json"]);
}

// ---------------------------------------------------------------- an install's jobs and apps

/** Azure's rule for a resource group's name. */
export const isResourceGroup = (s: string) => /^[-\w.()]{1,90}$/.test(s) && !s.endsWith(".");

/** Where an Azure install is: the module's subscription and resource group. */
export interface AzureInstall {
  cloud: "azure";
  subscription: string;
  resourceGroup: string;
}

/** How this file calls az: a program run with arguments, and maybe stdin. Tests pass their own. */
export type Az = (args: string[], input?: string) => Promise<string>;
export interface AzDeps {
  az?: Az;
  sleep?: (ms: number) => Promise<void>;
}
const realAz: Az = (args, input) => run("az", args, input === undefined ? {} : { input });
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const ARM = "https://management.azure.com";
const APPS_API = "api-version=2025-01-01";
const LOGS = "https://api.loganalytics.io";
/** Container Apps' Microsoft.App resources in the install's resource group. */
const appsUrl = (at: AzureInstall, path: string) => `${ARM}/subscriptions/${at.subscription}/resourceGroups/${at.resourceGroup}/providers/Microsoft.App/${path}`;
const withApi = (url: string) => `${url}${url.includes("?") ? "&" : "?"}${APPS_API}`;

async function rest<T>(az: Az, method: "get" | "post" | "patch", url: string, body?: unknown, resource?: string): Promise<T> {
  const out = await az(
    ["rest", "--method", method, "--url", url, ...(resource ? ["--resource", resource] : []), ...(body === undefined ? [] : ["--body", "@/dev/stdin"]), "-o", "json"],
    // On stdin: a policy file can be bigger than one argument may be.
    body === undefined ? undefined : JSON.stringify(body),
  );
  return (out.trim() ? JSON.parse(out) : {}) as T;
}

/** Azure's answer for a resource that isn't there. */
const notFound = (e: unknown) => e instanceof CommandError && /ResourceNotFound|\(NotFound\)|Not Found/i.test(e.stderr);

interface JobContainer {
  name?: string;
  image?: string;
  command?: string[];
  args?: string[];
  env?: { name: string; value?: string; secretRef?: string }[];
}
export interface Job {
  properties?: { environmentId?: string; template?: { containers?: JobContainer[] } };
}

/** A Container Apps job in the install's resource group, or null if there's none. */
export async function job(at: AzureInstall, name: string, deps: AzDeps = {}): Promise<Job | null> {
  try {
    return await rest<Job>(deps.az ?? realAz, "get", withApi(appsUrl(at, `jobs/${name}`)));
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

/** A setting on a job's container, as the module set it. */
export const jobSetting = (j: Job, name: string) => j.properties?.template?.containers?.[0]?.env?.find((e) => e.name === name)?.value;

/** A Container App in the install's resource group (the gateway, or kuriko-web). */
export async function containerApp(at: AzureInstall, name: string, deps: AzDeps = {}): Promise<{ properties?: { configuration?: { ingress?: { fqdn?: string } } } }> {
  return rest(deps.az ?? realAz, "get", withApi(appsUrl(at, `containerApps/${name}`)));
}

/** Who az is signed in as: a person's sign-in name, or a service principal's app id. */
export async function account(deps: AzDeps = {}): Promise<string> {
  return (await (deps.az ?? realAz)(["account", "show", "--query", "user.name", "-o", "tsv"])).trim();
}

const DONE = ["Succeeded", "Failed", "Stopped", "Degraded"];
/** How often to look at a run, and for its logs, which reach Log Analytics a minute or two after it. */
const POLL_MS = 5_000;
const LOG_POLL_MS = 15_000;
const LOG_POLLS = 40;

/** The Log Analytics query for one run's console lines, oldest first. */
export const runLogsQuery = (execution: string) => {
  if (!/^[a-z0-9-]+$/.test(execution)) throw new Error(`Not an execution name: ${execution}`);
  return `ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith '${execution}-' | order by _timestamp_d asc | project Log_s`;
};

/**
 * Starts one run of a job and waits for it, then for its logs. With `args`, the run is the job's own
 * container (image, settings, secret references) running `node <args>`. Not az containerapp job start
 * --command/--args, which replaces the whole container for that run, settings and secrets included.
 *
 * Azure records no exit code: a run that succeeded is 0, one that failed is 1, and one that failed
 * without writing anything (an image it couldn't pull, a secret it couldn't read) is null, as on GCP.
 */
export async function runJob(at: AzureInstall, name: string, args?: string[], deps: AzDeps = {}): Promise<{ code: number | null; logs: string[] }> {
  const az = deps.az ?? realAz;
  const sleep = deps.sleep ?? realSleep;
  const j = await job(at, name, { az });
  if (!j) throw new Error(`${at.resourceGroup} has no ${name} job. Is Kuriko applied there yet?`);
  const container = j.properties?.template?.containers?.[0];
  if (args && !container) throw new Error(`Azure gave no container for ${name}.`);
  const body = args ? { containers: [{ ...container, command: ["node"], args }] } : undefined;
  const started = await rest<{ name?: string }>(az, "post", withApi(appsUrl(at, `jobs/${name}/start`)), body);
  const execution = started.name;
  if (!execution) throw new Error(`Azure started ${name} but didn't say which run it is.`);

  let status = "";
  for (;;) {
    status = (await rest<{ properties?: { status?: string } }>(az, "get", withApi(appsUrl(at, `jobs/${name}/executions/${execution}`)))).properties?.status ?? "";
    if (DONE.includes(status)) break;
    await sleep(POLL_MS);
  }

  // The job's environment says which Log Analytics workspace has its console.
  const env = j.properties?.environmentId;
  const workspace = env
    ? (await rest<{ properties?: { appLogsConfiguration?: { logAnalyticsConfiguration?: { customerId?: string } } } }>(az, "get", withApi(`${ARM}${env}`))).properties?.appLogsConfiguration
        ?.logAnalyticsConfiguration?.customerId
    : undefined;
  let logs: string[] = [];
  if (workspace) {
    // Wait until the lines stop arriving (or, for a run that failed at once, until there's clearly nothing).
    for (let poll = 1, seen = -1; poll <= LOG_POLLS; poll++) {
      const r = await rest<{ tables?: { rows?: unknown[][] }[] }>(az, "post", `${LOGS}/v1/workspaces/${workspace}/query`, { query: runLogsQuery(execution) }, LOGS);
      logs = (r.tables?.[0]?.rows ?? []).map((row) => String(row[0] ?? "").replace(/\n$/, "")).filter(Boolean);
      if (logs.length && logs.length === seen) break;
      if (!logs.length && status !== "Succeeded" && poll >= 8) break;
      seen = logs.length;
      await sleep(LOG_POLL_MS);
    }
  }
  if (status === "Succeeded") return { code: 0, logs };
  if (!logs.length) return { code: null, logs: [`run ${execution}: ${status}, and it wrote nothing (the job's execution history in the Azure portal may say why)`] };
  return { code: 1, logs };
}

// ---------------------------------------------------------------- kuriko install: the subscription, its tenant, and what's made first

const GRAPH = "https://graph.microsoft.com/v1.0";
const az = realAz;
const azJson = <T>(args: string[]) => runJson<T>("az", [...args, "-o", "json"]);
/** Azure refusing for lack of permission, or a role assignment that hasn't reached the service yet. */
const forbidden = (e: unknown) => e instanceof CommandError && /Forbidden|AuthorizationFailed|AuthorizationPermissionMismatch|does not have (secrets|keys) .* permission|403/i.test(e.stderr);

/** Waits out a new role assignment: Azure can take a few minutes to honour one. */
export async function whenGranted<T>(f: () => Promise<T>, tries = 20, sleep = realSleep): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (!forbidden(e) || i >= tries) throw e;
      await sleep(15_000);
    }
  }
}

export interface Subscription {
  id: string;
  name: string;
  tenantId: string;
  isDefault: boolean;
}
export const subscriptions = () => azJson<Subscription[]>(["account", "list", "--query", "[?state=='Enabled'].{id:id,name:name,tenantId:tenantId,isDefault:isDefault}"]);

/** The subscription az uses when none is named: Entra and Microsoft Graph calls act in its tenant. */
export const currentSubscription = () => azJson<Subscription>(["account", "show", "--query", "{id:id,name:name,tenantId:tenantId,isDefault:isDefault}"]);

/** Who az is signed in as, in its current tenant. */
export const signedInUser = () => azJson<{ id: string; upn: string; mail: string | null }>(["ad", "signed-in-user", "show", "--query", "{id:id,upn:userPrincipalName,mail:mail}"]);

/** The tenant's verified domains, its default one first. */
export async function tenantDomains(): Promise<string[]> {
  const r = await azJson<{ value: { id: string; isDefault: boolean; isVerified: boolean }[] }>(["rest", "--method", "get", "--url", `${GRAPH}/domains`]);
  return r.value.filter((d) => d.isVerified).sort((x, y) => Number(y.isDefault) - Number(x.isDefault)).map((d) => d.id);
}

/** The resource providers Kuriko's Terraform uses: a new subscription has some of them off. */
export const PROVIDERS = [
  "Microsoft.App", "Microsoft.Network", "Microsoft.ContainerRegistry", "Microsoft.KeyVault", "Microsoft.ManagedIdentity",
  "Microsoft.Storage", "Microsoft.DBforPostgreSQL", "Microsoft.OperationalInsights", "Microsoft.Insights", "Microsoft.Authorization",
];
export async function registerProviders(subscription: string) {
  for (const p of PROVIDERS) await az(["provider", "register", "--subscription", subscription, "-n", p, "--wait", "-o", "none"]);
}

/**
 * Which of an install's names are taken somewhere in Azure: registries, storage accounts, the vault and
 * the database server must be unique across all of it. A vault deleted in the last 90 days still holds
 * its name.
 */
export async function takenNames(subscription: string, n: { registries: string[]; storage: string[]; vault: string; dbServer: string }): Promise<string[]> {
  const taken: string[] = [];
  const check = async (name: string, f: () => Promise<boolean>) => (await f()) || taken.push(name);
  for (const r of n.registries) await check(r, async () => (await az(["acr", "check-name", "--subscription", subscription, "-n", r, "--query", "nameAvailable", "-o", "tsv"])).trim() === "true");
  for (const s of n.storage) await check(s, async () => (await az(["storage", "account", "check-name", "--subscription", subscription, "-n", s, "--query", "nameAvailable", "-o", "tsv"])).trim() === "true");
  const available = async (provider: string, type: string, name: string, api: string) =>
    (await rest<{ nameAvailable?: boolean }>(realAz, "post", `${ARM}/subscriptions/${subscription}/providers/${provider}/checkNameAvailability?api-version=${api}`, { name, type })).nameAvailable === true;
  await check(n.vault, () => available("Microsoft.KeyVault", "Microsoft.KeyVault/vaults", n.vault, "2023-07-01"));
  await check(n.dbServer, () => available("Microsoft.DBforPostgreSQL", "Microsoft.DBforPostgreSQL/flexibleServers", n.dbServer, "2024-08-01"));
  return taken;
}

export async function ensureResourceGroup(subscription: string, name: string, location: string) {
  await az(["group", "create", "--subscription", subscription, "-n", name, "-l", location, "--tags", "managed-by=kuriko", "-o", "none"]);
}

/** Gives a person a role on one resource. Assigning one they already have changes nothing. */
export async function grant(subscription: string, principal: string, role: string, scope: string, type: "User" | "ServicePrincipal" = "User") {
  try {
    await az(["role", "assignment", "create", "--subscription", subscription, "--assignee-object-id", principal, "--assignee-principal-type", type, "--role", role, "--scope", scope, "-o", "none"]);
  } catch (e) {
    if (!(e instanceof CommandError && /RoleAssignmentExists|already exists/i.test(e.stderr))) throw e;
  }
}

/**
 * Kuriko's vault: Azure RBAC permissions (Kuriko grants single keys and secrets) and purge protection
 * (losing the user-tokens key makes every stored token unreadable). Returns its resource id.
 */
export async function ensureVault(subscription: string, group: string, name: string, location: string): Promise<string> {
  try {
    return (await az(["keyvault", "show", "--subscription", subscription, "-g", group, "-n", name, "--query", "id", "-o", "tsv"])).trim();
  } catch (e) {
    if (!notFound(e) && !(e instanceof CommandError && /was not found|ResourceNotFound/i.test(e.stderr))) throw e;
  }
  return (
    await az(["keyvault", "create", "--subscription", subscription, "-g", group, "-n", name, "-l", location,
      "--enable-rbac-authorization", "true", "--enable-purge-protection", "true", "--tags", "managed-by=kuriko", "--query", "id", "-o", "tsv"])
  ).trim();
}

/** The storage account for Terraform's state: private, signed into with Entra only (no shared keys), versioned. */
export async function ensureStateStorage(subscription: string, group: string, account: string, location: string, me: string) {
  let id = "";
  try {
    id = (await az(["storage", "account", "show", "--subscription", subscription, "-g", group, "-n", account, "--query", "id", "-o", "tsv"])).trim();
  } catch (e) {
    if (!(e instanceof CommandError && /ResourceNotFound|was not found/i.test(e.stderr))) throw e;
    id = (
      await az(["storage", "account", "create", "--subscription", subscription, "-g", group, "-n", account, "-l", location, "--sku", "Standard_LRS", "--kind", "StorageV2",
        "--min-tls-version", "TLS1_2", "--allow-blob-public-access", "false", "--allow-shared-key-access", "false", "--tags", "managed-by=kuriko", "--query", "id", "-o", "tsv"])
    ).trim();
    await az(["storage", "account", "blob-service-properties", "update", "--subscription", subscription, "-g", group, "--account-name", account, "--enable-versioning", "true", "-o", "none"]);
  }
  await grant(subscription, me, "Storage Blob Data Contributor", id);
  await whenGranted(async () => {
    const exists = (await az(["storage", "container", "exists", "--account-name", account, "-n", "tfstate", "--auth-mode", "login", "--query", "exists", "-o", "tsv"])).trim() === "true";
    if (!exists) await az(["storage", "container", "create", "--account-name", account, "-n", "tfstate", "--auth-mode", "login", "-o", "none"]);
  });
}

/** A secret's value, read with the person's own access (for Terraform's write-only inputs and checks; never printed). */
export async function readSecret(vault: string, name: string, deps: AzDeps = {}): Promise<string> {
  return (await (deps.az ?? az)(["keyvault", "secret", "show", "--vault-name", vault, "-n", name, "--query", "value", "-o", "tsv"])).replace(/\r?\n$/, "");
}

/**
 * Whether the tools' pull secret holds a real password yet: the module makes it as {} (read in memory
 * to check, never printed). One set by hand with the guide's command counts too, so it's never replaced.
 */
export async function toolPullTokenSet(vault: string, secret: string): Promise<boolean> {
  try {
    const v = JSON.parse(await readSecret(vault, secret)) as { username?: unknown; password?: unknown };
    return typeof v.username === "string" && typeof v.password === "string" && v.password.length > 0;
  } catch (e) {
    if (e instanceof SyntaxError) return false;
    throw e;
  }
}

/**
 * Gives the tools' registry token a password, straight into the vault as the pull secret tools' apps
 * use. Terraform made the token and the secret with a placeholder; it never sees the password.
 */
export async function storeToolPullToken(subscription: string, registry: string, token: string, vault: string, secret: string) {
  const password = (await az(["acr", "token", "credential", "generate", "--subscription", subscription, "-r", registry, "-n", token, "--password1", "--query", "passwords[0].value", "-o", "tsv"])).trim();
  await az(["keyvault", "secret", "set", "--vault-name", vault, "-n", secret, "--content-type", "application/json", "--file", "/dev/stdin", "--tags", "managed-by=kuriko", "-o", "none"], JSON.stringify({ username: token, password }));
}

// ---------------------------------------------------------------- kuriko install: Entra sign-in and groups

/**
 * Kuriko's sign-in app in Entra, for this tenant only: the ID token carries the person's email and
 * their security groups (as object IDs), which is all Kuriko reads. Returns its app (client) ID and object ID.
 */
export async function createSignInApp(displayName: string): Promise<{ appId: string; id: string }> {
  const app = await azJson<{ appId: string; id: string }>(["ad", "app", "create", "--display-name", displayName, "--sign-in-audience", "AzureADMyOrg", "--query", "{appId:appId,id:id}"]);
  await rest(realAz, "patch", `${GRAPH}/applications/${app.id}`, { groupMembershipClaims: "SecurityGroup", optionalClaims: { idToken: [{ name: "email", essential: false }] } });
  try {
    await az(["ad", "sp", "create", "--id", app.appId, "-o", "none"]);
  } catch (e) {
    if (!(e instanceof CommandError && /already exist|conflict/i.test(e.stderr))) throw e;
  }
  return app;
}

/** The sign-in app's (client) ID, if it still exists. */
export async function signInAppId(objectId: string): Promise<string | null> {
  try {
    return (await az(["ad", "app", "show", "--id", objectId, "--query", "appId", "-o", "tsv"])).trim() || null;
  } catch (e) {
    if (e instanceof CommandError && /does not exist|ResourceNotFound|Request_ResourceNotFound/i.test(e.stderr)) return null;
    throw e;
  }
}

/** A new client secret for the sign-in app, straight into the vault: never printed or written down. */
export async function storeSignInSecret(appId: string, vault: string, secret: string) {
  const value = (await az(["ad", "app", "credential", "reset", "--id", appId, "--display-name", "kuriko", "--years", "2", "--query", "password", "-o", "tsv"])).trim();
  await whenGranted(() => storeSecret(vault, secret, value));
}

/** Where Entra sends people back after they sign in: the install's web address, once it has one. */
export async function setRedirectUri(objectId: string, uri: string) {
  await rest(realAz, "patch", `${GRAPH}/applications/${objectId}`, { web: { redirectUris: [uri] } });
}

export interface EntraGroup {
  id: string;
  displayName: string;
}
export async function securityGroups(): Promise<EntraGroup[]> {
  const r = await azJson<EntraGroup[]>(["ad", "group", "list", "--filter", "securityEnabled eq true", "--query", "[].{id:id,displayName:displayName}"]);
  return r.sort((x, y) => x.displayName.localeCompare(y.displayName));
}
export async function createGroup(name: string): Promise<EntraGroup> {
  return azJson<EntraGroup>(["ad", "group", "create", "--display-name", name, "--mail-nickname", name, "--query", "{id:id,displayName:displayName}"]);
}
export async function addToGroup(group: string, member: string) {
  const inIt = (await az(["ad", "group", "member", "check", "--group", group, "--member-id", member, "--query", "value", "-o", "tsv"])).trim() === "true";
  if (!inIt) await az(["ad", "group", "member", "add", "--group", group, "--member-id", member]);
}
