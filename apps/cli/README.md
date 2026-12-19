# @kuriko/cli

`kuriko install | upgrade | tools remove | destroy`, and the rest, run by the admin on their own machine with their own cloud credentials. It never holds secrets: those go straight from the admin's terminal into the cloud's secret manager.

**Customers** install the released CLI: `npm i -g kuriko`. It carries its version and ships the Terraform
module inside it (each install gets a copy, in the installs repo). Installs pull Kuriko's private images
through their own Artifact Registry with an access key, so they need no Docker and no Kuriko checkout.

### Getting an access key

Every install pulls Kuriko's images with its own access key (it starts with `kuriko_`). Keys are free:
`kuriko install` offers to make one, after you sign in with GitHub or Google (it opens the browser; approve the code it shows),
or you can paste one you have. It checks the key can pull this version's images and stores it in the
install's Secret Manager (`kuriko-release-token`, readable only by Artifact Registry). It never lands in a
file or the installs repo. Every `upgrade` checks it again; if it's been revoked, upgrade asks for a new
one before changing anything. The key says which install is pulling; revoking it never stops an install
that's running.

An install running released images also sends Kuriko a daily [usage report](../../docs/telemetry.md):
counts only, from kuriko-web, with an ID the CLI makes from the key. `kuriko install` says so when it
asks for the key, and `kuriko upgrade` says so before an existing install starts sending it. `usage_report: off`
in `policy.yaml` turns it off; the first report waits a day, so that can be done before anything is sent.

`kuriko keys` lists the keys you've made and when each was last used, `kuriko keys create <label>`
makes one, and `kuriko keys revoke <prefix>` revokes one. The same is at https://registry.kuriko.dev/keys.
A Managed install needs a key from Kuriko instead.

**We** run it from this checkout (`npm link -w @kuriko/cli` once, or `npm run kuriko -- <command>`):
the version is the commit, images are built from source, and the module is this checkout's. Same
commands either way.

**Installs live in a git repo you share with whoever runs Kuriko**,
one folder per install, named after its project: the answers (`kuriko.json`) and the Terraform config
generated from them. No secrets; Terraform state stays in each install's own bucket. Whoever can clone
the repo sees the installs (`kuriko list` shows their live status); changing one also needs permissions
on its cloud project, granted separately. Commands find the repo from inside it, from `$KURIKO_INSTALLS`,
or as a `kuriko-installs` checkout next to this one (`kuriko init <folder>` starts one). Before changing
an install they check the repo is up to date with its remote, and afterwards offer to commit and push.

```bash
kuriko help                   # commands; `help <command>` or `<command> --help` for options
kuriko install                # from the repo root, in your own terminal (it asks questions)
kuriko list                   # every install in the repo: status and URLs, from their state
kuriko upgrade --dry-run      # what moving to this checkout's version would change (never backwards)
kuriko tools remove           # pick archived tools to remove for good, with how much each was used
kuriko destroy --dry-run      # what removing an install would delete (asks which, if several)
```

Terraform signs in separately from gcloud (application-default credentials), and Workspace session
limits expire both. Every command checks them first and, at a terminal, offers to sign in again on the
spot (one browser sign-in renews both).

An install is a directory holding its Terraform root config (state lives in the cloud, e.g. a GCS bucket). Commands use the install folder you're in; otherwise the only install, or a menu when there are several. Where there's no terminal for a menu (CI, scripts), name it with `--dir <project>`.

## install (Google Cloud + Google Workspace)

Written for an admin doing it for the first time. It does everything it can itself; for the three
things only a person can do in Google's admin pages, it explains each in full and then checks it:

