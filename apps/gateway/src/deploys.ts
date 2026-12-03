// Deploying a tool: the builder's machine uploads the folder, the customer's cloud builds it, and
// the result becomes a preview revision that takes no traffic. Each step happens when someone checks
// on the deploy (deploy_status), so nothing runs in the background and a crash loses nothing.
import { randomBytes } from "node:crypto";
import type { CloudAdapter } from "@kuriko/adapter-core";
import { advanceDeployment, createDeployment, getDeployment, getTool, retirePreviews, type Deployment, type Sql } from "@kuriko/db";
import { builderFiles, prepare, tarGz, untarGz, type SourceFile } from "./pack.ts";

/** Sources are code, not data or dependencies; anything bigger has node_modules or data in it. */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
/** A deploy that claimed the runtime step this long ago and never finished is retried. */
const STALE_DEPLOY = "5 minutes";
/**
 * How long a deploy_files or deploy_status call waits for a deploy to finish before answering, so
 * Claude needn't keep asking. Under a minute, which MCP clients commonly allow a call.
 */
export const DEPLOY_WAIT_MS = 45_000;
const WAIT_POLL_MS = 2_000;
/** What is never uploaded: dependencies, git history, build output, and local secrets. */
const EXCLUDE = ["node_modules", ".git", ".next", ".env*", ".DS_Store"];

export async function startDeploy(sql: Sql, cloud: CloudAdapter, toolId: string, by: string, message?: string) {
  const up = await cloud.builder.createUpload(toolId);
  const id = `d-${randomBytes(5).toString("hex")}`;
  await createDeployment(sql, { id, toolId, createdBy: by, sourceId: up.sourceId, uploadUntil: up.expiresAt, message: message?.trim() || null });
  return { id, ...uploadCommands(id, up.url), expiresAt: up.expiresAt };
}

/**
 * The commands that pack the tool's folder and upload it to `url`: one for POSIX shells (macOS, Linux,
 * and Git Bash on Windows) and one for Windows PowerShell 5.1, which has no && and where `curl` means
 * Invoke-WebRequest. Windows 10+ ships bsdtar as tar.exe, so the excludes are the same. The URL is in
 * single quotes in both, as it has & in it.
 */
export function uploadCommands(id: string, url: string) {
  const excludes = EXCLUDE.map((e) => `--exclude='${e}'`).join(" ");
  const archive = `"\${TMPDIR:-/tmp}/kuriko-${id}.tgz"`;
  const command =
    `COPYFILE_DISABLE=1 tar -czf ${archive} ${excludes} . && ` +
    `curl -fsS -X PUT -H 'content-type: application/gzip' --upload-file ${archive} '${url}' && rm -f ${archive}`;
  // Nothing is uploaded if tar fails, the archive is removed either way, and a failure still shows as one.
  const powershell =
    `$a = Join-Path $env:TEMP 'kuriko-${id}.tgz'; $ok = $false; tar.exe -czf $a ${excludes} .; ` +
    `if ($?) { curl.exe -fsS -X PUT -H 'content-type: application/gzip' --upload-file $a '${url}'; $ok = $? }; ` +
    `Remove-Item -Force -ErrorAction SilentlyContinue $a; if (-not $ok) { Write-Error 'Packing or uploading the tool failed' }`;
  return { command, powershell };
}

/**
 * Deploys files handed over directly (deploy_files): the gateway packs and uploads them itself, so
 * Claude needs no shell, folder or network access of its own. Then it goes as any deploy does.
 */
