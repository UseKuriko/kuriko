// kuriko secrets: makes Kuriko's own secrets in an install's Secret Manager, for a team that applies
// the Terraform module from its own pipeline instead of running kuriko install. The module reads these
// by name before it can apply, and their values must never pass through Terraform, so they're made
// here, the way the installer makes them. Safe to run again: a secret that exists is never replaced.
import { randomBytes } from "node:crypto";
import {
  AUTH_SECRET, DATABASE_URL_SECRET, DEFAULT_REGION, isProjectId, isRegion, ownerDatabaseUrl, roleDatabaseUrl, APP_DB_ROLES, type Answers,
} from "./config.ts";
import * as gcp from "./gcp.ts";
import { bold, dim, done, say, spinning, step } from "./ui.ts";

type Where = Pick<Answers, "project" | "region" | "dbInstanceName">;

/** Cloud SQL's rule for an instance name: lowercase letters, digits and hyphens, starting with a letter. */
export const isInstanceName = (s: string) => /^[a-z][a-z0-9-]{0,96}$/.test(s);

/** The secrets Kuriko makes, in the order they're made, and what each is for. */
export const KURIKO_SECRETS = [
  { name: DATABASE_URL_SECRET, what: "the database owner's sign-in" },
  { name: AUTH_SECRET, what: "kuriko-web's auth secret" },
  ...APP_DB_ROLES.map((r) => ({ name: r.secret, what: `${r.who}'s own database sign-in` })),
] as const;

/**
 * What to run to give Terraform the owner's database password (the `db_password` setting), read from
 * the secret so it's never typed or stored. Write-only in the module: it's sent to Cloud SQL once and
 * never reaches state. Meant for a shell or a pipeline step before `terraform apply`.
 */
export function dbPasswordCommand(project: string): string {
  return `export TF_VAR_db_password="$(gcloud secrets versions access latest --secret=${DATABASE_URL_SECRET} --project=${project} | sed -E 's|^postgres://[^:]+:([A-Za-z0-9]+)@.*|\\1|')"`;
}

/** Why the owner's secret can't be made now, or null if it can: a database already has a password we don't know. */
export function ownerSecretBlocked(a: Where, haveOwnerSecret: boolean, instances: readonly string[]): string | null {
  if (haveOwnerSecret || !instances.includes(a.dbInstanceName)) return null;
  return (
    `The database ${a.dbInstanceName} in ${a.project} already exists, but ${DATABASE_URL_SECRET} doesn't. ` +
    `A new one would hold a password the database doesn't have, and Kuriko would be locked out of it. ` +
    `Restore the secret, or pick a different database name (--db-instance).`
  );
}

export interface SecretsResult {
  made: string[];
  kept: string[];
}

/**
 * Makes each of Kuriko's secrets that isn't there yet, with values from the installer's own builders so an
 * install made this way is the same as one the installer makes. Values go to gcloud on stdin: never to disk,
 * an argument, or Terraform. Never rotates or replaces one that exists.
 */
export async function ensureKurikoSecrets(a: Where): Promise<SecretsResult> {
  const have = new Map<string, boolean>();
  for (const s of KURIKO_SECRETS) have.set(s.name, (await gcp.secretHasVersion(a.project, s.name)) === true);
  const blocked = ownerSecretBlocked(a, have.get(DATABASE_URL_SECRET)!, (await gcp.sqlInstances(a.project)).map((i) => i.name));
  if (blocked) throw new Error(blocked);

  const made: string[] = [];
  const store = async (name: string, value: string) => {
    await gcp.storeSecret(a.project, name, value, "managed-by=kuriko");
    made.push(name);
  };
  if (!have.get(DATABASE_URL_SECRET)) await store(DATABASE_URL_SECRET, ownerDatabaseUrl(a, randomBytes(20).toString("hex")));
  if (!have.get(AUTH_SECRET)) await store(AUTH_SECRET, randomBytes(36).toString("base64url"));
  for (const r of APP_DB_ROLES) if (!have.get(r.secret)) await store(r.secret, roleDatabaseUrl(a, r.role, randomBytes(20).toString("hex")));
  return { made, kept: KURIKO_SECRETS.map((s) => s.name).filter((n) => !made.includes(n)) };
}

export async function secrets(opts: { project?: string; region?: string; dbInstance?: string }) {
  const { project, region = DEFAULT_REGION, dbInstance = "kuriko" } = opts;
  if (!project || !isProjectId(project)) throw new Error("Say which Google Cloud project: kuriko secrets --project <project-id>");
  if (!isRegion(region)) throw new Error(`${region} isn't a region (like europe-west2).`);
  if (!isInstanceName(dbInstance)) throw new Error(`${dbInstance} isn't a Cloud SQL instance name (lowercase letters, digits and hyphens, starting with a letter).`);

  await gcp.requireSignIn({ gcloudOnly: true });
  step(`Kuriko's own secrets in ${project}`);
  say(dim(`  For the Terraform module with region = ${region} and db_instance_name = ${dbInstance}: the URLs name both, so they have to match.`));
  const r = await spinning("Making what's missing", () => ensureKurikoSecrets({ project, region, dbInstanceName: dbInstance }));
  for (const s of KURIKO_SECRETS) done(`${s.name} ${dim(`(${s.what}; ${r.made.includes(s.name) ? "made" : "already there, left as it is"})`)}`);
  say("");
  say(`  Before ${bold("terraform apply")}, give Terraform the database password (it's sent to Cloud SQL once and never kept in state):`);
  say(`    ${dbPasswordCommand(project)}`);
  say(dim("  A pipeline runs the same line in the step before apply. Nothing here changes a secret that already exists."));
}
