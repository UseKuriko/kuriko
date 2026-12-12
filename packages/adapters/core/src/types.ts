/**
 * Everything Kuriko needs from a cloud. App code only ever sees these interfaces; each cloud
 * (local, gcp, aws, azure) implements them and must pass the contract suite in ./contract.ts.
 */

export interface Revision {
  id: string;
  /** Immutable image reference, ideally by digest. */
  image: string;
  createdAt: Date;
  /**
   * URL that reaches this revision directly, whether or not it is live. Used for previews. Empty
   * once the revision's preview has been retired (see PREVIEWS_KEPT); it can still be promoted.
   */
  previewUrl: string;
}

/**
 * How many of a tool's newest revisions keep a preview URL, besides the live one. Older previews are
 * retired on the next deploy: a cloud's preview addresses are limited (Cloud Run allows 2,000 tags
 * per project and region, shared with tools' own addresses), so they can't pile up. A retired
 * revision can still be published or rolled back to; it just can't be opened as a preview.
 */
export const PREVIEWS_KEPT = 3;

export interface ToolStatus {
  toolId: string;
  /** The revision taking traffic, or null if none has been promoted yet. */
  live: Revision | null;
  /** All revisions, newest first. */
  revisions: Revision[];
  /** Stable URL that serves whichever revision is live. */
  url: string;
}

export interface DeployInput {
  toolId: string;
  image: string;
  /** Non-secret configuration only. Tools never receive credentials. */
  env?: Record<string, string>;
}

/**
 * Runs tools. Deploys never touch live traffic: deploy creates a revision, promote moves traffic
 * to it, rollback moves traffic to the revision that was live before.
 */
export interface Runtime {
  /** Also retires the previews of revisions past the newest `PREVIEWS_KEPT` (never the live one's). */
  deploy(input: DeployInput): Promise<Revision>;
  promote(toolId: string, revisionId: string): Promise<ToolStatus>;
  rollback(toolId: string): Promise<ToolStatus>;
  status(toolId: string): Promise<ToolStatus | null>;
  destroy(toolId: string): Promise<void>;
  /**
   * Headers that let Kuriko (and only Kuriko) call a tool at `url`, its live or preview address.
   * Tools aren't reachable without them: people reach tools through Kuriko, signed in.
   */
  invokeHeaders(url: string): Promise<Record<string, string>>;
}

/** Where a builder uploads a tool's source. The URL is itself the credential, so it is short-lived. */
export interface Upload {
  /** Opaque; pass it back to `uploaded` and `start`. */
  sourceId: string;
  /** Takes one HTTP PUT of a .tar.gz of the tool's folder, sent with `headers`. */
  url: string;
  /**
   * Headers the PUT must carry, as the cloud's storage requires (Azure Blob Storage, for one, refuses
   * an upload without x-ms-blob-type). Names and values are letters, digits and `-/.+_ ` only, so
   * they're safe to put in a shell command.
   */
  headers: Record<string, string>;
  expiresAt: Date;
}

/** The headers every upload sends, whatever the cloud adds. */
export const UPLOAD_HEADERS = { "content-type": "application/gzip" } as const;

export interface Build {
  id: string;
  state: "running" | "succeeded" | "failed";
  /** The built image, by digest, once succeeded. */
  image?: string;
  /** The end of the build log when it failed, so whoever is building can fix it. */
  log?: string;
}

/**
 * Turns uploaded source into an image in the customer's own registry, inside their cloud. The
 * source must hold a Dockerfile. Builds run as an identity that can only read sources and push
 * tool images, never Kuriko's own.
 */
export interface Builder {
  createUpload(toolId: string): Promise<Upload>;
  /** Size in bytes once the upload has finished, else null. */
  uploaded(sourceId: string): Promise<number | null>;
  start(toolId: string, sourceId: string): Promise<Build>;
  status(buildId: string): Promise<Build>;
  /** The build's log so far (the end of it, if long). Empty until the build has started writing. */
  log(buildId: string): Promise<string>;
  /**
   * Keeps an uploaded source for good (Kuriko calls it once the source has built), so the tool's
   * owner can read it back to change it later. Uploads that are never kept may be cleaned up.
   * Fails if nothing was uploaded. Keeping a source twice is fine.
   */
  keep(sourceId: string): Promise<void>;
  /** The archive exactly as it was uploaded, while it's kept (or still fresh); else null. */
  source(sourceId: string): Promise<Buffer | null>;
  /** The images built for a tool that the registry still keeps, by digest. */
  images(toolId: string): Promise<string[]>;
  /**
   * Removes everything the builder made for a tool, once the tool is deleted: every source uploaded
   * for it (kept or not: `source` is null for each afterwards) and every image built for it (`images`
   * is empty afterwards). Never another tool's, even one whose id starts the same. Forgetting a tool
   * with nothing left (or forgetting twice) is fine. Called by `kuriko tools cleanup`, with the
   * rights of whoever runs Kuriko: the gateway's own identity can't delete.
   */
  forget(toolId: string): Promise<void>;
}

/** Points at a secret in the customer's own secret manager. Kuriko stores this, never the value. */
export interface SecretRef {
  /** e.g. a GCP Secret Manager resource name, an AWS ARN, a Key Vault secret URI. */
  id: string;
  version?: string;
}

