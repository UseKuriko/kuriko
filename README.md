<br/>

<p align="center">
  <a href="https://www.kuriko.dev"><img src="apps/web/src/app/icon.svg" alt="Kuriko" width="96"></a>
</p>

<h1 align="center">Kuriko</h1>

<p align="center"><b>Say yes to non-technical employees building useful internal tools with AI. Set it up once, and manage policies as code. They build from whatever builder they want.</b></p>

<br/>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-2f5bff"></a>
  <a href="https://www.npmjs.com/package/kuriko"><img alt="npm" src="https://img.shields.io/npm/v/kuriko?color=ff2e88&label=npm"></a>
  <a href="https://www.npmjs.com/package/kuriko"><img alt="npm downloads" src="https://img.shields.io/npm/dm/kuriko?color=ff2e88"></a>
  <a href="https://github.com/UseKuriko/kuriko/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/UseKuriko/kuriko/actions/workflows/ci.yml/badge.svg"></a>
  <a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-ff8a00"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/UseKuriko/kuriko"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/UseKuriko/kuriko/badge"></a>
</p>

<p align="center">
  <img alt="Google Cloud" src="https://img.shields.io/badge/Google%20Cloud-4285F4?logo=googlecloud&logoColor=white">
  <img alt="Azure" src="https://img.shields.io/badge/Azure-0078D4">
  <img alt="AWS" src="https://img.shields.io/badge/AWS-232F3E">
</p>
<p align="center">
  <img alt="Claude" src="https://img.shields.io/badge/Claude-D97757?logo=claude&logoColor=white">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-000000?logo=modelcontextprotocol&logoColor=white">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white">
  <img alt="BigQuery" src="https://img.shields.io/badge/BigQuery-669DF6?logo=googlebigquery&logoColor=white">
  <img alt="Snowflake" src="https://img.shields.io/badge/Snowflake-29B5E8?logo=snowflake&logoColor=white">
</p>

<p align="center">
  <a href="https://www.kuriko.dev">Website</a> ·
  <a href="https://www.kuriko.dev/docs">Docs</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/security/threat-model.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<br/>

<p align="center">
  <img src=".github/assets/demo.gif" alt="Demo: an admin installs Kuriko with kuriko install, someone signs in with their work account, asks Claude for a tool and shares it with their team" width="100%">
</p>

<br/>

People build tools in the AI they already use (Claude Code, Codex, Cursor and others). Kuriko hosts those tools, signs people in with their company accounts, connects tools to company data with each person's own access, and keeps them running, without the technical team babysitting. Self-host it in your own cloud for free, or let Kuriko run it for you.

<br/>

<table>
<tr><td><b>Build with the AI you already use</b></td><td>Connect Claude Code, Codex, Cursor or another MCP app and ask for a tool. Kuriko builds it, gives you a preview, and publishes it when you say so.</td></tr>
<tr><td><b>Your cloud or ours</b></td><td>Self-host it in your own cloud, or let Kuriko run it for you, in a project of its own. People sign in with their company accounts.</td></tr>
<tr><td><b>Company data, safely</b></td><td>Tools read Postgres, BigQuery, Snowflake and JSON APIs only through Kuriko's gateway, as each viewer, with their grants, masking and row rules. Tools never hold a credential, and every read is in the audit log.</td></tr>
<tr><td><b>Shared like a document</b></td><td>Share a tool with people, teams or everyone, as viewers or editors, and with people and teams as builders who can change it too. Admins can require a review before a tool is shared with everyone.</td></tr>
<tr><td><b>Deploys you can undo</b></td><td>Every deploy is a preview first. Publishing moves traffic; rolling back moves it back.</td></tr>
<tr><td><b>Access as code</b></td><td>Roles, data sources and grants live in one <code>policy.yaml</code> in your own git repository, applied with <code>kuriko policy plan</code> and <code>apply</code>.</td></tr>
</table>

<br/>

<details>
<summary><strong>Reading this as an AI agent?</strong></summary>
<br/>

