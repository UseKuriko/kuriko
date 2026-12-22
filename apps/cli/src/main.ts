#!/usr/bin/env node
import { parseArgs } from "node:util";
import { destroy } from "./destroy.ts";
import { install } from "./install.ts";
import { managed } from "./managed.ts";
import { list } from "./list.ts";
import { upgrade } from "./upgrade.ts";
import { init } from "./init.ts";
import { policy, pullPolicy } from "./policy.ts";
import { groups } from "./groups.ts";
import { person } from "./person.ts";
import { tools } from "./tools.ts";
import { secret } from "./secret.ts";
import { addresses } from "./addresses.ts";
import { migrate } from "./migrate.ts";
import { secrets } from "./secrets.ts";
import { keys } from "./keys.ts";
import { RELEASE } from "./release.ts";
import { installsRoot, shortPath } from "./installs.ts";
import { bold, dim, red } from "./ui.ts";

/** Where the options say an install is, for the commands that take any cloud. */
const whereOf = (v: Values) => ({ cloud: v.cloud, project: v.project, region: v.region, subscription: v.subscription, resourceGroup: v["resource-group"], prefix: v.prefix });

type Values = { dir?: string; file?: string; project?: string; region?: string; "db-instance"?: string; cloud?: string; subscription?: string; "resource-group"?: string; vault?: string; "db-server"?: string; prefix?: string; "allow-dirty"?: boolean; confirm?: string; "dry-run"?: boolean; yes?: boolean; to?: string };

interface Command {
  usage: string;
  summary: string;
  details: string[];
  /** Left out of the list of commands; it still works, and kuriko help <command> shows it. */
  hidden?: true;
  run: (v: Values, args: string[]) => Promise<void>;
}

