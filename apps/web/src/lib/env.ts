const required = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
};

/** Read lazily so `next build` doesn't need runtime secrets. */
export const env = {
  get databaseUrl() {
    return required("DATABASE_URL");
  },
  get baseUrl() {
    return required("BETTER_AUTH_URL");
  },
  /** Which Kuriko this is: the web image's tag, set by the Terraform module. Unset on the local stack. */
  get version() {
    return process.env.KURIKO_VERSION || null;
  },
  /**
   * Where the daily usage report goes, and the ID it's sent with (docs/telemetry.md). Set by the
   * Terraform module on installs that run Kuriko's released images; null otherwise (built from
   * source, or the local stack), and then nothing is ever sent.
   */
  get usageReport() {
    const url = process.env.KURIKO_REPORT_URL;
    const id = process.env.KURIKO_REPORT_ID;
    return url && id ? { url, id } : null;
  },
  /** The gateway's MCP URL. Access tokens are minted for this audience only. */
  get gatewayResource() {
    return required("KURIKO_GATEWAY_RESOURCE");
  },
  /** The gateway's origin, where tools open (under /t/). */
  get gatewayUrl() {
    return new URL(required("KURIKO_GATEWAY_RESOURCE")).origin;
  },
  /**
   * Better Auth rate-limits sign-in endpoints in production. `off` is for the local stack only, where
   * the e2e suite signs in many times a second.
   */
  get authRateLimit() {
    return process.env.KURIKO_AUTH_RATE_LIMIT !== "off";
  },
  /** The cloud this runs in (gcp, azure), set by the Terraform module. Unset on the local stack. */
  get cloud() {
    return process.env.KURIKO_CLOUD || null;
  },
  /** The customer's identity provider (one per install for now). Independent of the cloud. */
  get idp() {
    return {
      providerId: process.env.KURIKO_IDP_PROVIDER_ID ?? "idp",
      /** Email domain(s) that sign in through this IdP, comma-separated. */
      domain: required("KURIKO_IDP_DOMAIN"),
      issuer: required("KURIKO_IDP_ISSUER"),
      /**
       * Where this server fetches the IdP's discovery document. Defaults to the issuer's. Set it when
       * the server reaches the IdP at an internal address; the document must still name `issuer`.
       */
      discoveryUrl: process.env.KURIKO_IDP_DISCOVERY_URL || `${required("KURIKO_IDP_ISSUER")}/.well-known/openid-configuration`,
      clientId: required("KURIKO_IDP_CLIENT_ID"),
      clientSecret: required("KURIKO_IDP_CLIENT_SECRET"),
      groupsClaim: process.env.KURIKO_IDP_GROUPS_CLAIM ?? "groups",
      /** Where groups come from: the token's groups claim, or Google Workspace (looked up at sign-in). */
      groupsSource: groupsSource(process.env.KURIKO_IDP_GROUPS_SOURCE),
      /** Extra origins the IdP's server-side endpoints live on (token, userinfo, keys), comma-separated. */
      extraOrigins: (process.env.KURIKO_IDP_TRUSTED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    };
  },
};

function groupsSource(v: string | undefined): "token" | "google-workspace" {
  if (!v || v === "token") return "token";
  if (v === "google-workspace") return v;
  throw new Error(`KURIKO_IDP_GROUPS_SOURCE must be "token" or "google-workspace", got ${v}`);
}
