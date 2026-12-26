import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { jwt } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { Pool } from "pg";
import { inEmailDomains, parseEmailDomains } from "@kuriko/access";
import { env } from "./env.ts";
import { cookieSettings } from "./host-cookies.ts";
import { saysUnverified } from "./email-verified.ts";
import { IDP_RECHECK_S, signedInRecently } from "./idp-recheck.ts";
import { GOOGLE_OIDC_ORIGINS, googleWorkspaceGroups } from "./google-groups.ts";
import { checkGroupsSource, googleGroupsToken } from "./cloud.ts";
import { personFromIdToken } from "./idp-userinfo.ts";
import { GROUPS_LOOKUP_FAILED, readProvisionGroups } from "./provision-groups.ts";

const ENTRA_ORIGIN = "https://login.microsoftonline.com";
const ENTRA_OIDC_ORIGINS = ["https://graph.microsoft.com"];
import { CLIENT_PATHS, NOT_ALLOWED, isClientAllowed, requestClientId } from "./mcp-clients.ts";

/** The sign-in error for someone the IdP let in who isn't at one of the install's email domains. */
export const NOT_COMPANY_ACCOUNT = "not_company_account";
/** The sign-in error for someone whose email the IdP says isn't verified. */
export const EMAIL_NOT_VERIFIED = "email_not_verified";

export { GROUPS_LOOKUP_FAILED, IDP_RECHECK_S };

/**
 * When the person last signed in at the provider: their newest session, since sessions are only
 * ever made by an SSO sign-in (there are no Kuriko passwords).
 */
async function lastIdpSignIn(pool: Pool, userId: string): Promise<Date | null> {
  const { rows } = await pool.query<{ at: Date | null }>(`select max("createdAt") as at from session where "userId" = $1`, [userId]);
  return rows[0]?.at ?? null;
}

let pool: Pool | undefined;
/** Better Auth's database connection. */
// Small, and idle connections close: see IDLE_S in @kuriko/db/client.
export const getPool = () => (pool ??= new Pool({ connectionString: env.databaseUrl, max: 3, idleTimeoutMillis: 20_000 }));

const groupsOf = (user: Record<string, unknown> | null | undefined): string[] => {
  const raw = user?.idpGroups;
  const list = typeof raw === "string" ? JSON.parse(raw) : raw;
  return Array.isArray(list) ? list.filter((g): g is string => typeof g === "string") : [];
};

/**
 * Two jobs:
 * 1. Sign people in, SSO only: there are no Kuriko passwords. People authenticate at the customer's
 *    IdP, and their IdP groups are re-synced on every sign-in.
 * 2. Act as the OAuth authorization server for MCP clients (Claude Code, Codex, …): they sign the
 *    person in here, and get short-lived access tokens for the gateway carrying the person's IdP
 *    groups. Only the clients policy.yaml allows can do this.
 */
