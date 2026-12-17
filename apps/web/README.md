# @kuriko/web

Control-plane UI. Sign-in is SSO only (Better Auth + its SSO plugin); there are no Kuriko passwords. This service never reads connector credentials.

```bash
npm run dev:up                               # from the repo root: Keycloak + Postgres
npm run dev:seed                             # .env from .env.example if missing, Kuriko + Better Auth tables, dev policy
npm run dev:web                              # http://localhost:3000, sign in as dan / password
npm run test:e2e                             # full SSO sign-in flow against the running app
```

## How sign-in works

1. `/sign-in` → `signIn.sso({ providerId })` → the customer's IdP (Keycloak locally).
2. The IdP redirects back to `/api/auth/sso/callback/<providerId>`. Better Auth verifies the response and creates the session.
3. `provisionUser` runs on **every** sign-in and stores the IdP's group identifiers on the user (`idpGroups`), exactly as sent. Adding or removing someone from an IdP group takes effect at their next sign-in, except for teams tools are shared with on Google Workspace (below).
4. Pages call `currentPrincipal()`, which maps those groups to a role and access groups using policy from Postgres (the same `resolvePrincipal` the gateway uses).

## Google Workspace

Google's sign-in tokens don't include groups. With `KURIKO_IDP_GROUPS_SOURCE=google-workspace` the web app looks up each person's groups (including nested ones) through the Cloud Identity Groups API at every sign-in, as group email addresses such as `kuriko-builders@company.com`; link those in policy. It runs as the web app's own service account, which a Workspace admin gives the **Groups Reader** admin role. If the lookup fails, the sign-in fails rather than continuing with no groups.

Sign-in only checks the groups policy.yaml names, so teams that tools are shared with are read separately (`src/lib/teams.ts`). Each shared team's members are read through the same API and recorded in `team_checks` and `team_members`, which the gateway uses for every access decision. A team is read when it's shared from Kuriko. It's read again once its last read is more than 10 minutes old, when someone signs in, opens a tool shared with it, or loads the home page. A group Workspace doesn't have is recorded as not found, and the Share panel says so. A failed read keeps the last answer and never fails a sign-in.

## Sharing a tool

The tool page's **Share** panel (`src/app/tools/[id]/share-panel.tsx`) shares a tool with people, teams and everyone, as viewers or editors, and with people and teams as builders. Builders see the tool's versions, but not the Share panel. Changes go to the gateway (`/api/tools/<id>/sharing`), which checks them, applies them and records them in the audit log, as `share_tool` does from Claude. The picker suggests people who have signed in and the groups their sign-ins reported. Any other team can be typed in, as the IdP names it.

## Archiving a tool

Its owner archives a tool from the tool's page, and restores it from the home page's **Archived** list. Admins do both for any tool in **Admin → Tools** (`src/app/admin/tools/`), and can export a tool's records as JSON. Changes go to the gateway (`/api/tools/<id>/archive`, `/restore`, `/export`), which checks who is asking and records it in the audit log, as `archive_tool` and `restore_tool` do from Claude. Admin → Tools also lists tools removed for good, which only `kuriko tools remove` does (apps/cli/README.md).

## MCP sign-in (Claude Code and other MCP clients)

The web app is also the OAuth 2.1 authorization server for the gateway (Better Auth `mcp` + `cimd` + `jwt` plugins):

- Discovery: `/.well-known/oauth-authorization-server/api/auth` (RFC 8414) and `/api/auth/.well-known/openid-configuration`. Issuer `{BETTER_AUTH_URL}/api/auth`.
- Clients identify by a client metadata document URL (CIMD). Only the clients in policy.yaml's `clients` section (the `mcp_clients` table) may sign in: known names such as `claude-code` or `codex` (`packages/access/src/clients.ts`), or any client's document URL. It's checked on every authorize and token request, so a client taken out of the file stops getting tokens within 15 seconds. No dynamic registration, no `client_credentials`.
- `/sign-in` → SSO → back to the authorize endpoint (`src/lib/oauth-resume.ts`, because Better Auth doesn't carry OAuth context across SSO) → `/consent` → client.
- Access tokens: RS256 `at+jwt`, audience `KURIKO_GATEWAY_RESOURCE`, 1 hour, with `email`, `name` and the IdP groups. Refresh tokens last 30 days (Better Auth default).

The IdP to register at: OIDC redirect URI `{BETTER_AUTH_URL}/api/auth/sso/callback/{KURIKO_IDP_PROVIDER_ID}`; the groups claim name in `KURIKO_IDP_GROUPS_CLAIM`.

## Running as a container

`apps/web/Dockerfile` (see the root README). The image is the same for every install; configure it with the env vars in `.env.example`. If the server reaches the IdP at a different address than browsers do, set `KURIKO_IDP_DISCOVERY_URL` (the discovery document must still name `KURIKO_IDP_ISSUER`). Run the `migrate` target before starting a new version.

## Not yet

The main gaps: the IdP comes from env (Better Auth's `defaultSSO`), and SAML isn't wired. Someone removed at the IdP keeps access for up to 24 hours: browser sessions end a day after signing in there, and AI apps' tokens stop refreshing a day after (`src/lib/idp-recheck.ts`). `kuriko person remove` ends it at once.
