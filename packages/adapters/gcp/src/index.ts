import { setting, type CloudAdapter, type Env } from "@kuriko/adapter-core";
import { createApi, createAuthedFetch, type AuthedFetch, type Call } from "./api.ts";
import { GcpAddresses } from "./addresses.ts";
import { bigQueryIdentity } from "./bigquery.ts";
import { GcpBuilder, type GcpBuilderConfig } from "./builder.ts";
import { GcpDeployEvents } from "./events.ts";
import { GcpKeys } from "./keys.ts";
import { GcpRuntime } from "./runtime.ts";
import { GcpSecrets } from "./secrets.ts";

export { invokeAudience, serviceId } from "./runtime.ts";

export interface GcpAdapterConfig extends Omit<GcpBuilderConfig, "project" | "region"> {
  project: string;
  region: string;
  /** Cloud KMS key for per-user tokens: projects/<p>/locations/<r>/keyRings/<ring>/cryptoKeys/<key>. */
  kmsKey: string;
  /** Service account tools run as. Give it no roles. */
  toolServiceAccount: string;
  /** The subnet tools' traffic leaves through, in a network with no way out (Terraform's kuriko-tools). */
  toolSubnetwork: string;
  /** Shown at a tool's URL before its first publish. */
  placeholderImage?: string;
  /** Newest revisions per tool that keep a preview, besides the live one (default PREVIEWS_KEPT). */
  previewsKept?: number;
  /** Tags on the gateway's own service, one per tool's address (Terraform's tool_address_tags). */
  toolAddressTags?: readonly string[];
  /** The service account Pub/Sub pushes deploy events as (Terraform's kuriko-events). Unset: no events, deploys are checked instead. */
  eventsAccount?: string;
  /** For tests: a different way to call Google's APIs. */
  call?: Call;
  fetch?: AuthedFetch;
}

/** Cloud Run (tools), Cloud Build (their images), Secret Manager (credentials, read-only), Cloud KMS (per-user tokens). */
export function createGcpAdapter(cfg: GcpAdapterConfig): CloudAdapter {
  const authed = cfg.fetch ?? createAuthedFetch();
  const call = cfg.call ?? createApi(authed);
  // No tool may run with a way out to the internet: refuse to start without the subnet that has none.
  if (!/^projects\/[^/]+\/regions\/[^/]+\/subnetworks\/[^/]+$/.test(cfg.toolSubnetwork ?? ""))
    throw new Error(`The tools' subnet must be projects/<p>/regions/<r>/subnetworks/<name>, not "${cfg.toolSubnetwork ?? ""}"`);
  return {
    name: "gcp",
    runtime: new GcpRuntime(call, {
      project: cfg.project,
      region: cfg.region,
      toolServiceAccount: cfg.toolServiceAccount,
      toolSubnetwork: cfg.toolSubnetwork,
      placeholderImage: cfg.placeholderImage ?? "us-docker.pkg.dev/cloudrun/container/placeholder",
      ...(cfg.previewsKept !== undefined ? { previewsKept: cfg.previewsKept } : {}),
    }),
    addresses: new GcpAddresses(cfg.toolAddressTags ?? []),
    builder: new GcpBuilder(call, authed, {
      project: cfg.project,
      region: cfg.region,
      sourcesBucket: cfg.sourcesBucket,
      logsBucket: cfg.logsBucket,
      builderServiceAccount: cfg.builderServiceAccount,
      toolsRepository: cfg.toolsRepository,
    }),
    secrets: new GcpSecrets(call, cfg.project),
    keys: new GcpKeys(call, cfg.kmsKey),
    bigquery: bigQueryIdentity(cfg.project, authed),
    ...(cfg.eventsAccount ? { events: new GcpDeployEvents({ account: cfg.eventsAccount }) } : {}),
  };
}

/**
 * The adapter from the gateway's settings, as the install's Terraform sets them (infra/terraform/gcp).
 * Credentials come from the gateway's own service account: the only one allowed to read secrets.
 */
export function fromEnv(env: Env): CloudAdapter {
  return createGcpAdapter({
    project: setting(env, "KURIKO_GCP_PROJECT"),
    region: setting(env, "KURIKO_GCP_REGION"),
    kmsKey: setting(env, "KURIKO_GCP_KMS_KEY"),
    toolServiceAccount: setting(env, "KURIKO_GCP_TOOL_SERVICE_ACCOUNT"),
    builderServiceAccount: setting(env, "KURIKO_GCP_BUILDER_SERVICE_ACCOUNT"),
    sourcesBucket: setting(env, "KURIKO_GCP_SOURCES_BUCKET"),
    logsBucket: setting(env, "KURIKO_GCP_BUILD_LOGS_BUCKET"),
    toolsRepository: setting(env, "KURIKO_GCP_TOOLS_REPOSITORY"),
    // Tools' traffic leaves through this subnet, whose network leads nowhere (security review S6).
    toolSubnetwork: setting(env, "KURIKO_GCP_TOOLS_SUBNETWORK"),
    // Tags on the gateway's own service, one per tool's address, made by Terraform (comma-separated).
    toolAddressTags: setting(env, "KURIKO_TOOL_ADDRESS_TAGS").split(",").filter(Boolean),
    eventsAccount: env.KURIKO_EVENTS_SERVICE_ACCOUNT || undefined,
  });
}
