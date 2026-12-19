# Kuriko's threat model

For someone deciding whether to run Kuriko, or let Kuriko run it for them. It says what Kuriko protects, who it protects it from, what it relies on, and where it falls short. Everything here describes the code in this repository, on Google Cloud, the one cloud supported today.

**No outside penetration test has been done.** The code has had one internal security review. Treat this as the maker's account of the design, and test what matters to you.

To report a vulnerability, see [SECURITY.md](../../SECURITY.md).

**It doesn't cover running Kuriko locally** (`npm run try`), which is for trying and developing it. There, tools build and run in Docker on your machine without a cloud install's isolation: a build uses the machine's network, so on a cloud server it may be able to reach that server's credential service. Don't run it on one that has credentials attached.

## What's being protected

| Asset | Where it lives |
|---|---|
| Company data in connected sources (warehouses, databases, APIs) | In the sources. Kuriko reads it when asked and keeps no copy of its own, but see "Records a tool saves" below. |
| Data source credentials | The cloud's secret manager. Kuriko stores references. |
| People's own connections to per-person sources (OAuth tokens) | Postgres, encrypted with a key in the cloud's KMS, bound to the person and the source |
| Identity: who is asking | Tokens signed by kuriko-web after the company's identity provider has signed the person in |
| Who may do what | `policy.yaml` (set by admins) and each tool's sharing (set by its owner), applied into Postgres |
| The audit log | Postgres |
| Tools: their source and what they save | The cloud's storage and Postgres |

## The pieces and what each is trusted with

| Piece | Trusted with | If it were taken over |
|---|---|---|
| **Gateway** | The only service that can read data source credentials or decrypt people's connections. Enforces access, masking and row rules. | The attacker reaches every connected source. This is the part to review most closely. |
| **kuriko-web** | Signs people in and issues the tokens the gateway accepts. Sends the usage report. It reads its own database sign-in, its signing secret and the identity provider's client secret. It cannot read data source credentials. | The attacker could issue tokens as anyone, and so reach data through the gateway. It is as sensitive as the gateway. |
| **Postgres** | Policy, sharing, tool records, sessions, encrypted tokens, the audit log. The two apps sign in as separate roles; the gateway can't read sessions or sign-in keys and can only add to the audit log; kuriko-web can't read connection tokens or change the log or policy. | Changing policy or sharing changes who gets what. |
| **Migrate job** | Owns the database. Runs schema changes and admin commands (`kuriko policy apply`, `person remove`, `tools remove`). | Full control of the database. |
| **A tool** | Nothing. It runs as an identity with no permissions. | See "A tool written to misuse data". |
| **The company's identity provider** | Who people are and which groups they're in. | Kuriko believes it. |
| **Whoever operates the cloud project** | Everything: they can change IAM, read secrets and read the database. | Kuriko cannot protect an install from its own cloud administrators. |

**Managed by Kuriko** is no longer offered. On an install set up before it closed, "whoever operates the cloud project" is Kuriko. Its operators, and the service that provisions installs, can reach each customer's database and secrets. That access isn't yet just-in-time or separately logged.

## Rules the design holds to