Kuriko is an MCP server. To connect to an install, your human gives you its MCP address (it ends in `/mcp`), then for Claude Code:

```bash
claude mcp add --transport http kuriko https://<the install's gateway>/mcp
```

Signing in opens the browser for your human: you act as them, with their access, never more. Then `list_connectors` shows the data you can use and `register_tool`, `deploy_files` and `publish_tool` build a tool. The server's own instructions say the rest.

To try Kuriko locally, run [the quick start](#quick-start) and connect to `http://localhost:3939/mcp`. To self-host it, `npx kuriko install` asks its questions in a terminal, so hand your human the command rather than running it. Working on this repository? Read [CLAUDE.md](CLAUDE.md) first.

</details>

<br/>

## Quick start

Needs Node 22.18+ and Docker (running). No Docker? Open the repo in a GitHub Codespace from VS Code (**Codespaces: Create New Codespace**); it comes with both, so run `npm run try` there.

```bash
git clone https://github.com/UseKuriko/kuriko && cd kuriko
npm ci
npm run try
```

That starts Kuriko on your machine with a made-up company to try it with: six people in different teams, a demo database and a Demo CRM full of made-up data, and rules for who sees what. When it's ready:

1. Open http://localhost:3000, choose **Continue with SSO** and pick **Dan** (sales, builds tools).
2. Connect Claude Code:
   ```bash
   claude mcp add --transport http kuriko-local http://localhost:3939/mcp
   ```
   then run `/mcp` in Claude Code and sign in as Dan.
3. Ask Claude for a tool, for example: "a revenue forecast from the demo database's deals, with best, base and worst scenarios the team can save and compare". `npm run try` prints the full prompt.
4. See it as someone else: share it, **Sign out** (top right), **Continue with SSO** and pick another person. Lena (finance) sees customers' emails that Dan sees masked; Priya (support) can't open it at all.

Tools build and run in Docker, as they would in a real install. Ctrl-C stops it; `npm run dev:down` stops the rest.

**[Trying Kuriko locally](docs/local.md)** has the rest: who the people are and what each sees, what's in the data, more tools to try, and how to add people or change their teams in Keycloak's admin console.

> [!NOTE]
> This is for trying Kuriko and developing it, on your own computer. It isn't how you self-host it (that's `kuriko install`, below). Don't run it on a cloud server that has credentials attached: a tool's build uses that machine's network, and nothing stops it asking the cloud's credential service for them.

<br/>

## Three ways in