const COMMANDS: Record<string, Command> = {
  install: {
    usage: "install [--dir <install>] [--allow-dirty]",
    summary: "Put Kuriko in your own Google Cloud, Azure or AWS",
    details: [
      "Walks through every step, including the ones done in your sign-in provider's admin pages,",
      "explaining each and checking it before moving on. Takes about 30 minutes, mostly waiting for",
      "the database. Safe to re-run: it continues where it stopped.",
      "Google Cloud signs in with Google Workspace, Azure with Entra ID, AWS with Okta, Entra or another",
      "OIDC provider (its names in Route 53 zones in the account). Each needs that cloud's CLI signed in.",
      "From a checkout, KURIKO_AWS_DEV_IMAGES=<tag> runs images you push by hand on AWS (development).",
      "",
      "  --dir <install>   Continue a specific install, by project ID (default: asks, if there are any)",
      "  --allow-dirty     Install from a checkout with uncommitted changes (images get a -dirty tag)",
    ],
    run: (v) => install({ dir: v.dir, allowDirty: v["allow-dirty"] }),
  },
  // Managed by Kuriko is no longer offered: this is for installs set up before it closed.
  managed: {
    hidden: true,
    usage: "managed [--dir <install>] [--allow-dirty]",
    summary: "For Kuriko's operators: set up Kuriko for a customer, in Kuriko's own Google Cloud",
    details: [
      "One project per customer, in the folder managed.json names (asked the first time). Their people sign in",
      "with Google Workspace, Okta, Entra or another OIDC provider; they need no Google Cloud. What their IT does",
      "is written to SETUP.md in the install's folder, to send them. Stop any time and run it again to continue.",
      "Upgrade, list, policy and destroy work on managed installs like any other.",
      "",
      "  --dir <install>   Continue a specific install, by project ID (default: asks, if there are any)",
      "  --allow-dirty     Install from a checkout with uncommitted changes (images get a -dirty tag)",
    ],
    run: (v) => managed({ dir: v.dir, allowDirty: v["allow-dirty"] }),
  },
  secrets: {
    usage: "secrets --project <project-id> [--region <region>] [--db-instance <name>]\n       secrets --cloud azure --subscription <id> --vault <name> --db-server <name>\n       secrets --cloud aws --region <region> [--prefix <prefix>]",
    summary: "Make Kuriko's own secrets in a project's Secret Manager, for installing with Terraform only",
    details: [
      "For a team that applies Kuriko's Terraform module from its own pipeline instead of running kuriko install.",
      "The module reads four secrets by name before it can apply: the database owner's sign-in, kuriko-web's",
      "auth secret, and the gateway's and kuriko-web's own database sign-ins. Their values never pass through",
      "Terraform, so they're made here, the way kuriko install makes them. Safe to run again: a secret that's",
      "there is left as it is. It needs gcloud signed in with access to the project's Secret Manager.",
      "",
      "  --project <id>       The Google Cloud project that holds this install (one install per project)",
      "  --region <region>    The module's region (default europe-west2); the secrets name it",
      "  --db-instance <name> The module's db_instance_name (default kuriko); the secrets name it",
      "",
      "On Azure (--cloud azure), the secrets go in Kuriko's Key Vault, with az signed in as someone who can",
      "write secrets there (Key Vault Secrets Officer):",
      "  --subscription <id>  The subscription the install is in",
      "  --vault <name>       Kuriko's Key Vault (the module's key_vault_id)",
      "  --db-server <name>   The module's database server (db_server_name, or <name>-kuriko); the secrets name it",
      "",
      "On AWS (--cloud aws), the secrets go in Secrets Manager, with aws signed in as someone who can make them:",
      "  --region <region>    The install's region (default: the AWS CLI's AWS_REGION)",
      "  --prefix <prefix>    The module's prefix (default kuriko); the database URLs name it",
    ],
    run: (v) => secrets({ cloud: v.cloud, project: v.project, region: v.region, dbInstance: v["db-instance"], subscription: v.subscription, vault: v.vault, dbServer: v["db-server"], prefix: v.prefix }),
  },
  migrate: {
    usage: "migrate --project <project-id> [--region <region>]\n       migrate --cloud azure --subscription <id> --resource-group <group>\n       migrate --cloud aws --region <region> [--prefix <prefix>]",
    summary: "Run an install's database migration and wait for it, for a pipeline that applies the Terraform module itself",
    details: [
      "Kuriko itself can't change its database's structure, on purpose: only the migrate job can. kuriko install",
      "and kuriko upgrade run it for you; with Terraform only, your pipeline runs this after each upgrade.",
      "Safe to run again. Exits non-zero, with the job's last log lines, if the migration fails.",
      "",
      "Upgrade in this order, so the version still serving never meets a schema it can't use:",
      "  1. apply with the new images.migrate (leave images.web and images.gateway on the old version)",
      "  2. kuriko migrate --project <id>",
      "  3. apply again with the new images.web and images.gateway",
      "(On Azure and AWS, the module's release.migrate_version, then release.version.)",
      "",
      "  --project <id>     The Google Cloud project that holds this install",
      "  --region <region>  The module's region (default europe-west2)",
      "",
      "On Azure (--cloud azure), with az signed in:",
      "  --subscription <id>       The subscription the install is in",
      "  --resource-group <group>  The module's resource_group_name",
      "",
      "On AWS (--cloud aws), with aws signed in:",
      "  --region <region>         The install's region (default: the AWS CLI's AWS_REGION)",
      "  --prefix <prefix>         The module's prefix (default kuriko)",
    ],
    run: (v) => migrate(whereOf(v)),
  },
  addresses: {
    usage: "addresses --project <project-id> [--region <region>]\n       addresses --cloud azure --subscription <id> --resource-group <group>",
    summary: "How many tool addresses an install has free, and how many tools hold one",
    details: [
      "Each tool gets an address of its own, and a new tool can't open once none is free. kuriko install and",
      "kuriko upgrade keep a supply; with the Terraform module you raise tool_address_count, and this says when.",
      "Also warns if an address in use isn't on the gateway any more, which happens if tool_address_count is lowered.",
      "Needs to read the gateway's Cloud Run service (or Container App) and run the install's kuriko-migrate job.",
      "On AWS each tool's address is a name under the tools domain, with no limit, so there's nothing to manage.",
      "",
      "  --project <id>     The Google Cloud project that holds this install",
      "  --region <region>  The module's region (default europe-west2)",
      "",
      "On Azure (--cloud azure), with az signed in:",
      "  --subscription <id>       The subscription the install is in",
      "  --resource-group <group>  The module's resource_group_name",
    ],
    run: (v) => addresses(whereOf(v)),
  },
  list: {
    usage: "list",
    summary: "Show your installs, how far each got, and their URLs",
    details: ["Reads each install's Terraform state, so it shows what's actually in the cloud."],
    run: () => list(),
  },
  upgrade: {
    usage: "upgrade [--dir <install>] [--dry-run] [--allow-dirty]",
    summary: "Move an install to the version in this checkout",
    details: [
      "Shows the version change, the commits in it and what changes in the cloud, then asks.",
      "Builds and pushes the new images, migrates the database with the new version, and only then",
      "switches the web app and gateway over. Never deletes anything; a plan that would is refused.",
      "In Azure: moves to this CLI's release (Azure copies Kuriko's published images, so nothing is built),",
      "in the three steps of the Azure guide, with az signed in. Tops up tool addresses as on Google Cloud.",
      "In AWS: the same three steps of the AWS guide, with aws signed in; the new release's images are",
      "copied into the install as it goes.",
      "",
      "  --dir <install>   Which install, by its folder's name (default: asks, if there's more than one)",
      "  --dry-run         Show what would change, change nothing (no images built)",
      "  --allow-dirty     Upgrade to a checkout with uncommitted changes (images get a -dirty tag)",
    ],
    run: (v) => upgrade({ dir: v.dir, allowDirty: v["allow-dirty"], dryRun: v["dry-run"] }),
  },
  policy: {
    usage:
      "policy plan|apply [--dir <install> | --project <id> [--region <region>] [--file <path>]] [--yes]\n" +
      "       policy plan|apply --cloud azure --subscription <id> --resource-group <group> [--file <path>] [--yes]\n" +
      "       policy plan|apply --cloud aws --region <region> [--prefix <prefix>] [--file <path>] [--yes]",
    summary: "Change who can do what: roles, data sources and access, from the install's policy.yaml",
    details: [
      "Each install's access lives in policy.yaml next to its Terraform: which Google groups are admins and",
      "builders, which data sources exist (naming their secrets, never holding them), and who may use what.",
      "plan shows what applying the file would change; apply shows the same, asks, and makes the install match.",
      "Runs inside the cloud; every change is in the audit log. Commit the file so the repo is the record.",
      "",
      "Applying the Terraform module yourself, with no install folder: name the project and the file instead.",
      "Then the module's data_source_secrets is what lets the gateway read each data source's secret, so",
      "policy only checks that access and prints the line to add; it never grants or takes it away.",
      "It needs to be able to run the install's kuriko-migrate job and read each named secret's access.",
      "On Azure the same goes with --cloud azure, --subscription and --resource-group, and secrets are in Key Vault.",
      "On AWS, with --cloud aws, --region and --prefix, and secrets are in Secrets Manager. An apply is recorded",
      "as whoever CloudTrail says started it, which can take a few minutes to show.",
      "",
      "  --dir <install>      Which install, by project ID (default: asks, if there's more than one)",
      "  --project <id>       Act on an install by its project, with no install folder (plan and apply)",
      "  --region <region>    With --project: the module's region (default europe-west2)",
      "  --file <path>        With --project: the policy file (default ./policy.yaml)",
      "  --cloud azure        With --subscription <id> and --resource-group <group>: an Azure install, no folder",
      "  --cloud aws          With --region <region> and --prefix <prefix>: an AWS install, no folder",
      "  --yes                Apply without asking (for CI)",
    ],
    run: (v, args) => {
      // Only for an install Kuriko runs, so it isn't in the help.
      if (args[0] === "pull") {
        if (v.project || v.file || v.region || v.cloud || v.prefix) throw new UsageError("policy pull is for an install Kuriko runs, which has a folder: use --dir.");
        return pullPolicy({ dir: v.dir, yes: v.yes });
      }
      if (args[0] !== "plan" && args[0] !== "apply") throw new UsageError('Say "kuriko policy plan" or "kuriko policy apply".');
      return policy(args[0], { dir: v.dir, yes: v.yes, ...whereOf(v), file: v.file });
    },
  },
  groups: {
    usage: "groups [search] [--dir <install>]",
    summary: "List your Google Groups, to name in policy.yaml, and which ones it already uses",
    details: [
      "Shows every group in the install's Google Workspace with its name, marks the ones policy.yaml gives a",
      "role or access to, and warns about groups policy.yaml names that don't exist. Membership is never",
      "copied into Kuriko: people's groups are read from Workspace each time they sign in.",
      "",
      "  search            Only groups whose email, name or description contains this",
      "  --dir <install>   Which install, by project ID (default: asks, if there's more than one)",
    ],
    run: (v, args) => groups({ dir: v.dir, search: args.join(" ") || undefined }),
  },
  person: {
    usage: "person remove <email> --to <email> [--dir <install>] [--yes]",
    summary: "Remove someone who has left, or whose email address is going to someone else",
    details: [
      "Signs them out of Kuriko everywhere at once (browser and every AI app), deletes their own connected",
      "accounts, and hands their tools to --to. Until this is run, a new person given their address can't",
      "sign in, so nobody inherits another person's things. Remove them at your sign-in provider too.",
      "Runs inside the cloud; recorded in the audit log.",
      "",
      "  --to <email>      Who takes over their tools (someone who has signed in to Kuriko)",
      "  --dir <install>   Which install, by project ID (default: asks, if there's more than one)",
      "  --yes             Remove without asking",
    ],
    run: (v, args) => {
      if (args[0] !== "remove" || !args[1]) throw new UsageError('Say "kuriko person remove <email> --to <email>".');
      return person(args[1], { dir: v.dir, to: v.to, yes: v.yes });
    },
  },
  tools: {
    usage: "tools remove [<id>...] [--dir <install>] [--yes]",
    summary: "Remove archived tools for good",
    details: [
      "Archiving a tool in Kuriko (its owner or an admin can) closes it to everyone and keeps everything, so",
      "it can be restored. This removes the archived tools you pick, with your own Google sign-in (the gateway",
      "can't delete anything): each one's Cloud Run service and revisions, its images and sources, then its",
      "records and deploys (in the cloud, like policy apply). Its id and address stay retired. In the audit log.",
      "",
      "  <id>...           The archived tools to remove (default: pick from a list of every archived tool)",
      "  --dir <install>   Which install, by project ID (default: asks, if there's more than one)",
      "  --yes             Remove the tools named without asking",
    ],
    run: (v, args) => {
      if (args[0] !== "remove") throw new UsageError('Say "kuriko tools remove".');
      return tools(args.slice(1), { dir: v.dir, yes: v.yes });
    },
  },
  secret: {
    usage: "secret set <name> [--dir <install>]",
    summary: "Store a data source's credential in the install's secret store, for policy.yaml to name",
    details: [
      "Asks for the value hidden (or reads it from a pipe, e.g. from your password manager's CLI). It goes",
      "straight to the install's Secret Manager (Google Cloud), Key Vault (Azure) or Secrets Manager (AWS)",
      "and is never shown or written to a file.",
      "Names starting kuriko- are Kuriko's own.",
      "",
      "  --dir <install>   Which install, by project ID (default: asks, if there's more than one)",
    ],
    run: (v, args) => {
      if (args[0] !== "set" || !args[1]) throw new UsageError('Say "kuriko secret set <name>".');
      return secret(args[1], { dir: v.dir });
    },
  },
  keys: {
    usage: "keys [create <label> | revoke <key> | sign-out]",
    summary: "Your free access keys: one per install, made after signing in with GitHub or Google",
    details: [
      "Every install pulls Kuriko's images with an access key. kuriko install makes one for you; this lists",
      "yours with when each was last used, makes one (shown once), or revokes one. Revoking stops installs",
      "and upgrades with that key within 15 minutes; an install already running keeps running.",
      "Signing in opens the browser: sign in with GitHub or Google and approve the code the terminal shows.",
      "The same keys are at https://registry.kuriko.dev/keys.",
      "",
      "  create <label>    Make a key, with a label that tells you which install it's for (e.g. acme-prod)",
      "  revoke <key>      Revoke one, by its prefix (kuriko_1a2b3c4d) or ID",
      "  sign-out          Forget the sign-in on this machine",
    ],
    run: (_v, args) => keys(args),
  },
  destroy: {
    usage: "destroy [--dir <install>] [--dry-run] [--confirm <name>]",
    summary: "Remove an install from its cloud project",
    details: [
      "Shows what will be deleted (the database and everything in it, services, accounts) and what stays",
      "(the KMS key, your own secrets, the state bucket, the project), then asks for the project ID.",
      "In AWS: its tools' functions go first, then everything Kuriko made in the account and Kuriko's own",
      "secrets; your sign-in app's secret, the access key, your data sources' secrets and the state bucket",
      "stay. It asks for the install's name instead.",
      "",
      "  --dir <install>          Which install, by its folder's name (default: asks, if there's more than one)",
      "  --dry-run                Show what would happen, change nothing",
      "  --confirm <name>         Give the project ID (or, in AWS, the install's name) up front instead of typing it",
    ],
    run: (v) => destroy({ dir: v.dir, dryRun: v["dry-run"], confirm: v.confirm }),
  },
  init: {
    usage: "init [folder]",
    summary: "Make a folder the installs repo you share with whoever runs Kuriko",
    details: [
      "Installs (answers and Terraform config, no secrets) live in a git repo. Whoever can clone it sees",
      "the installs; changing one also needs permissions on its cloud project. Commands find the repo",
      "from inside it, from $KURIKO_INSTALLS, or as a kuriko-installs checkout next to the Kuriko one.",
    ],
    run: (_v, args) => init(args[0]),
  },
  help: {
    usage: "help [command]",
    summary: "Show this, or the details of one command",
    details: [],
    run: async (_v, args) => help(args[0]),
  },
};

