// The AWS CLI (aws) calls the kuriko command makes for an AWS install. An install is found by its
// region and the module's prefix alone: its cluster is <prefix>, its migrate task's definition
// <prefix>-migrate. Secret values reach aws on stdin only: never as an argument, never written to disk.
import { CommandError, run } from "./exec.ts";

/** Where an AWS install is: the module's region and prefix. */
export interface AwsInstall {
  cloud: "aws";
  region: string;
  prefix: string;
}

/** The module's rule for its prefix. */
export const isPrefix = (s: string) => /^[a-z][a-z0-9-]{1,18}[a-z0-9]$/.test(s);
/** An AWS region's name, like eu-west-2 or us-gov-west-1. */
export const isAwsRegion = (s: string) => /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/.test(s);

/** How this file calls aws: arguments, and maybe stdin. Tests pass their own. */
export type Aws = (args: string[], input?: string) => Promise<string>;
export interface AwsDeps {
  aws?: Aws;
  sleep?: (ms: number) => Promise<void>;
}
/**
 * With input, aws reads it from a real pipe (cat's): Node gives a child's stdin as a socket, which aws
 * can't open as /dev/stdin on macOS. The value still never goes in an argument or a file. Windows has
 * no sh, and run gives aws a named pipe there instead.
 */
const realAws: Aws = (args, input) =>
  input === undefined || process.platform === "win32" ? run("aws", args, input === undefined ? {} : { input }) : run("sh", ["-c", 'cat | "$@"', "sh", "aws", ...args], { input });
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function json<T>(aws: Aws, at: Pick<AwsInstall, "region">, args: string[], input?: string): Promise<T> {
  const out = await aws([...args, "--region", at.region, "--output", "json"], input);
  return (out.trim() ? JSON.parse(out) : {}) as T;
}

/** AWS's answer for something that isn't there. */
const notFound = (e: unknown) => e instanceof CommandError && /ResourceNotFoundException|DBInstanceNotFound|Unable to describe task definition|ClusterNotFoundException|ServiceNotFoundException/i.test(e.stderr);

/** Fails with what to do if aws isn't installed or signed in. */
export async function requireSignIn(deps: AwsDeps = {}) {
  try {
    await (deps.aws ?? realAws)(["sts", "get-caller-identity", "--output", "json"]);
  } catch (e) {
    if (e instanceof CommandError && e.code === null) throw new Error("The AWS CLI (aws) isn't installed: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html");
    const sso = e instanceof CommandError && /sso|Token has expired|refresh/i.test(e.stderr);
    throw new Error(`The AWS CLI isn't signed in${sso ? " (its sign-in has expired)" : ""}. Run ${sso ? "aws sso login" : "aws configure, or aws sso login"} (with AWS_PROFILE set if you use profiles), then this again.`);
  }
}

/** Who aws is signed in as: the ARN AWS gives the caller (a role session's ends with the person's sign-in name). */
export async function callerArn(deps: AwsDeps = {}): Promise<string> {
  return JSON.parse(await (deps.aws ?? realAws)(["sts", "get-caller-identity", "--output", "json"])).Arn as string;
}

// ---------------------------------------------------------------- an install's migrate task

interface ContainerDefinition {
  name: string;
  environment?: { name: string; value: string }[];
  logConfiguration?: { logDriver?: string; options?: Record<string, string> };
}
export interface TaskDefinition {
  taskDefinitionArn: string;
  containerDefinitions: ContainerDefinition[];
}

/** The install's task definition for one of its apps (web, gateway, migrate), or null if there's none. */
export async function taskDefinition(at: AwsInstall, app: string, deps: AwsDeps = {}): Promise<TaskDefinition | null> {
  try {
    return (await json<{ taskDefinition: TaskDefinition }>(deps.aws ?? realAws, at, ["ecs", "describe-task-definition", "--task-definition", `${at.prefix}-${app}`])).taskDefinition;
  } catch (e) {
    if (notFound(e) || (e instanceof CommandError && /ClientException/.test(e.stderr))) return null;
    throw e;
  }
}

/** A setting on a task definition's container, as the module set it. */
export const taskSetting = (d: TaskDefinition, name: string) => d.containerDefinitions[0]?.environment?.find((e) => e.name === name)?.value;

/** The most characters of overrides ECS takes in one RunTask. */
export const MAX_OVERRIDES = 8192;

/** A run's overrides: the task's own container (image, settings, secrets) running `node <args>`. */
export const overrides = (container: string, args: readonly string[]) => ({ containerOverrides: [{ name: container, command: ["node", ...args] }] });

/** How many characters a run with these arguments takes of ECS's MAX_OVERRIDES. */
export const overridesSize = (args: readonly string[], container = "migrate") => JSON.stringify(overrides(container, args)).length;