export async function deployFiles(sql: Sql, cloud: CloudAdapter, toolId: string, by: string, message: string | undefined, files: SourceFile[], onDone: (d: Deployment) => Promise<void>) {
  const archive = tarGz(prepare(files));
  const up = await cloud.builder.createUpload(toolId);
  const res = await fetch(up.url, { method: "PUT", headers: { "content-type": "application/gzip" }, body: new Uint8Array(archive) });
  if (!res.ok) throw new Error(`Couldn't store the files (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const id = `d-${randomBytes(5).toString("hex")}`;
  await createDeployment(sql, { id, toolId, createdBy: by, sourceId: up.sourceId, uploadUntil: up.expiresAt, message: message?.trim() || null });
  return settle(sql, cloud, (await getDeployment(sql, toolId, id))!, onDone);
}

/**
 * Moves a deploy along, then waits (up to `waitMs`) while it builds and starts, and says where it
 * stands. The waiting only reads: the cloud's events (api.ts /hooks) take the deploy the rest of the
 * way, so this never starts a slow step it can't finish in time. Where a cloud has no events, the
 * next call moves it along as before.
 */
export async function settle(sql: Sql, cloud: CloudAdapter, d: Deployment, onDone: (d: Deployment) => Promise<void>, waitMs = DEPLOY_WAIT_MS): Promise<DeployView> {
  const deadline = Date.now() + waitMs;
  let v = await advance(sql, cloud, d, onDone);
  while ((v.state === "building" || v.state === "deploying") && Date.now() + WAIT_POLL_MS < deadline) {
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
    const now = await getDeployment(sql, d.toolId, d.id);
    if (!now) break;
    v = view(now);
  }
  return v;
}

/**
 * A deploy's files as the builder made them, read back from its kept source; null if the source is
 * gone (deploys from before sources were kept lose theirs after a few days).
 */
export async function deployedFiles(cloud: CloudAdapter, d: Deployment): Promise<SourceFile[] | null> {
  const archive = await cloud.builder.source(d.sourceId);
  return archive && builderFiles(untarGz(archive));
}

export interface DeployView {
  deploy: string;
  state: Deployment["state"];
  revision?: string;
  error?: string;
  log?: string;
  next: string;
}

/** Takes a deployment as far as it can go right now, and says where it stands. */
export async function advance(sql: Sql, cloud: CloudAdapter, d: Deployment, onDone: (d: Deployment) => Promise<void>): Promise<DeployView> {
  const fail = async (from: Deployment["state"], error: string, log?: string) => {
    if (await advanceDeployment(sql, d.id, from, { state: "failed", error, ...(log ? { log } : {}) })) await onDone({ ...d, state: "failed", error, log: log ?? null });
    d = { ...d, state: "failed", error, log: log ?? null };
  };

  if (d.state === "uploading") {
    const size = await cloud.builder.uploaded(d.sourceId);
    if (size === null) {
      if (Date.now() > d.uploadUntil.getTime()) await fail("uploading", "The upload link expired before anything was uploaded. Call deploy_tool again.");
    } else if (size > MAX_SOURCE_BYTES) {
      await fail("uploading", `The upload is ${Math.round(size / 1e6)} MB; the limit is ${MAX_SOURCE_BYTES / 1e6} MB. Leave out data files and build output.`);
    } else {
      // Claim before starting, so a second status check can't start a second build.
      if (await advanceDeployment(sql, d.id, "uploading", { state: "building" })) {
        try {
          const b = await cloud.builder.start(d.toolId, d.sourceId);
          await advanceDeployment(sql, d.id, "building", { buildId: b.id });
          d = { ...d, state: "building", buildId: b.id };
        } catch (e) {
          await fail("building", `Couldn't start the build: ${message(e)}`);
        }
      } else return view({ ...d, state: "building" });
    }
  }

  let claimed = false;
  if (d.state === "building" && d.buildId) {
    const b = await cloud.builder.status(d.buildId);
    if (b.state === "failed") await fail("building", "The build failed. Fix what the log shows, then deploy again.", b.log);
    else if (b.state === "succeeded" && (await advanceDeployment(sql, d.id, "building", { state: "deploying", image: b.image! }))) {
      d = { ...d, state: "deploying", image: b.image! };
      claimed = true;
    }
  }

  // A deploy someone else claimed is theirs, unless it has sat unfinished long enough that the
  // gateway must have restarted mid-way; then it is taken over.
  if (d.state === "deploying" && d.image && !claimed) claimed = await advanceDeployment(sql, d.id, "deploying", { state: "deploying" }, STALE_DEPLOY);
  if (claimed && d.image) {
    // A build that finishes after its tool was archived makes nothing in the cloud: `kuriko tools
    // remove` may already have removed the tool's service, and a revision made now would be left behind.
    const tool = await getTool(sql, d.toolId);
    if (!tool || tool.status !== "active") {
      await fail("deploying", "The tool was archived or removed while this deploy was building.");
      return view(d);
    }
    try {
      // Every ready deploy's source stays readable, so its owner can change it from any conversation.
      await cloud.builder.keep(d.sourceId).catch((e) => {
        throw new Error(`couldn't keep its source (${message(e)})`);
      });
      const rev = await cloud.runtime.deploy({ toolId: d.toolId, image: d.image, env: { KURIKO_TOOL_ID: d.toolId } });
      if (await advanceDeployment(sql, d.id, "deploying", { state: "ready", revisionId: rev.id, previewUrl: rev.previewUrl })) {
        d = { ...d, state: "ready", revisionId: rev.id, previewUrl: rev.previewUrl };
        await forgetRetiredPreviews(sql, cloud, d.toolId);
        await onDone(d);
      }
    } catch (e) {
      await fail("deploying", `The build worked but the new version couldn't start: ${message(e)}`);
    }
  }
  return view(d);
}

/**
 * The runtime retires the oldest previews on each deploy (PREVIEWS_KEPT); forget their addresses
 * too, so opening one says it's gone. Not worth failing a deploy over: the next one tries again.
 */
async function forgetRetiredPreviews(sql: Sql, cloud: CloudAdapter, toolId: string) {
  try {
    const s = await cloud.runtime.status(toolId);
    if (s) await retirePreviews(sql, toolId, s.revisions.filter((r) => r.previewUrl).map((r) => r.id));
  } catch {
    // The deploy itself worked; a stale preview address only shows the cloud's "not found".
  }
}

function view(d: Deployment): DeployView {
  const base = { deploy: d.id, state: d.state };
  switch (d.state) {
    case "uploading":
      return { ...base, next: "Waiting for the upload. Run the command deploy_tool gave you, then check again (or use deploy_files, which needs no upload)." };
    case "building":
      return { ...base, next: "Still building (usually under a minute). Call deploy_status again; it waits for the next step, so there's no need to pause first." };
    case "deploying":
      return { ...base, next: "Built; starting the new version. Call deploy_status again; it waits until it's ready." };
    case "ready":
      return { ...base, revision: d.revisionId!, next: "Deployed as a preview. Nobody else sees it until it's published." };
    case "failed":
      return { ...base, error: d.error ?? "Failed", ...(d.log ? { log: d.log } : {}), next: "Fix the problem, then call deploy_tool again." };
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
