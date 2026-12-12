// Deploy events from Pub/Sub push subscriptions (infra/terraform/gcp): Cloud Build's finished builds
// (/hooks/cloud-build) and uploads landing in the sources bucket (/hooks/source). Pub/Sub signs each
// push with a Google ID token for the events service account, addressed to the gateway's hooks.
import { OAuth2Client, type LoginTicket } from "google-auth-library";
import { EventRefusedError, type DeployEvent, type DeployEvents } from "@kuriko/adapter-core";

const ISSUER = "https://accounts.google.com";

export interface GcpEventsConfig {
  /** The service account Pub/Sub pushes as (Terraform's kuriko-events). Pushes from anyone else are refused. */
  account: string;
  /** For tests: Google's signing certificates. */
  certs?: () => Promise<Record<string, string>>;
}

export class GcpDeployEvents implements DeployEvents {
  readonly #account;
  readonly #client = new OAuth2Client();
  readonly #certs;

  constructor(cfg: GcpEventsConfig) {
    if (!cfg.account) throw new Error("The events service account is required");
    this.#account = cfg.account;
    this.#certs = cfg.certs ?? (async () => (await this.#client.getFederatedSignonCertsAsync()).certs as Record<string, string>);
  }

  async read(call: Parameters<DeployEvents["read"]>[0]): Promise<DeployEvent | null> {
    const token = /^Bearer (.+)$/i.exec(call.authorization ?? "")?.[1];
    if (!token) throw new EventRefusedError("no token");
    let ticket: LoginTicket;
    try {
      ticket = await this.#client.verifySignedJwtWithCertsAsync(token, await this.#certs(), call.audience, [ISSUER]);
    } catch (e) {
      throw new EventRefusedError(`not a Google token for ${call.audience}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const claims = ticket.getPayload();
    if (claims?.email !== this.#account || claims.email_verified !== true) throw new EventRefusedError("not the events identity");

    const msg = (await call.body()) as { message?: { data?: string } } | null;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(Buffer.from(msg?.message?.data ?? "", "base64").toString() || "{}");
    } catch {
      return null;
    }
    if (call.path === "/hooks/cloud-build" && typeof data.id === "string") return { build: data.id };
    if (call.path === "/hooks/source" && typeof data.name === "string") return { source: data.name };
    return null;
  }
}