function help(name?: string) {
  if (name) {
    const c = COMMANDS[name];
    if (!c) throw new UsageError(`No command "${name}".`);
    console.log(`${bold(`kuriko ${c.usage}`)}\n\n${c.summary}.${c.details.length ? `\n\n${c.details.join("\n")}` : ""}`);
    return;
  }
  const width = Math.max(...Object.entries(COMMANDS).map(([n, c]) => (c.hidden ? 0 : n.length)));
  console.log(`${bold("kuriko")} ${dim("· Kuriko in your own cloud")}

Usage: kuriko <command> [options]    ${dim(RELEASE ? `version ${RELEASE.version}` : "development build, from a Kuriko checkout")}

Commands:
${Object.entries(COMMANDS)
  .filter(([, c]) => !c.hidden)
  .map(([n, c]) => `  ${n.padEnd(width)}  ${c.summary}`)
  .join("\n")}

Run ${bold("kuriko help <command>")} for a command's options.
${where()}`);
}

function where() {
  const root = installsRoot();
  return root ? `Installs repo: ${shortPath(root)}` : "No installs repo yet: clone yours next to the Kuriko checkout, or run kuriko init <folder>.";
}

class UsageError extends Error {}

/** The oldest Node the CLI runs on (the published package says so too, in engines). */
const NODE_MIN = [22, 18] as const;

