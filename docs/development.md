# Developing Kuriko

How the repository is laid out, and how to run, test and change it. Start with [CONTRIBUTING.md](../CONTRIBUTING.md), and read the [rules that don't bend](../README.md#rules-that-dont-bend) before changing `apps/gateway`, `packages/access` or `packages/adapters`.

## Layout

```
apps/
  cli/            kuriko install / upgrade / destroy
  web/            control-plane UI
  gateway/        MCP + data gateway
packages/
  access/         policy: grants, deny-by-default, masking (pure, no I/O)
  db/             Postgres schema + migrations
  adapters/
    core/         cloud interfaces + the contract suite every adapter must pass
    local/        in-process adapter for dev and CI
    gcp/          Google Cloud
    azure/        Azure
    aws/          AWS (work in progress: secrets and keys so far)
infra/terraform/  one module per cloud
```

### Where Kuriko runs, and where people sign in

They're separate choices. Nothing about a cloud assumes an identity provider, and nothing about an identity provider assumes a cloud:

- **Sign-in** is any OIDC provider. The gateway checks tokens from the configured issuer and reads groups from the claim it's told to (`OIDC_GROUPS_CLAIM`); the web app does the same, unless groups are looked up instead (`KURIKO_IDP_GROUPS_SOURCE=google-workspace`, for Google, whose tokens carry none).
- **What a cloud does** is behind `packages/adapters/core`. The gateway's adapter (`CloudAdapter`) runs tools, builds, reads secrets and, where the cloud sends them, checks deploy events (`events`). The web app and migrate job use only what they need, by `KURIKO_CLOUD` (`apps/web/src/lib/cloud.ts`): who started a job (`JobRun`), and a token for reading Google Workspace's groups (`GoogleGroupsIdentity`). That token is the web app's own; the gateway's identity never reads the company's directory.
- So Google sign-in on a cloud other than Google Cloud is one thing: that cloud's adapter offering a `GoogleGroupsIdentity` (Google can trust another cloud's identity, with no key). Until a cloud does, the web app refuses to start with `google-workspace` groups there, and says why. Okta or Entra on Google Cloud needs nothing from the adapters.

## Running it