/** Read-only by design: the security team writes secrets with their own tools, Kuriko only reads them. */
export interface Secrets {
  read(ref: SecretRef): Promise<string>;
  /** The reference for a secret the security team created by name in this cloud's secret manager. */
  ref(name: string): SecretRef;
}

/** Envelope encryption with a key the customer controls (e.g. for stored user OAuth tokens). */
export interface Keys {
  encrypt(plaintext: Uint8Array, context: string): Promise<Uint8Array>;
  /** Must fail if `context` differs from the one used to encrypt. */
  decrypt(ciphertext: Uint8Array, context: string): Promise<Uint8Array>;
}

/**
 * Addresses of the gateway's own, one per tool, so no two tools ever share an origin (browsers keep
 * origins apart: one tool's script can't read another's pages or use its sign-in). Each is the
 * gateway answering at another hostname; the gateway tells tools apart by the host a request comes in on.
 *
 * The addresses already exist when the gateway hands one out (made by whoever installs Kuriko, with
 * their own rights): the gateway never changes its own cloud setup to make one.
 */
export interface ToolAddresses {
  /** The origin (scheme://host[:port], no path) for `tag` under the gateway at `gatewayUrl`. No cloud call. */
  origin(gatewayUrl: string, tag: string): string;
  /** A tag the gateway already answers at that isn't one of `taken`, or null if there's none left. */
  free(taken: ReadonlySet<string>): string | null;
  /**
   * Whether `host` (a request's Host, maybe with a port) has this cloud's tool address shape, so the
   * gateway sends the request to its tools proxy. No cloud call. Only routing: the proxy still serves a
   * tool only at the exact origin stored for it.
   */
  isToolHost(host: string): boolean;
}

/** The only origin a BigQueryIdentity's fetch may call. */
export const BIGQUERY_ORIGIN = "https://bigquery.googleapis.com";

/**
 * Kuriko's own identity for reading BigQuery: no secret exists, the cloud vouches for the gateway.
 * Whoever manages a dataset grants this identity read access in their own Terraform.
 *
 * Only for BigQuery, on purpose. When another warehouse reads with the install's own identity
 * (Redshift with IAM, Fabric with a managed identity), generalise this then.
 */
export interface BigQueryIdentity {
  /** The install's own project: where queries run and are billed, and datasets named without a project. */
  project: string;
  /**
   * fetch, as Kuriko. Refuses any origin but BIGQUERY_ORIGIN before it gets a token, and never follows
   * a redirect: the token can read every secret Kuriko can, so it must not reach anyone else.
   */
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * The one-off job this code is running in (the install's admin tasks), as the cloud sees it. Not part of
 * CloudAdapter: the gateway never runs as one.
 */
export interface JobRun {
  /**
   * The install's own secret store, where a secret named only by its name lives: the Google Cloud
   * project's id, or the Azure Key Vault's address (https://<vault>.vault.azure.net).
   */
  secretStore(): Promise<string>;
  /**
   * Who started this run, as the cloud itself recorded it: never something the caller passed in.
   * Throws if it can't tell.
   */
  startedBy(): Promise<string>;
}

/**
 * Google Workspace's groups, read as the install's web app: what Kuriko needs to know who's in which
 * group when people sign in with Google, whose sign-in tokens carry no groups. Which groups to ask
 * about is the web app's business; this is only who asks.
 *
 * Not part of CloudAdapter, which is the gateway's: the gateway never reads the company's directory.
 * Where people sign in is separate from where Kuriko runs, so any cloud may offer this: Google Cloud
 * as its own service account, another cloud by having Google trust its identity (none does yet).
 */
export interface GoogleGroupsIdentity {
  /**
   * A short-lived Google access token that can read Workspace groups and their members, and nothing
   * else (scope cloud-identity.groups.readonly). There's deliberately no way to ask for more.
   */
  token(): Promise<string>;
}

/** What a deploy event is about: a build that finished, or an upload that arrived. */
export type DeployEvent = { build: string } | { source: string };

/** The call to /hooks/* didn't come from the cloud itself. */
export class EventRefusedError extends Error {
  override name = "EventRefusedError";
}

/**
 * A cloud that calls the gateway when a build finishes or an upload arrives (POST /hooks/<kind>),
 * so deploys move on without waiting to be checked. Without it, they're checked when someone looks.
 */
export interface DeployEvents {
  /**
   * Checks the call came from the cloud itself, before reading anything else, and says what it's
   * about. Throws EventRefusedError if it isn't the cloud's own. Null for a call about something
   * that isn't a deploy, or that can't be read: answered and not retried.
   */
  read(call: {
    /** /hooks/<kind> */
    path: string;
    /** The Authorization header. */
    authorization: string | undefined;
    /** The gateway's own address for its hooks, which a genuine call is addressed to. */
    audience: string;
    /** The request body, read only once the call is checked. */
    body: () => Promise<unknown>;
  }): Promise<DeployEvent | null>;
}

export interface CloudAdapter {
  name: string;
  runtime: Runtime;
  addresses: ToolAddresses;
  builder: Builder;
  secrets: Secrets;
  keys: Keys;
  /** Only on a cloud whose own identity BigQuery accepts (Google Cloud). */
  bigquery?: BigQueryIdentity;
  /** Only on a cloud that calls the gateway about deploys (Google Cloud, through Pub/Sub). */
  events?: DeployEvents;
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}