| | Try it locally | Self-host | Managed by Kuriko |
| --- | --- | --- | --- |
| **What** | Everything on your laptop, with Docker | Kuriko in your own cloud, operated by your team | The same Kuriko, in a project Kuriko runs for you alone |
| **How** | `npm run try` | `npx kuriko install` | `npx kuriko install`, then choose Managed |
| **Costs** | Nothing | Free; you pay your own cloud bill | Paid |
| **Sends Kuriko** | An anonymous [report](docs/telemetry.md#trying-kuriko-locally-npm-run-try) of how far each session got, unless you turn it off | A daily [usage report](docs/telemetry.md) of counts, unless you turn it off | Kuriko operates it |

Self-hosted and managed installs are the same Kuriko: the same images and version, and the same tools, sharing, Claude connection, `policy.yaml` and commands. Each install keeps its own database, keys and secrets.

What differs is who runs the cloud project, and a few things managed installs don't do yet, such as reaching data on a private network: see [docs/managed.md](docs/managed.md).

Kuriko runs on Google Cloud, Azure and AWS. Self-hosting needs a free access key, which `kuriko install` makes for you after you sign in with GitHub or Google. Prefer to apply it from your own Terraform pipeline instead of running the installer? Each cloud has a Terraform module with its own guide: [Google Cloud](infra/terraform/gcp/README.md#deploy-without-the-installer), [Azure](infra/terraform/azure/README.md), [AWS](infra/terraform/aws/README.md). On Google Cloud you can also build the images from this repository yourself: install from a checkout and they're built and pushed to your own project.

<br/>

## How it works

| Step | What happens |
| --- | --- |
| **1. Ask** | In Claude Code (or another AI app), ask for a tool: "a tracker for our renewals, from the CRM". Your AI connects to Kuriko as you. |
| **2. Build** | Kuriko builds and runs it, and gives you a preview only you can open. Ask for changes; each is a new preview. |
| **3. Publish** | When it's right, publish it and share it with people, teams or everyone. Roll back any time. |
| **4. Use** | Your team opens it in Kuriko, signed in with their company account. It shows each person only the data they're allowed to see. |

Underneath, one rule does most of the work: **only Kuriko's gateway can read credentials.** Tools run with no permissions of their own and reach company data only through the gateway, as the person using them.

<br/>

## Building tools: the SDK and the UI kit

Every tool gets Kuriko's SDK and UI kit at its own address, so a tool is just pages: no database, API keys, sign-in code or build step. Your AI uses them when it builds a tool; you can too.

```html
<div id="root"></div>
<script type="module">
  import { render, html, Card, CardContent, Button } from "./_kuriko/ui/1/kit.js";  // React and shadcn/ui
  import { kuriko } from "./_kuriko/sdk.js";

  const me = await kuriko.me();                    // who's here: email, name, role, canEdit

  // Company data, as the person using the tool: their grants, masking and row rules
  const { rows } = await kuriko.data("crm", "deals").list();

  // The tool's own records, saved in Kuriko, live for everyone looking
  const notes = kuriko.collection("notes");
  await notes.add({ deal: rows[0].id, text: "Called Ana" });
  notes.watch({ order: "-createdAt" }, (records) =>
    render(html`<${Card}><${CardContent}>${records.length} notes <${Button}>Add<//><//><//>`));
</script>
```

| | |
| --- | --- |
| `kuriko.me()`, `kuriko.people()` | Who's using the tool, and who can open it, with names from your identity provider |
| `kuriko.data(source, resource)` | Read, add, change and remove rows in company data sources the tool declared, as the viewer, where the source allows it |
| `kuriko.collection(name)` | The tool's own records: `add`, `list`, `update`, `remove`, and `watch` to stay live |
| `kuriko.connect(error)` | Connect a person's own account, for sources each person signs in to |
| `kuriko.html` | Builds HTML with every value escaped |
| `./_kuriko/ui/1/kit.js` | React, the [shadcn/ui](https://ui.shadcn.com) components and Tailwind, themed as Kuriko, in light and dark. `html` writes JSX-like markup with no build step |
| `./_kuriko/ui/1/charts.js`, `icons.js` | shadcn's charts (Recharts) and every [Lucide](https://lucide.dev) icon |

Tool pages can only load from their own address, so the kit is served there by Kuriko, not from a CDN. Version `1` never changes once released, so a Kuriko upgrade never changes a tool's look. A tool can also have its own server (a Dockerfile that listens on `$PORT`); the SDK and kit are for its pages.

<br/>

## Under the hood

### What runs where

| Piece | Runs | Holds secrets? |
| --- | --- | --- |
| `apps/cli` | The admin's laptop or CI, as the `kuriko` npm package. `install`, `list`, `upgrade`, `destroy`. Installs live in the customer's own git repo. | No (uses the admin's cloud credentials) |
| `apps/web` | Container in the customer's cloud. Sign-in, directory, admin, approvals. Sends the daily [usage report](docs/telemetry.md). | **No data source credentials**, only its own database, sign-in and identity provider settings |
| `apps/gateway` | Container in the customer's cloud. MCP server + data gateway. | **Yes, the only thing that does** |
| Postgres | Managed Postgres in the customer's cloud. Registry, grants, audit log. | Encrypted user OAuth tokens only |
| Built tools | One container each, built from the tool's own files. | **No.** Data only through the gateway. |
| Kuriko's registry | **Kuriko's own service, not part of an install or this repository.** The address installs pull Kuriko's released images through, with an access key per install: free, made by signing in with GitHub or Google (`kuriko keys`). Receives the usage report. | Hashes of access keys only |
| Kuriko's provisioner | **Kuriko's own service, not part of an install or this repository.** Sets up managed installs (one project per customer) for customers who choose Managed by Kuriko. | Only secrets in transit to an install, deleted once moved |

<br/>

### Who can open a tool

Two things decide it, and someone needs both:

- **The tool's sharing, set by its owner** in the tool's Share panel or with `share_tool` from Claude: people (by email), teams (the identity provider's groups) and everyone. Each is a **viewer**, who reads what the tool keeps, an **editor**, who also adds and changes it (and writes to data sources through it), or (people and teams only) a **builder**, an editor who can also change the tool itself: read and deploy its code, preview, publish and roll it back. A builder also needs the Builder role from `policy.yaml`. Who a tool is shared with, the data it reads, and archiving it stay with its owner. New tools are private to their owner. Admins can open and manage any tool whose data their own grants cover.
- **`policy.yaml`, set by admins,** for company data only: which groups read or write which sources, with masking and row rules. It's the ceiling: a tool shared with someone stays hidden from them unless their grants cover every data source it reads.

Sharing a published tool with everyone waits for an admin's review when policy.yaml's `reviews` is `org-wide` (new installs start with `off`). Sharing with people and teams never waits.

On Google Workspace, kuriko-web reads each shared team's members from the directory, so joining or leaving a team shows within minutes (`apps/web/src/lib/teams.ts`). Other IdPs report groups at sign-in.

<br/>

## Rules that don't bend

1. **Only the gateway can read credentials.** The cloud's IAM enforces this, not convention. Tools and the web app run under roles with no access to data source credentials.
2. **Credentials are referenced, never stored.** Service keys live in the customer's secret manager; Kuriko stores the reference. Per-user OAuth tokens are encrypted with the customer's KMS key.
3. **Identity only comes from a verified token.** No tool or API takes the caller's user, group or role as an argument. Sharing a tool names who else may open it; it never changes who the caller is.
4. **Deny by default.** A tool can't declare data its builder isn't granted; viewers see data through their own grants and masking.
5. **Deploys are revisions.** Deploy creates a revision with no traffic, promote moves traffic, rollback moves it back. Nothing is mutated in place.
6. **Everything ships as one version.** CLI, images and Terraform module are released together.

Installs made with `kuriko install` running Kuriko's released images send Kuriko a [usage report](docs/telemetry.md) of counts once a day, unless `policy.yaml` says `usage_report: off`. `npm run try` sends an anonymous one about each session of trying Kuriko, unless `KURIKO_TELEMETRY=off`.

What Kuriko defends against, what it trusts and where it falls short is in the [threat model](docs/security/threat-model.md), with [standard answers for security reviews](docs/security/questionnaire.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

<br/>

## Open source and paid

Kuriko is open source under the [Apache License 2.0](LICENSE): all of it, including everything you need to self-host it. Self-hosting is free.

Kuriko makes money from **Managed by Kuriko** (we run it for you) and from support. If paid enterprise features come later, they'll live in their own folder under its own licence, and this repository will say so.

"Kuriko" and the logo are trademarks: see [TRADEMARK.md](TRADEMARK.md).

<br/>

## Community and support

- [GitHub issues](https://github.com/UseKuriko/kuriko/issues). Best for: bugs, and ideas.
- [SECURITY.md](SECURITY.md). Best for: security problems. Never in a public issue.
- [kuriko.dev](https://www.kuriko.dev). Best for: Managed by Kuriko, support and anything else.

<br/>

## Contributing

Issues and pull requests are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md). How the repository is laid out, and how to run and test it, is in [docs/development.md](docs/development.md). Known gaps and ideas are in [GitHub issues](https://github.com/UseKuriko/kuriko/issues).

If Kuriko is useful to you, a ⭐ helps other people find it.

<br/>

## License

[Apache License 2.0](LICENSE). Copyright 2026 Kuriko.