The [README's rules](../../README.md#rules-that-dont-bend), and how each is enforced:

1. **Only the gateway can read data source credentials.** Cloud IAM, with no project-wide secret access: the gateway is granted each secret `policy.yaml` names, one by one. Tools and kuriko-web are granted none of them.
2. **Credentials are referenced, never stored.** `policy.yaml` parsing refuses a pasted credential. People's OAuth tokens are encrypted with the install's KMS key.
3. **Identity only comes from a verified token.** The gateway accepts only RS256 tokens from the install's issuer, for its own audience, unexpired, with a verified email in the company's own domains. No tool or API takes the caller's identity as an argument.
4. **Deny by default.** A tool declares the data it uses, and its builder must be granted it. Each viewer reads data through their own grants, masking and row rules. Sharing never widens data access: someone whose grants don't cover a tool's data can't open it, admins included.
5. **Deploys are revisions.** A deploy takes no traffic until it's published, and can be rolled back.
6. **One version.** The CLI, images and Terraform module are released together.

## Threats and what answers them

### Someone outside the company

- Every tool, API and MCP call needs a token from kuriko-web, which only signs in people the identity provider vouches for, in the company's own email domains. Guests and partners of the identity provider are refused.
- AI apps can connect only if `policy.yaml` allows them.
- Tools are reachable only through the gateway.
- Someone removed at the identity provider loses access within 24 hours, or at once with `kuriko person remove`.

### One tool reaching another, or reaching Kuriko

Each tool is served from its own origin, never kuriko-web's or another tool's, so the browser keeps its pages, sign-in and data calls apart. A pass opens one tool. The gateway refuses a request naming a different tool from the address it arrived on. Kuriko's cookies are `__Host-` cookies over https, never forwarded to a tool and never accepted from one. Tools inside Kuriko's pages are in a sandboxed frame that can't navigate the Kuriko tab.

**A tool can open another tool as the person viewing it.** It can send its own frame, a new window or its own tab to Kuriko's `/open/<other tool>`, with a path and query it chooses, and that tool opens signed in as the viewer, if they can open it. In the frame this happens without a new window to notice. The first tool can't read what loads, but a tool that changes something just because of the address it was opened at could be made to do it. So a tool shouldn't act on its address alone.

Every tool's address also serves Kuriko's own code to its pages: the SDK and the UI kit (`./_kuriko/ui/<version>/`: React, shadcn/ui, Recharts, Lucide, Tailwind) and its fonts (`./_kuriko/fonts/`: Geist and Geist Mono). They're the same files for every tool and person, built into the gateway image from pinned, locked dependencies, with nothing personal or secret in them. A kit version can't change once it ships: its build is fingerprinted, and a different build fails. So the kit's third-party code runs in every tool's page. It has the same access a tool's own code has there, no more: the page policy still stops it loading or sending anything outside the tool's address.

### A tool written to misuse data

Builders are assumed to be **trusted employees who can still make mistakes**. A tool's code is limited, but not harmless.

- It sees only data it declared, as each viewer is allowed to see it.
- **Its server code has no way out to the internet,** including DNS. Revisions deployed before this was added keep their way out until redeployed. The DNS block is still to be confirmed on a running install.
- **Its pages can't quietly connect outside either.** The gateway sends a Content-Security-Policy with everything on a tool's address: pages load from and connect to that address only, so the browser blocks requests, images, scripts, frames, sockets and form posts to anywhere else. A tool can add a stricter policy, never a looser one, and the gateway removes response headers that would have the browser report to or contact another address.
- **A page can still send data out by taking the viewer somewhere.** Browsers have no rule that stops a page navigating its own frame or tab to another address, opening a new window, or putting data in a link the viewer clicks. This is visible if you're watching, but it works, and it can carry data in the address. Browsers may also look up a name in DNS before a request is blocked. So **a tool's builder is still trusted not to take data out on purpose.** The policy stops quiet, accidental and third-party-library leaks, not a determined builder.
- A page also acts as the viewer inside Kuriko: where the viewer can write to a source through the tool, the page can write as them.
- What else limits this: the viewer's own grants, masking and row rules; the audit log of who opened tools and read data; and, if `policy.yaml` sets `reviews: org-wide`, an admin's review before a change reaches everyone. **New installs start with reviews off,** and sharing with named people and teams never waits for review. Approving a request to share with everyone counts only for the version that was live when it was asked for. A review is a person reading a change, not a guarantee.
- A tool can list the names and emails of everyone who can open it. For a tool shared with everyone, that is the company directory.
- Each tool receives the viewer's email and name in request headers. They aren't signed; a tool trusts them because only the gateway can call it.

### Records a tool saves

A tool can keep records. **They aren't re-masked for each reader.** If a page copies rows from a data source into its records, every viewer sees them as masked for the person who saved them, which may reveal fields another viewer's grants would hide. A preview and the published version share the same records.

### Building tools

A build runs the builder's Dockerfile, with internet access and no cloud identity (a test every cloud adapter must pass). The build job itself runs as one shared account that can read all tools' sources, so isolation between tools' sources rests on the build step not escaping into it.

### Data reaching AI apps

When someone asks Claude, or another AI app, to read data through Kuriko, **the rows go to that app and its provider,** after masking and row rules. Kuriko doesn't control what happens to them there. Check your agreement with that provider.

Text in a data source could try to steer the AI that reads it (prompt injection). Kuriko marks results as data and tells the AI not to follow instructions in them. This lowers the risk; it can't remove it.

### Kuriko's releases

Installs pull Kuriko's images through a pull-only registry that checks an access key. Release tags there can't be overwritten, the CLI's npm publishing needs a maintainer's second factor, the release workflow's actions are pinned to commits, and the job that can publish runs no npm dependency's install scripts. Installs reference images by tag, not yet by digest, and images aren't signed. You trust Kuriko's releases as you would any vendor's software; you can also build the images from source.

### What an install sends to Kuriko

- **Image pulls** through Kuriko's registry, with the install's access key. Kuriko sees which key pulled and when.
- **A daily usage report** from kuriko-web: the Kuriko version and three counts (people who built tools, published tools, people who opened one), tied to the install's access key. No names, addresses or company data. Admins see every report as sent. It's described field by field in [telemetry.md](../telemetry.md). Kuriko keeps them, and deletes yours when you ask. Admins can turn it off (`usage_report: off` in `policy.yaml`), and the first one waits a day after installing or upgrading. Installs built from source send none.
- **The CLI,** when you make or list keys: your GitHub or Google identity.
- **Managed installs** (no longer offered) are run by Kuriko, as described above.

**The gateway never calls Kuriko.** kuriko-web calls it only for the usage report, with an ID that can send reports and nothing else (not the access key). The web framework's and sign-in library's own telemetry is off. Tool analytics stay in the install's own database.

Revoking an access key stops new installs and upgrades. By design a running install isn't affected: it already has its images, and the only thing it sends Kuriko is the report, which nothing depends on. Checked on Google Cloud (2026-11-27): an Artifact Registry remote repository pulling Kuriko's image through the registry with an access key, then the key revoked and refused by the registry. Twenty minutes later a Cloud Run service with no instances left started a new one and served, and a Cloud Run job (as the migrate job runs) ran. It was checked once, not over days.

## Known gaps

| Gap | What it means |
|---|---|
| A tool's page can still send data out by navigating | See "A tool written to misuse data" |
| No rate limits on the gateway or kuriko-web's issues | A signed-in person can make many calls, including billed warehouse queries. Sign-in limits are per instance. |
| Tool records keep the saver's masking | See "Records a tool saves" |
| Changes in group membership lag | Roles and data grants update at the person's next sign-in (admin pages recheck each time) |
| Per-person connections outlive departures | The encrypted token stays until `kuriko person remove` |
| Archived tools keep their data | Archiving closes a tool to everyone but keeps its records, images and sources until whoever runs the install removes it with `kuriko tools remove`. The gateway can't delete anything in the cloud, so nothing is removed automatically. |
| Outbound addresses are checked by name | API and OAuth addresses in `policy.yaml` aren't checked against what they resolve to. Only admins set them. |
| No PKCE in the per-person connect flow; no signing-key rotation for kuriko-web's tokens | Hardening still to do |
| Cloud SQL has a public address | No networks are authorized; connections go through the IAM-checked connector and must be encrypted |
| Database is in one zone | A zone outage takes the install down; backups and point-in-time recovery are on |
| No outside penetration test | See the top of this page |

## Keeping this true

A change that weakens a rule is a bug even if the tests pass. When a change opens, closes or alters anything here, change this page in the same pull request.