/** How often to look at a run. */
const POLL_MS = 5_000;

/** The run's log stream: the awslogs driver names it <stream prefix>/<container>/<task id>. */
export function logStream(d: TaskDefinition, taskArn: string): { group: string; stream: string } | null {
  const c = d.containerDefinitions[0];
  const o = c?.logConfiguration?.options;
  if (!c || c.logConfiguration?.logDriver !== "awslogs" || !o?.["awslogs-group"]) return null;
  const id = taskArn.split("/").pop()!;
  return { group: o["awslogs-group"], stream: `${o["awslogs-stream-prefix"] ? `${o["awslogs-stream-prefix"]}/` : ""}${c.name}/${id}` };
}

/**
 * Starts one run of the install's migrate task and waits for it, then reads its log. With `args`, the
 * run is the task's own container running `node <args>`: ECS overrides only the command, so its image,
 * settings and secrets stay the module's. It runs in the web app's network (its subnets and security
 * group), as the module's migrate_command does.
 *
 * A run that never started its container (an image it couldn't pull, a secret it couldn't read) has no
 * exit code: that's null, as on the other clouds, with ECS's reason.
 */
export async function runJob(at: AwsInstall, name: string, args?: string[], deps: AwsDeps = {}): Promise<{ code: number | null; logs: string[] }> {
  if (name !== "kuriko-migrate") throw new Error(`An AWS install has no ${name} job.`);
  const aws = deps.aws ?? realAws;
  const sleep = deps.sleep ?? realSleep;
  const def = await taskDefinition(at, "migrate", { aws });
  if (!def) throw new Error(`${at.prefix} has no migrate task in ${at.region}. Is Kuriko applied there yet, and are --prefix and --region the module's?`);
  const container = def.containerDefinitions[0]?.name ?? "migrate";
  const service = await json<{ services?: { networkConfiguration?: unknown }[] }>(aws, at, ["ecs", "describe-services", "--cluster", at.prefix, "--services", "web"]);
  const network = service.services?.[0]?.networkConfiguration;
  if (!network) throw new Error(`${at.prefix} has no web service to run the migrate task beside. Is Kuriko applied there yet?`);

  const run = ["ecs", "run-task", "--cluster", at.prefix, "--task-definition", def.taskDefinitionArn, "--launch-type", "FARGATE", "--network-configuration", JSON.stringify(network)];
  if (args) {
    // As arguments: they hold no credentials (a policy file names secrets, never holds them), and
    // ECS and CloudTrail keep them with the run anyway.
    const o = JSON.stringify(overrides(container, args));
    if (o.length > MAX_OVERRIDES) throw new Error(`What this sends the migrate task is too big for ECS (${o.length} of ${MAX_OVERRIDES} characters).`);
    run.push("--overrides", o);
  }
  const started = await json<{ tasks?: { taskArn: string }[]; failures?: { reason?: string; detail?: string }[] }>(aws, at, run);
  const taskArn = started.tasks?.[0]?.taskArn;
  if (!taskArn) {
    const f = started.failures?.[0];
    return { code: null, logs: [`ECS didn't start the task: ${[f?.reason, f?.detail].filter(Boolean).join(": ") || "no reason given"}`] };
  }

  type Task = { lastStatus?: string; stoppedReason?: string; containers?: { exitCode?: number; reason?: string }[] };
  let task: Task = {};
  for (;;) {
    task = (await json<{ tasks?: Task[] }>(aws, at, ["ecs", "describe-tasks", "--cluster", at.prefix, "--tasks", taskArn])).tasks?.[0] ?? {};
    if (task.lastStatus === "STOPPED") break;
    await sleep(POLL_MS);
  }

  const logs: string[] = [];
  const where = logStream(def, taskArn);
  if (where) {
    try {
      for (let token: string | undefined, pages = 0; pages < 50; pages++) {
        const page = await json<{ events?: { message: string }[]; nextForwardToken?: string }>(aws, at, [
          "logs", "get-log-events", "--log-group-name", where.group, "--log-stream-name", where.stream, "--start-from-head", ...(token ? ["--next-token", token] : []),
        ]);
        logs.push(...(page.events ?? []).map((e) => e.message.replace(/\n$/, "")).filter(Boolean));
        // The last page hands back the token it was given.
        if (!page.nextForwardToken || page.nextForwardToken === token) break;
        token = page.nextForwardToken;
      }
    } catch (e) {
      if (!notFound(e)) throw e; // a run that never started its container has no stream
    }
  }
  const c = task.containers?.[0];
  if (c?.exitCode === undefined || c.exitCode === null) {
    const why = [task.stoppedReason, c?.reason].filter(Boolean).join(": ") || "it stopped without starting";
    return { code: null, logs: logs.length ? logs : [`task ${taskArn.split("/").pop()}: ${why}`] };
  }
  return { code: c.exitCode, logs };
}