0. **Questions first, nothing created yet:** where Kuriko runs (your Google Cloud, Azure or AWS; Managed by Kuriko is shown greyed out, as it's no longer available) and where people sign in (Google Workspace; Okta, Entra and other OIDC/SAML coming soon), with arrow-key menus. Then the project (new or existing, organization, ID, billing account) and region. It shows the whole plan and asks once before the first change.
1. **Machine:** gcloud, terraform, git, Docker running; signed in as a Workspace account, with application-default credentials for Terraform.
2. **Project:** after the plan is agreed, creates the project (asking for another ID if it's taken) and links billing.
3. **Basics:** enables APIs, creates a versioned state bucket, writes the install's Terraform root to `<installs repo>/<project>/` (answers in `kuriko.json`, no secrets), adopts a KMS key left by an earlier install.
4. **Access key** (release installs): makes a free key for the install (GitHub or Google sign-in) or takes one you paste (see *Getting an access key*), checks it and stores it in Secret Manager.
   **Service accounts and image registry** (targeted apply). Then, after one question (it's what costs money), **starts the Cloud SQL instance in the background**: it takes 10–15 minutes, and nothing before the final apply touches Terraform state, so it runs while the images build and the admin does the steps below. If a run is stopped while it's being created, the next run adopts it instead of leaving it orphaned.
   Then builds and pushes the images for the current commit.
5. ✋ **OAuth app:** consent screen (Internal) and a web client with the exact redirect URI. The client ID is typed in; the secret is typed hidden, checked with Google, and goes straight into Secret Manager.
6. **Groups:** `kuriko-admins@` and `kuriko-builders@`. If they're missing, it offers to create them (you as owner of the admins group) and add the people who'll build; otherwise ✋ it explains doing it in the Admin console. Either way it checks them through Cloud Identity.
7. ✋ **Groups Reader** for `kuriko-web`: set up before the long apply so it has time to take effect.
8. **Everything else:** waits for the database if it isn't ready yet, then applies (refusing any plan that deletes). If Cloud SQL refused the database name (taken, or deleted within the week), it moved to `kuriko-1`, `kuriko-2`, … along the way.
9. **In the cloud, as kuriko-web** (one-off runs of the migrate job, `apps/web/scripts/admin.ts`): schema, role rules for the two groups, then a real group-membership check, exactly what sign-in does.
10. Prints the sign-in URL and the `claude mcp add` line, and offers to commit the install to the installs repo.

Re-running continues where it stopped: every step checks what's already there. On a terminal, a status line at the bottom always says what's happening and for how long, including the database in the background.

## upgrade

Moves an install to the version in this checkout (the version is the commit). Shows the version
change, the commits in it and what changes in the cloud, and asks. Then builds and pushes the images,
moves only the migrate job to the new version and runs it, and only after that switches the web app
and gateway, so new code never meets an old schema. Migrations must therefore keep working for the
version that is still serving while they run. It refuses to move an install to an older version than it's
on, or to one this checkout doesn't have (pull first). The install's Terraform config is rewritten from
`kuriko.json`, so changes to its template ship with the version. Never deletes anything.

## tools remove

Removes archived tools for good. Nothing in Kuriko deletes a tool: its owner or an admin **archives**
it (on the tool's page, in Admin → Tools, or with `archive_tool` from Claude), which closes it to
everyone, owner and admins included, but keeps everything, so it can be restored exactly as it was.
Removing one is a decision for whoever runs the install, because the gateway's own identity has no
cloud permission that deletes anything, by design. This command uses yours.

```bash
kuriko tools remove                    # a checklist of every archived tool, least used first
kuriko tools remove old-crm scratch    # just these (each must be archived)
kuriko tools remove old-crm --yes      # without asking; --yes only works with ids
```

The checklist puts tools nobody ever used first, then the longest unused. Each line shows the day the
tool was last used, how many people used it in the last 30 days, the most people who used it in any 30
days, and how many records it keeps. "Used" means someone opened it, did something in it, or had it
open, from the activity Kuriko keeps for each tool. An archived tool can't be opened, so the last 30
days is usually 0; the last-used day and the peak tell you whether it's really dead. Tick the ones to
remove (Space, then Enter). It shows each one in full and asks once.

For each tool, in this order:

1. **Its Cloud Run service** (`tool-<id>`) and every revision.
2. **Its images**: the `<id>` package in the `kuriko-tools` Artifact Registry repository.
3. **Its sources**: `sources/<id>/` and `kept/<id>/` in the `<project>-kuriko-sources` bucket.
4. **Its rows in Kuriko's database**, in the cloud through the migrate job (as `policy apply` runs):
   its records, deploys, versions, sharing, activity, requests and bug reports, all at once. A row in
   `removed_tools` keeps its name, owner, who archived and removed it, and how much went with it.

Steps 1–3 use your own gcloud sign-in, so your account needs to delete Cloud Run services, Artifact
Registry packages and Storage objects in the project (Owner or Editor has all three). They show in the
project's Cloud Audit Logs as you. If any of them fails, the tool stays archived and nothing is removed
from the database; run it again. If someone restores a tool while this runs, its records stay but its
cloud resources are gone; deploying it again brings it back.

Afterwards the tool is listed under **Removed** in Admin → Tools, and the audit log has a
`remove_tool` entry by you. Its id is never given to another tool, so the audit log stays clear. Its
address waits 90 days before another tool can have it, and only once no unused address is left; the
first time each browser opens the new tool there, Kuriko clears what the old tool stored in it.

Export an archived tool's records first (Admin → Tools → Export records) if anyone may need them:
there's no undo. `kuriko upgrade` never removes tools. Not yet on Managed installs: ask Kuriko.

## destroy

Shows what will be deleted and what stays, asks for the project id (or `--confirm <project-id>`), then:

1. Turns off deletion protection with one targeted apply, and refuses if that apply would change anything else (config and cloud have drifted: apply first).
2. Deletes tool services (Cloud Run services the gateway created, labelled `kuriko-tool`), which Terraform doesn't know about.
3. Releases the KMS key from Terraform: GCP never deletes keys. A reinstall in the same project reuses it.
4. `terraform destroy`.

Kept, by design: the KMS key, the security team's own secrets (IdP client secret, data source credentials), the Terraform state bucket, the project and its APIs. Outside the cloud: the IdP app, groups, and (Google Workspace) the Groups Reader assignment, which points at the deleted `kuriko-web` account.

## Releases

`npm run build -w @kuriko/cli` bundles `apps/cli/dist` (one minified `kuriko.mjs`, the module, LICENSE),
published as the `kuriko` package. Pushing tag `vX.Y.Z` (matching `apps/cli/package.json`) runs
`.github/workflows/release.yml`: tests, the three images to Kuriko's Artifact Registry (served to installs by
Kuriko's registry), then the CLI *staged* on npm (trusted publishing, no token), then a GitHub release. The CLI goes live when a
maintainer on the npm org's team approves it with 2FA (npmjs.com, or `npm stage approve <id>`), so CI
alone can't ship a version to customers. A release install's first run asks for an access key (above); it's checked against
`registry.kuriko.dev`, stored in Secret Manager (`kuriko-release-token`, readable only by Artifact Registry's
service account) and re-checked on every upgrade. `KURIKO_REGISTRY_HOST` points a run at another registry
(for testing a registry). Upgrades never go backwards; moving between a development build and a release is allowed but
called out.