function createAuth() {
  const idp = env.idp;
  const pool = getPool();
  checkGroupsSource(idp.groupsSource, env.cloud);
  const lookupGroups = idp.groupsSource === "google-workspace" ? googleWorkspaceGroups({ getToken: () => googleGroupsToken(env.cloud) }) : null;
  const google = new URL(idp.issuer).origin === "https://accounts.google.com";
  const entra = new URL(idp.issuer).origin === ENTRA_ORIGIN;
  // Discovery and token calls go only to the configured IdP: its issuer, its internal address if
  // any, the googleapis.com hosts Google's token, userinfo and key endpoints live on, and Microsoft
  // Graph, where Entra's discovery puts its userinfo endpoint (sign-in fails without it).
  // Only the company's own accounts, even if the IdP also lets guests or partners in (Entra, Okta).
  const domains = parseEmailDomains(idp.domain);
  const idpOrigins = [new URL(idp.issuer).origin, new URL(idp.discoveryUrl).origin, ...idp.extraOrigins, ...(google ? GOOGLE_OIDC_ORIGINS : []), ...(entra ? ENTRA_OIDC_ORIGINS : [])];
  return betterAuth({
    baseURL: env.baseUrl,
    database: pool,
    trustedOrigins: [...new Set(idpOrigins)],
    emailAndPassword: { enabled: false },
    session: { expiresIn: IDP_RECHECK_S, disableSessionRefresh: true },
    // One sign-in identity per person, forever: never join a new one to an existing person because
    // the email matches. An address given to someone new would otherwise inherit everything the
    // last holder had. Until an admin runs `kuriko person remove` for the last holder, the new one
    // is refused ("account not linked"); then they sign in as a new person (see migrations/0016).
    account: { accountLinking: { enabled: false } },
    // __Host- cookies over https, so no other host can plant a session or sign-in state (see host-cookies.ts).
    ...cookieSettings(env.baseUrl),
    // Default (on in production) unless explicitly turned off for the local stack.
    ...(env.authRateLimit ? {} : { rateLimit: { enabled: false } }),
    // Required with the OAuth provider: otherwise session JWTs would share the access-token signing key.
    disabledPaths: ["/token"],
    // And never a session for anyone else, however it's made.
    databaseHooks: {
      session: {
        create: {
          before: async (session, ctx) => {
            // Through Better Auth's own adapter, not the pool: at someone's first sign-in the SSO
            // plugin makes their user and this session in one transaction, so another connection
            // can't see the user yet (every first sign-in was refused that way, 0.12.0 to 0.14.0-canary.1).
            const email = ctx
              ? (await ctx.context.internalAdapter.findUserById(session.userId))?.email
              : (await pool.query<{ email: string }>(`select email from "user" where id = $1`, [session.userId])).rows[0]?.email;
            if (!email || !inEmailDomains(email, domains)) throw new APIError("FORBIDDEN", { code: NOT_COMPANY_ACCOUNT, message: "Not one of this company's accounts" });
          },
        },
      },
    },
    hooks: {
      // Every code and token goes only to an allowed client, including ones already known from an
      // earlier sign-in (the metadata check below runs only when a client's document is fetched).
      before: createAuthMiddleware(async (ctx) => {
        if (!CLIENT_PATHS.has(ctx.path)) return;
        const clientId = requestClientId(ctx);
        if (clientId && /^https:\/\//.test(clientId) && !(await isClientAllowed(pool, clientId)))
          throw new APIError("BAD_REQUEST", { error: "invalid_client", error_description: NOT_ALLOWED });
      }),
    },
    user: {
      // Runs with the IdP's fresh email on every SSO sign-in, not only the first.
      // The claim is read as the IdP sent it: Better Auth's own emailVerified is false both when the IdP
      // says so and when it sends nothing.
      validateUserInfo: ({ user, source }) =>
        saysUnverified(source.sso?.profile?.email_verified) ? { error: EMAIL_NOT_VERIFIED }
        : typeof user.email === "string" && inEmailDomains(user.email, domains) ? undefined
        : { error: NOT_COMPANY_ACCOUNT },
      additionalFields: {
        // Exactly what the IdP sent (names for Okta/Keycloak, object IDs for Entra). Never user input.
        idpGroups: { type: "string[]", required: false, input: false, defaultValue: [] },
      },
    },
    plugins: [
      sso({
        // Nobody can register IdPs at runtime yet; the install's IdP comes from config.
        providersLimit: 0,
        defaultSSO: [
          {
            providerId: idp.providerId,
            domain: idp.domain,
            oidcConfig: {
              issuer: idp.issuer,
              discoveryEndpoint: idp.discoveryUrl,
              clientId: idp.clientId,
              clientSecret: idp.clientSecret,
              pkce: true,
              scopes: ["openid", "email", "profile"],
              // Entra's and Cognito's userinfo never send groups (idp-userinfo.ts). Empty, the person
              // comes from the ID token, which has them; it's verified against the IdP's keys.
              // (@better-auth/sso keeps "" over discovery's value and skips an empty endpoint.)
              ...(personFromIdToken(idp.issuer) ? { userInfoEndpoint: "" } : {}),
              mapping: { email: "email", emailVerified: "email_verified", name: "name", image: "picture", extraFields: { idpGroups: idp.groupsClaim } },
            },
          },
        ],
        provisionUserOnEveryLogin: true,
        async provisionUser({ user, userInfo }) {
          // A failed lookup fails the sign-in: better than silently signing someone in with no access.
          // @better-auth/sso doesn't catch provisionUser errors, so redirect back to /sign-in instead of a bare 500.
          const groups = await readProvisionGroups({
            baseUrl: env.baseUrl,
            lookup: async () => (lookupGroups ? lookupGroups(user.email, await policyGroups(pool)) : (userInfo.idpGroups ?? userInfo[idp.groupsClaim] ?? [])),
            onError: (err) => console.error(`Kuriko couldn't check groups during sign-in: ${err instanceof Error ? err.message : err}`),
          });
          // Better Auth stores string[] fields as JSON on Postgres.
          // Their picture as the IdP gives it now (OIDC's picture claim; Google and Okta send one), for
          // showing them to others in Kuriko. Only an https address: anything else is left out.
          const picture = [userInfo.image, userInfo.picture].find((x): x is string => typeof x === "string" && /^https:\/\/[^\s"'<>]+$/.test(x) && x.length <= 2000) ?? null;
          await pool.query(`update "user" set "idpGroups" = $1, image = $3, "updatedAt" = now() where id = $2`, [JSON.stringify(groups), user.id, picture]);
          // Teams tools are shared with, if they're due a fresh read (lib/teams.ts). Never fails the sign-in.
          if (lookupGroups) {
            const [{ db }, { refreshTeams }] = await Promise.all([import("./principal.ts"), import("./teams.ts")]);
            await refreshTeams(db());
          }
        },
      }),
      // Signs access tokens. RS256 because that's what the gateway (and most resource servers) verify.
      jwt({ disableSettingJwtHeader: true, jwks: { keyPairConfig: { alg: "RS256", modulusLength: 2048 } } }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The gateway's MCP endpoint; becomes the access token's audience.
        resource: env.gatewayResource,
        // Tokens only ever come from a person signing in: no machine-to-machine client_credentials.
        grantTypes: ["authorization_code", "refresh_token"],
        // Identity the gateway needs. Groups are as of the person's last SSO sign-in.
        // Also runs on every refresh: none once the person hasn't signed in at the provider for a
        // day, so the AI app sends them through sign-in, where a removed person is turned away.
        customAccessTokenClaims: async ({ user }) => {
          if (!user) return {};
          if (!signedInRecently(await lastIdpSignIn(pool, user.id)))
            throw new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: "Sign in to Kuriko again" });
          return { email: user.email, name: user.name, [idp.groupsClaim]: groupsOf(user) };
        },
      }),
      // MCP clients identify themselves by a metadata URL (CIMD) instead of registering. Kuriko
      // fetches the document only for clients policy.yaml allows.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (url) => isClientAllowed(pool, url),
        // Where people may be sent after signing out must be on the client's own origin. client_uri
        // (a homepage link, never shown here) needn't be: Lovable's document is on api.lovable.dev
        // and names https://lovable.dev. Only documents policy.yaml allows are fetched at all.
        originBoundFields: ["post_logout_redirect_uris"],
      }),
      nextCookies(),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
let instance: Auth | undefined;
/**
 * Created on first use, not at import, so `next build` needs none of the install's settings: the
 * same image runs any install, configured entirely by runtime env.
 */
export const getAuth = () => (instance ??= createAuth());

/** Every IdP group Kuriko's policy refers to: the only groups worth asking the IdP about. */
async function policyGroups(pool: Pool) {
  const { rows } = await pool.query<{ g: string }>(`select idp_group as g from role_rules union select idp_group from idp_group_links`);
  return rows.map((r) => r.g);
}