// ---------------------------------------------------------------- secrets and the database

/** The partial ARN that a secret's name follows in this account and region: how the install names its own secrets. */
export const secretArnPrefix = (region: string, account: string) => `arn:aws:secretsmanager:${region}:${account}:secret:`;

/** Whether Secrets Manager has the secret (names only: never its value). One scheduled for deletion is reported as such. */
export async function secretState(at: Pick<AwsInstall, "region">, secret: string, deps: AwsDeps = {}): Promise<"exists" | "missing" | "deleted"> {
  // A secret in another region is looked up there.
  const region = /^arn:aws[a-z-]*:secretsmanager:([a-z0-9-]+):/.exec(secret)?.[1] ?? at.region;
  try {
    const d = await json<{ DeletedDate?: string }>(deps.aws ?? realAws, { region }, ["secretsmanager", "describe-secret", "--secret-id", secret]);
    return d.DeletedDate ? "deleted" : "exists";
  } catch (e) {
    if (notFound(e) || (e instanceof CommandError && /AccessDenied/i.test(e.stderr))) return "missing";
    throw e;
  }
}

/** Makes a secret with its value on stdin. Secrets Manager refuses a name that exists, so this never replaces one. */
export async function createSecret(at: Pick<AwsInstall, "region">, name: string, value: string, deps: AwsDeps = {}) {
  await (deps.aws ?? realAws)(
    ["secretsmanager", "create-secret", "--region", at.region, "--name", name, "--secret-string", "file:///dev/stdin", "--tags", "Key=managed-by,Value=kuriko", "--output", "json"],
    value,
  );
}

/** Whether the install's database (an RDS instance named <prefix>) exists yet. */
export async function databaseExists(at: AwsInstall, deps: AwsDeps = {}): Promise<boolean> {
  try {
    await json(deps.aws ?? realAws, at, ["rds", "describe-db-instances", "--db-instance-identifier", at.prefix]);
    return true;
  } catch (e) {
    if (notFound(e)) return false;
    throw e;
  }
}

/** Gives a secret a new value, on stdin. */
export async function putSecret(at: Pick<AwsInstall, "region">, name: string, value: string, deps: AwsDeps = {}) {
  await (deps.aws ?? realAws)(["secretsmanager", "put-secret-value", "--region", at.region, "--secret-id", name, "--secret-string", "file:///dev/stdin", "--output", "json"], value);
}

/** A secret's value, for this process only: never printed. */
export async function readSecret(at: Pick<AwsInstall, "region">, name: string, deps: AwsDeps = {}): Promise<string> {
  return (await json<{ SecretString?: string }>(deps.aws ?? realAws, at, ["secretsmanager", "get-secret-value", "--secret-id", name])).SecretString ?? "";
}

// ---------------------------------------------------------------- what kuriko install needs

/** The account aws is signed in to. */
export async function account(deps: AwsDeps = {}): Promise<string> {
  return JSON.parse(await (deps.aws ?? realAws)(["sts", "get-caller-identity", "--output", "json"])).Account as string;
}

/** The region aws uses when none is given (its profile's, or AWS_REGION), or null. */
export async function defaultRegion(deps: AwsDeps = {}): Promise<string | null> {
  const env = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (env) return env;
  try {
    return (await (deps.aws ?? realAws)(["configure", "get", "region"])).trim() || null;
  } catch {
    return null; // none set: aws exits 1
  }
}

export interface HostedZone {
  id: string;
  /** Without the trailing dot. */
  name: string;
}

