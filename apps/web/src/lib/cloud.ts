// What the web app and its scripts need from the cloud they run in, by KURIKO_CLOUD. Only that cloud's
// package is loaded. Where people sign in is a separate choice (env.idp): any cloud that can read Google
// Workspace's groups can host an install whose people sign in with Google.
import type { GoogleGroupsIdentity, JobRun } from "@kuriko/adapter-core";

type Load<T> = () => Promise<T>;

/** Clouds that can read Google Workspace's groups as the web app. A new one is one line here. */
const GOOGLE_GROUPS: Record<string, Load<GoogleGroupsIdentity>> = {
  gcp: async () => (await import("@kuriko/adapter-gcp/google-groups")).gcpGoogleGroupsIdentity(),
};

/** Clouds whose migrate job can say who started it (policy apply's audit entry). */
const JOB_RUNS: Record<string, Load<JobRun>> = {
  gcp: async () => new (await import("@kuriko/adapter-gcp/job-run")).GcpJobRun(),
  azure: async () => new (await import("@kuriko/adapter-azure/job-run")).AzureJobRun(),
};

const known = <T>(table: Record<string, T>, cloud: string | null) => (cloud && Object.hasOwn(table, cloud) ? table[cloud] : undefined);

/** Whether Kuriko on this cloud can read Google Workspace's groups. */
export function readsGoogleGroups(cloud: string | null): boolean {
  return known(GOOGLE_GROUPS, cloud) !== undefined;
}

/**
 * Refuses an install set to look up Google Workspace groups on a cloud that can't: better to fail
 * when the web app starts, saying why, than at someone's first sign-in.
 */
export function checkGroupsSource(groupsSource: "token" | "google-workspace", cloud: string | null) {
  if (groupsSource === "google-workspace" && !readsGoogleGroups(cloud))
    throw new Error(
      `KURIKO_IDP_GROUPS_SOURCE=google-workspace needs a cloud that can read Google Workspace's groups ` +
        `(${Object.keys(GOOGLE_GROUPS).join(", ")}), but KURIKO_CLOUD is ${cloud ? `"${cloud}"` : "unset"}.`,
    );
}

let groups: Promise<GoogleGroupsIdentity> | undefined;

/** A token for reading Google Workspace's groups, as this install's web app. */
export async function googleGroupsToken(cloud: string | null): Promise<string> {
  const load = known(GOOGLE_GROUPS, cloud);
  if (!load) throw new Error(`Kuriko on ${cloud ?? "this cloud"} can't read Google Workspace's groups`);
  groups ??= load().catch((e: unknown) => {
    groups = undefined; // try again next time
    throw e;
  });
  return (await groups).token();
}

/** This migrate job run, as the cloud it's in sees it. */
export async function thisJobRun(cloud: string | null): Promise<JobRun> {
  const load = known(JOB_RUNS, cloud);
  if (!load) throw new Error(`KURIKO_CLOUD=${cloud ?? ""}: policy apply runs only in a cloud install (${Object.keys(JOB_RUNS).join(", ")}).`);
  return load();
}