Requires Node 22.18+ (source runs on Node's built-in TypeScript type stripping; there is no build step yet).

```bash
npm install
npm test               # unit tests, adapter contract, and the CLI against a fake cloud (test/cli)
npm run typecheck
infra/terraform/check.sh  # Terraform formatting and validity; needs terraform, no cloud account

npm run dev:up         # Keycloak on :8080, Postgres on :54329, the Demo CRM on :4100 (waits until all are ready)
npm run dev:seed       # the apps' .env files if missing, Kuriko + sign-in schema, dev policy if none yet
npm run test:integration
npm run dev:gateway    # MCP gateway on :3939, tools on :4000 (see apps/gateway/README.md)
npm run dev:web        # web app on :3000 (see apps/web/README.md)
npm run test:e2e       # sign-in, Claude's MCP sign-in, and a first tool built and opened
npm run dev:down
```

`npm run try` is `dev:up`, `dev:seed`, `dev:web` and `dev:gateway` in one command. What someone trying Kuriko gets (the people, the data, switching between them) is in [local.md](local.md); keep it in step when you change the realm, the dev policy or the demo data. `dev:seed` leaves a database that already has the dev policy alone, so tools built in one `try` are still there in the next; after changing `dev/seed.sql`, run `npm run dev:seed -- --reset` (it deletes every tool and grant). It also sends Kuriko an anonymous report of how far the session got ([telemetry.md](telemetry.md#trying-kuriko-locally-npm-run-try)); `KURIKO_TELEMETRY=off` turns that off, `KURIKO_TELEMETRY=debug` prints it instead, and `KURIKO_TELEMETRY_URL` sends it somewhere else. The separate `dev:*` scripts never send it.

With `KURIKO_CLOUD=local` (the dev default) the gateway is its own small cloud: tools build with `docker build`, each revision runs in its own container (published on 127.0.0.1 only), and their addresses answer on `KURIKO_LOCAL_TOOLS_PORT` (4000) to the gateway alone. What's deployed is kept in `~/.kuriko/local-cloud/<checkout>`, so tools keep working when the gateway restarts. It's outside the repository on purpose: kuriko-web's dev server watches the whole repository, and refreshes every open page when anything in it changes. `npm test` runs the adapter contract against it, so it needs Docker; without Docker those tests are skipped and say why.

## The whole stack as containers

`npm run stack:up` builds the gateway and web images (the ones a cloud install runs) and starts them with Keycloak and Postgres: web on :3000, gateway on :3939, so stop `dev:web` / `dev:gateway` first. `npm run dev:down` stops everything. The gateway container has no Docker of its own, so tools can't be built in this stack; use `npm run try` (or `dev:gateway`) for that.

```bash
npm run stack:up
npm run test:e2e                                                   # web sign-in against the web container
KURIKO_GATEWAY_URL=http://localhost:3939 node --test test/e2e/mcp-oauth.test.ts   # Claude Code flow against the gateway container
```

| Image | Dockerfile | Notes |
| --- | --- | --- |
| gateway | `apps/gateway/Dockerfile` | TypeScript source run directly by Node, production dependencies only |
| web | `apps/web/Dockerfile` | Next standalone server; target `migrate` applies the schema and exits (a job before each release) |

Images contain nothing install-specific: every setting comes from env at runtime. Inside the compose network, containers reach each other by service name (`keycloak:8080`, `web:3000`) via `KURIKO_IDP_DISCOVERY_URL` and `OIDC_JWKS_URL`, while the issuers that tokens are checked against stay the public `localhost` URLs.

## Local identity provider

Keycloak stands in for a customer's IdP in dev and CI, seeded from `dev/keycloak/kuriko-realm.json`. Everything in it is dev-only, including the passwords and client secret.

| User | Password | Groups |
| --- | --- | --- |
| `maya` | `password` | kuriko-builders, sales, marketing, ops |
| `dan` | `password` | kuriko-builders, sales |
| `priya` | `password` | support (viewer) |
| `tariq` | `password` | kuriko-admins + every team |
| `sam` | `password` | sales (viewer) |
| `lena` | `password` | finance (viewer) |

- OIDC client `kuriko-local` (issuer `http://localhost:8080/realms/kuriko`), groups in the `groups` claim.
- SAML client `kuriko-local-saml`, metadata at `http://localhost:8080/realms/kuriko/protocol/saml/descriptor`, groups in the `groups` attribute.
- Admin console: http://localhost:8080/admin (`admin` / `admin`), realm `kuriko`. Changes made there last until the container is replaced (`dev:down`, `dev:reset`); the realm file is imported into each new one.
- The realm's sign-in page uses the theme in `dev/keycloak-theme/kuriko-local`: Keycloak's own page, plus one-click sign-in as each user (it fills in and sends Keycloak's form). Signing out of Kuriko asks Keycloak for its sign-in page next time (`prompt=login`), which is how someone switches person. Kuriko's own code has nothing local-only for this.

Real IdPs (Okta, Entra) are checked by hand and before releases. Their quirks (Entra sends group IDs, not names) don't show up here.

## Demo data sources

- **Demo database** (`demo-db`): the `demo` database in the dev Postgres, from `dev/postgres/01-demo-db.sql`, which runs when the container is first created. Kuriko reads it as `demo_reader`, which can only `select`. Its made-up rows are generated with `setseed`, so they're the same every time, and dates are relative to the day it was created.
- **Demo CRM** (`crm`): `dev/demo-crm.ts`, a small HTTP API like HubSpot's (values nested under `properties`, cursor paging, add, change and remove), run by docker compose on 127.0.0.1:4100 with its data in memory. The dev policy names it `https://crm.demo.kuriko.test/v1`, so it goes through the same rules as any API source (https, a public hostname, the credential only ever sent there). Only the local cloud's gateway sends that one name to `KURIKO_DEMO_CRM_URL` (default `http://localhost:4100`) instead: `apps/gateway/src/demo-crm.ts`. `.test` is reserved, so no real host has it. Its API key is in `dev/secrets.*.json`, like the demo database's password.
- **GitHub** (`github`): a per-person source, with a placeholder OAuth client until you make your own (see `dev/seed.sql`).

Grants for all three, and the row rule on CRM contacts, are in `dev/seed.sql`.