/** The account's public Route 53 zones. */
export async function hostedZones(deps: AwsDeps = {}): Promise<HostedZone[]> {
  const out = JSON.parse(await (deps.aws ?? realAws)(["route53", "list-hosted-zones", "--output", "json"])) as { HostedZones?: { Id: string; Name: string; Config?: { PrivateZone?: boolean } }[] };
  return (out.HostedZones ?? []).filter((z) => !z.Config?.PrivateZone).map((z) => ({ id: z.Id.replace(/^\/hostedzone\//, ""), name: z.Name.replace(/\.$/, "").toLowerCase() }));
}

/** The zone a name goes in: the one whose name is the longest ending of it. Null if none holds it. */
export function zoneFor(zones: readonly HostedZone[], name: string): HostedZone | null {
  const n = name.toLowerCase();
  return zones.filter((z) => n === z.name || n.endsWith(`.${z.name}`)).sort((x, y) => y.name.length - x.name.length)[0] ?? null;
}

/**
 * The bucket for Terraform's state: made if it isn't there, private (public access blocked, owner-only
 * objects), versioned and encrypted. One that exists is checked to be this account's.
 */
export async function ensureStateBucket(at: Pick<AwsInstall, "region">, bucket: string, account: string, deps: AwsDeps = {}) {
  const aws = deps.aws ?? realAws;
  const s3 = (args: string[], input?: string) => aws(["s3api", ...args, "--region", at.region, "--output", "json"], input);
  try {
    await s3(["head-bucket", "--bucket", bucket, "--expected-bucket-owner", account]);
  } catch (e) {
    if (!(e instanceof CommandError && /\b404\b|Not Found|NoSuchBucket/i.test(e.stderr))) {
      if (e instanceof CommandError && /\b403\b|Forbidden/i.test(e.stderr)) throw new Error(`The bucket ${bucket} exists, but in another account (or yours can't read it). Pick another short name.`);
      throw e;
    }
    await s3(["create-bucket", "--bucket", bucket, ...(at.region === "us-east-1" ? [] : ["--create-bucket-configuration", JSON.stringify({ LocationConstraint: at.region })])]);
  }
  await s3(["put-public-access-block", "--bucket", bucket, "--public-access-block-configuration", "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"]);
  await s3(["put-bucket-ownership-controls", "--bucket", bucket, "--ownership-controls", "Rules=[{ObjectOwnership=BucketOwnerEnforced}]"]);
  await s3(["put-bucket-versioning", "--bucket", bucket, "--versioning-configuration", "Status=Enabled"]);
  await s3(["put-bucket-encryption", "--bucket", bucket, "--server-side-encryption-configuration", JSON.stringify({ Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" }, BucketKeyEnabled: true }] })]);
  await s3(["put-bucket-tagging", "--bucket", bucket, "--tagging", "TagSet=[{Key=managed-by,Value=kuriko}]"]);
}

/** Whether an image repository has the tag (a development install, whose images are pushed by hand). */
export async function imageExists(at: Pick<AwsInstall, "region">, repository: string, tag: string, deps: AwsDeps = {}): Promise<boolean> {
  try {
    await json(deps.aws ?? realAws, at, ["ecr", "describe-images", "--repository-name", repository, "--image-ids", `imageTag=${tag}`]);
    return true;
  } catch (e) {
    if (e instanceof CommandError && /ImageNotFoundException|RepositoryNotFoundException/.test(e.stderr)) return false;
    throw e;
  }
}

// ---------------------------------------------------------------- tools, for kuriko destroy

/** The tag a tool's function carries with its tool's id: the adapter's proof that the function is Kuriko's. */
export const TOOL_TAG = "kuriko-tool";

/**
 * The install's tools: Web Functions named <prefix>-tool-<id> whose kuriko-tool tag is that id, as the
 * adapter makes them. One that only shares the name isn't Kuriko's, and is left alone.
 */
export async function toolFunctions(at: AwsInstall, deps: AwsDeps = {}): Promise<string[]> {
  const aws = deps.aws ?? realAws;
  const start = `${at.prefix}-tool-`;
  const list = await json<{ functions?: { functionName: string; functionArn: string }[] }>(aws, at, ["lambda-web", "list-web-functions"]);
  const out: string[] = [];
  for (const f of list.functions ?? []) {
    if (!f.functionName.startsWith(start)) continue;
    const { tags } = await json<{ tags?: Record<string, string> }>(aws, at, ["lambda-web", "list-tags", "--resource", f.functionArn]);
    if (tags?.[TOOL_TAG] === f.functionName.slice(start.length)) out.push(f.functionName);
  }
  return out.sort();
}

/** Deletes one tool's function and waits until it's gone. */
export async function deleteToolFunction(at: AwsInstall, name: string, deps: AwsDeps = {}) {
  const aws = deps.aws ?? realAws;
  const sleep = deps.sleep ?? realSleep;
  try {
    await json(aws, at, ["lambda-web", "delete-web-function", "--function-name", name]);
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  for (let i = 0; i < 120; i++) {
    try {
      await json(aws, at, ["lambda-web", "get-web-function", "--function-name", name]);
    } catch (e) {
      if (notFound(e)) return;
      throw e;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`${name} is still there ten minutes after it was deleted.`);
}

/** Deletes one of Kuriko's own secrets for good (no recovery window), so a reinstall can make it again. */
export async function deleteSecret(at: Pick<AwsInstall, "region">, name: string, deps: AwsDeps = {}) {
  try {
    await json(deps.aws ?? realAws, at, ["secretsmanager", "delete-secret", "--secret-id", name, "--force-delete-without-recovery"]);
  } catch (e) {
    if (!notFound(e)) throw e;
  }
}
