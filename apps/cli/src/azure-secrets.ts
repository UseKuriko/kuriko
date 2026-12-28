// The secrets an Azure install's gateway may read: the module's data_source_secrets, in the install's
// main.tf. On Azure only the module grants that access (each secret on its own, never the whole vault),
// so with an install folder, kuriko policy apply changes the list in main.tf and applies just what it
// feeds: the gateway's grants and the migrate job's copy of the list (which policy plan checks against).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE_URL_SECRET, passwordInUrl, withDataSourceSecrets, type Answers, type AzureAnswers, type DataSourceSecret } from "./config.ts";
import * as azure from "./azure.ts";
import { run } from "./exec.ts";
import { applyPlan, save, useTerraformEnv } from "./steps.ts";

type AzureInstall = Answers & { azure: AzureAnswers };

const KEY_VAULT_SECRET = /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net\/secrets\/([A-Za-z0-9-]+)$/i;
/** What the list feeds when every secret is in Kuriko's own vault. */
export const SECRET_TARGETS = ["module.kuriko.azurerm_role_assignment.gateway_data_sources", "module.kuriko.azurerm_container_app_job.migrate"];

/**
 * The secrets policy.yaml names, as data_source_secrets entries, when all are in Kuriko's own vault
 * (`vault`, its address). Null if any is elsewhere: that needs its vault's resource id and a change
 * to the gateway's settings, so it's left to the admin.
 */
export function ownVaultSecrets(refs: readonly string[], vault: string): DataSourceSecret[] | null {
  const own = /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net\/?$/i.exec(vault)?.[1]?.toLowerCase();
  const names = new Set<string>();
  for (const r of refs) {
    const m = KEY_VAULT_SECRET.exec(r);
    if (!m || m[1]!.toLowerCase() !== own) return null;
    names.add(m[2]!);
  }
  return [...names].sort().map((name) => ({ name }));
}

/** The database password, read from the owner's URL in the vault for this run only: write-only in the module. */
export async function useDbPassword(a: AzureInstall) {
  useTerraformEnv({ TF_VAR_db_password: passwordInUrl(await azure.readSecret(a.azure.vault, DATABASE_URL_SECRET)) });
}

/** Sets the module's data_source_secrets to `list`, in the answers and main.tf, and applies what it feeds. */
export async function applyDataSourceSecrets(
  dir: string,
  a: AzureInstall,
  list: DataSourceSecret[],
  deps: { usePassword?: (a: AzureInstall) => Promise<void>; apply?: (dir: string) => Promise<void> } = {},
) {
  await (deps.usePassword ?? useDbPassword)(a);
  const main = join(dir, "main.tf");
  const before = { main: readFileSync(main, "utf8"), list: a.azure.dataSourceSecrets };
  writeFileSync(main, withDataSourceSecrets(before.main, list));
  a.azure.dataSourceSecrets = list;
  save(dir, a);
  try {
    await (deps.apply ?? (async (cwd) => {
      await run("terraform", ["init", "-input=false"], { cwd });
      await applyPlan(cwd, "policy-secrets", SECRET_TARGETS);
    }))(dir);
  } catch (e) {
    // Not applied: the folder goes back to saying what the install has.
    writeFileSync(main, before.main);
    a.azure.dataSourceSecrets = before.list;
    save(dir, a);
    throw e;
  }
}
