// kuriko secret set <name>: stores a data source's credential (an API token, a database URL, a key)
// in the install's own Secret Manager, for policy.yaml to name. Typed hidden (or piped in, e.g. from a
// password manager's CLI), never shown, never written to a file. In your own cloud it's stored with
// your gcloud, az or aws; for an install Kuriko runs, it goes through Kuriko, which checks you're an admin there.
import * as aws from "./aws.ts";
import * as azure from "./azure.ts";
import { isKurikoRun } from "./config.ts";
import * as gcp from "./gcp.ts";
import { installWhere, isAws, isAzure } from "./jobs.ts";
import { ensureUpToDate } from "./gitops.ts";
import { requireInstallsRoot, shortPath } from "./installs.ts";
import { remoteTask } from "./kuriko-run.ts";
import { POLICY_FILE } from "./policy.ts";
import { chooseInstall } from "./status.ts";
import { loadAnswers } from "./steps.ts";
import { askSecret, bold, dim, done, say, spinning, step } from "./ui.ts";

/** The cloud's rules for a secret's name, minus Kuriko's own (kuriko-*), which only Kuriko sets. */
export function checkSecretName(name: string, cloud: "gcp" | "azure" | "aws" = "gcp"): string | null {
  if (cloud === "azure" ? !/^[A-Za-z0-9-]{1,127}$/.test(name) : !/^[A-Za-z0-9_-]{1,255}$/.test(name))
    return cloud === "azure" ? "A Key Vault secret's name is letters, digits and - (up to 127)." : "A secret's name is letters, digits, - and _ (up to 255).";
  if (/^kuriko-/i.test(name)) return "Names starting kuriko- are Kuriko's own secrets. Choose another, like hubspot-token.";
  return null;
}

async function readValue(): Promise<string> {
  if (process.stdin.isTTY) return (await askSecret("   Value (hidden as you type or paste):")).trim();
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

export async function secret(name: string, opts: { dir?: string }) {
  step("Checking this machine");
  await ensureUpToDate(requireInstallsRoot(process.cwd(), opts.dir));
  const dir = await chooseInstall(opts.dir, "Which install is it for?", ["installed"], { partial: "finish it with kuriko install" }, { azure: true, aws: true });
  const a = loadAnswers(dir, { azure: true, aws: true });
  const where = installWhere(a);
  const bad = checkSecretName(name, isAzure(where) ? "azure" : isAws(where) ? "aws" : "gcp");
  if (bad) throw new Error(bad);
  const remote = isKurikoRun(a) ? a : null;
  if (isAzure(where)) await azure.requireSignIn();
  else if (isAws(where)) {
    await aws.requireSignIn();
    const account = await aws.account();
    if (account !== a.aws!.account) throw new Error(`aws is signed in to account ${account}, but ${a.project} is in account ${a.aws!.account}. Sign in to that one, then run this again.`);
  } else await gcp.requireSignIn({ gcloudOnly: true });
  done(`Install ${bold(a.project)} ${dim(`(${shortPath(dir)}${remote ? ", run by Kuriko" : ""})`)}`);

  // Where it goes: Kuriko's own Key Vault on Azure, Secrets Manager in the install's region on AWS.
  const store = isAzure(where) ? `Key Vault ${a.azure!.vault}` : isAws(where) ? `Secrets Manager in ${where.region}` : `${remote ? "your install's" : `${a.project}'s`} Secret Manager`;
  step(`Secret ${name}`);
  say(dim(`   It goes straight to ${store}. It isn't shown or saved anywhere else.`));
  const value = await readValue();
  if (!value) throw new Error("No value given; nothing was stored.");
  if (value.length > 64 * 1024) throw new Error("That's over 64 KB, bigger than any credential should be.");
  if (isAzure(where)) await spinning(`Storing ${name}`, () => azure.storeSecret(a.azure!.vault, name, value, "managed-by=kuriko-admin"));
  else if (isAws(where)) await spinning(`Storing ${name}`, () => storeAws(where, name, value));
  else if (remote) await remoteTask(remote, "secret-set", { name, value }, `Storing ${name}`);
  else await spinning(`Storing ${name}`, () => gcp.storeSecret(a.project, name, value, "managed-by=kuriko-admin"));
  done(`${name} is stored in ${isAzure(where) || isAws(where) ? store : `${a.project}'s Secret Manager`}`);
  say(dim(`   Name it in ${POLICY_FILE} (secret: ${name}) for a data source, then: kuriko policy plan`));
}

/** Secrets Manager makes a secret once, then takes new values: one waiting to be deleted can't be either. */
async function storeAws(at: aws.AwsInstall, name: string, value: string) {
  const state = await aws.secretState(at, name);
  if (state === "deleted") throw new Error(`${name} is waiting to be deleted in Secrets Manager. Restore it (aws secretsmanager restore-secret --secret-id ${name}) or choose another name.`);
  if (state === "exists") await aws.putSecret(at, name, value);
  else await aws.createSecret(at, name, value);
}