try {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < NODE_MIN[0] || (major === NODE_MIN[0] && minor < NODE_MIN[1]))
    throw new Error(`Kuriko needs Node ${NODE_MIN.join(".")} or newer; this is ${process.versions.node}. Install a newer Node (https://nodejs.org), then run this again.`);
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      file: { type: "string" },
      project: { type: "string" },
      region: { type: "string" },
      "db-instance": { type: "string" },
      cloud: { type: "string" },
      subscription: { type: "string" },
      "resource-group": { type: "string" },
      vault: { type: "string" },
      "db-server": { type: "string" },
      prefix: { type: "string" },
      "allow-dirty": { type: "boolean" },
      confirm: { type: "string" },
      "dry-run": { type: "boolean" },
      yes: { type: "boolean" },
      to: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [name, ...rest] = positionals;
  if (values.version) console.log(RELEASE ? RELEASE.version : "development build");
  else if (!name) help();
  else if (!COMMANDS[name]) throw new UsageError(`No command "${name}".`);
  else if (values.help) help(name);
  else await COMMANDS[name].run(values, rest);
} catch (e) {
  const raw = e instanceof Error ? e.message : String(e);
  // Node's parser explains how to pass "--x" as a positional argument, which isn't useful here.
  const option = /Unknown option '([^']+)'/.exec(raw)?.[1];
  const message = option ? `No option ${option}.` : raw;
  const code = (e as { code?: unknown }).code; // a string for Node's argument errors, a number for failed commands
  if (e instanceof UsageError || (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS"))) {
    console.error(`${red("✗")} ${message}\n`);
    help();
    process.exitCode = 2;
  } else {
    console.error(`\n${red("✗")} ${message}`);
    process.exitCode = 1;
  }
}
