# Kuriko on GCP (Terraform)

There are two ways to put Kuriko in your own Google Cloud, and they set up the same thing:

- **`npx kuriko install`** asks some questions and does the setup from your machine. See the main [README](../../../README.md).
- **Terraform only** (this page): you add the module to your own repo, fill in its settings, and apply it the way you apply the rest of your infrastructure: reviewed in a pull request, applied by your CI. Nothing changes your cloud except your pipeline.

## Deploy without the installer

A few things can't be Terraform, either because they need a person (signing in to make a key, creating the sign-in app) or because their values must never pass through Terraform (passwords, the access key). Steps 1 to 5 are those, done once by a person. Steps 6 and 7 are your pipeline and a few commands.

**You'll need:**

- A Google Cloud project for this install, with billing. One install per project.
- Terraform 1.11 or newer, and `gcloud` signed in as someone who can create things in that project.
- Node 22.18 or newer, to run the `kuriko` commands (`npx kuriko@<version>`). Use the same version as the module and images below.
- A Google Workspace, if people sign in with Google (this guide does). For Okta, Entra or another OIDC provider, set `issuer`, `client_id` and `domain` for it in the module's `idp` setting and store its secret in step 5; your provider sends people's groups when they sign in.

Set these in your shell for the commands below. The release is the Kuriko version you're installing, for example `0.19.0`:

```bash
export PROJECT=your-project-id
export REGION=europe-west2
export KURIKO=0.19.0
```

### 1. Turn on the APIs Terraform needs to get started

Terraform turns on all the others itself, but it can't turn on the ones it needs to do that:

```bash
gcloud services enable serviceusage.googleapis.com cloudresourcemanager.googleapis.com \
  secretmanager.googleapis.com pubsub.googleapis.com artifactregistry.googleapis.com --project=$PROJECT
```

### 2. Create two Google-managed service accounts

Google only creates these when asked, and the module needs them to exist:

```bash
gcloud beta services identity create --service=pubsub.googleapis.com --project=$PROJECT
gcloud beta services identity create --service=artifactregistry.googleapis.com --project=$PROJECT
```

Wait a minute before the first apply. If the apply fails creating the `kuriko-releases` repository with "an error occurred while retrieving upstream credentials", Google hadn't caught up: run the apply again.

### 3. Make Kuriko's own secrets

```bash
npx kuriko@$KURIKO secrets --project $PROJECT --region $REGION
```

This makes the database sign-ins and the auth secret in the project's Secret Manager, and prints the line that gives Terraform the database password. It never replaces a secret that exists, so it's safe to run again. If you change `db_instance_name` in the module from its default (`kuriko`), pass the same name with `--db-instance`: the secrets name both.

### 4. Make the access key

Kuriko's images come through Kuriko's registry, which needs a free access key, one per install. Making one opens your browser to sign in with GitHub or Google. It prints the key once:

```bash
npx kuriko@$KURIKO keys create my-company-prod
printf '%s' 'kuriko_...' | gcloud secrets create kuriko-release-token --project=$PROJECT --data-file=-
```

The key stays in Secret Manager. Terraform only gets the secret's version number (`release_token_version`), never the key. `kuriko keys` lists your keys and when each was last used, and `kuriko keys revoke` stops one.

### 5. Create the sign-in app, and store its secret

1. Open **APIs & Services, Credentials** in the project in the Google Cloud console and create an **OAuth client ID**, type **Web application**, named Kuriko. If Google asks you to set up the consent screen first, make the audience **Internal** (only people in your company can sign in).
2. Under **Authorized redirect URIs**, add this, using the project's number (`gcloud projects describe $PROJECT --format='value(projectNumber)'`):
   `https://kuriko-web-<project number>.<region>.run.app/api/auth/sso/callback/idp`
   Terraform prints the same address as `idp_redirect_uri`, so you can check it after the first apply.
3. Store the client secret, and keep the client ID for the module's settings:

```bash
printf '%s' "$CLIENT_SECRET" | gcloud secrets create kuriko-idp-client-secret --project=$PROJECT --data-file=-
```

### 6. Apply the module

Copy [`examples/terraform-only`](examples/terraform-only/main.tf) into your repo. It's the module with its settings written as variables. Set:

- `project_id`, `idp_client_id`, `idp_domain` (your email domain), and `release_token_version` (the version of `kuriko-release-token`, `1` for a new secret).
- `version_tag` (the release, for the images) and the `?ref=v...` on the module's `source` (the same release, for the module). **These two must always be the same release.**
- A state backend of your own. State holds no secrets.

Give Terraform the database password with the line step 3 printed. It's read from Secret Manager and sent to the database once; it never reaches state or the plan. A pipeline runs the same line in the step before `terraform apply`:

```bash
export TF_VAR_db_password="$(gcloud secrets versions access latest --secret=kuriko-database-url --project=$PROJECT | sed -E 's|^postgres://[^:]+:([A-Za-z0-9]+)@.*|\1|')"
terraform init && terraform apply
```

The first apply takes around ten minutes. It makes the database, the web app and gateway, the migrate job, the encryption key, the tools' network and 200 spare web addresses for tools (`tool_address_count`).

### 7. Set up the database, groups and policy

1. **Make the database ready.** The web app and gateway can't change the database's structure on purpose, so a command does it:
   ```bash
   npx kuriko@$KURIKO migrate --project $PROJECT --region $REGION
   ```
2. **Let Kuriko see Google Groups.** Google doesn't tell apps which groups someone is in when they sign in, so Kuriko asks Google. A Workspace admin opens https://admin.google.com/ac/roles, picks **Groups Reader**, **Assign service accounts**, and adds `kuriko-web@<project>.iam.gserviceaccount.com`. It can take a few minutes to work.
3. **Decide who runs Kuriko.** Create two Google Groups, one for admins (manage who can use which data, see the audit log) and one for builders (build tools). Everyone else in your domain can sign in and use tools shared with them.
4. **Write `policy.yaml`** and apply it. Keep it in your repo like the rest of your configuration:
   ```yaml
   roles:
     kuriko-admins@acme.com: Admin
     kuriko-builders@acme.com: Builder
   ```

   **With `gcloud`** (Kuriko 0.18.0 or newer). Copy [`policy.sh`](examples/terraform-only/policy.sh) into your repo. Plan, read it, then apply with the hash the plan printed:
   ```bash
   PROJECT=$PROJECT REGION=$REGION ./policy.sh plan
   PROJECT=$PROJECT REGION=$REGION ./policy.sh apply <plan hash>
   ```

   **Or with the `kuriko` command,** which asks before it applies:
   ```bash
   npx kuriko@$KURIKO policy plan  --project $PROJECT --region $REGION --file policy.yaml
   npx kuriko@$KURIKO policy apply --project $PROJECT --region $REGION --file policy.yaml
   ```

Then open `web_url` and sign in. Someone in the admins group is an admin.

## Plan and apply from a pipeline

`policy.sh` only starts a run of the install's `kuriko-migrate` job and reads its logs. This is that interface, if you'd rather call it your own way:

```bash
gcloud run jobs execute kuriko-migrate --project=$PROJECT --region=$REGION --wait \
  --args="scripts/policy.ts,plan,$(gzip -9nc policy.yaml | base64 | tr -d '\n')"
```

- **Arguments:** `scripts/policy.ts,plan,<file>` or `scripts/policy.ts,apply,<file>,<plan hash>`. `<file>` is `policy.yaml` in base64, gzipped or not, at most 100,000 characters.
- **Result:** in the run's logs (Cloud Logging). The changes one per line, then one line starting `KURIKO_RESULT ` followed by JSON: `version` (1), `mode`, `changes` (each with `op` and `description`), and for a plan `hash` and `lastApply`, for an apply `appliedBy`.
- **Failure:** the run fails, so `--wait` exits non-zero, with the reason in its logs. That covers an invalid file, a secret that isn't in `data_source_secrets`, an install that changed since the plan, and removing a data source that tools use.
- **Plan** changes nothing. **Apply** needs the hash from a plan and refuses if the install's access changed since. The hash says nothing about the file, so apply the same file you planned.
- **Secrets:** every secret the file names must be in the module's `data_source_secrets`, applied first. BigQuery datasets aren't checked here; whoever manages a dataset grants the gateway access to it.
- **Who applied it:** the audit log records who Google says started the run: a person's or service account's email, or a federated identity's subject.
- **Never put a credential in `policy.yaml`.** The file is kept in the run's arguments.

## After it's running

**Data sources.** Credentials stay in your Secret Manager, under any name. Name them in `policy.yaml` and in the module's `data_source_secrets`, and apply the module before the policy. Kuriko's gateway can read only the secrets listed there. Planning never changes who can read a secret: if one is missing from the list, `policy.sh plan` fails and `kuriko policy plan --project` warns, and both print the line to add.

**Tool addresses.** Each tool published on Kuriko gets its own web address, and the install keeps a supply of spare ones. `kuriko addresses --project $PROJECT --region $REGION` shows how many are free and warns when they run low; raise `tool_address_count` and apply. Don't lower it: that destroys addresses that tools may be using. If a count is lowered and raised again, the new addresses aren't the old ones; `kuriko addresses` prints a `tool_address_tags` line that gives the lost ones back.

**Upgrading.** Release notes say if a release changes the database. In order, and each is its own pipeline run (or a reviewed change):

1. Set `migrate_version_tag` to the new release and apply, leaving `version_tag` and the `?ref=` as they are. This only changes the migrate job, so the running services are untouched.
2. `npx kuriko@<new release> migrate --project $PROJECT --region $REGION`
3. Change the module's `?ref=` and `version_tag` to the new release, remove `migrate_version_tag`, and apply. The upgrade isn't finished until this step is applied.

**What your pipeline's account needs.** This set of project roles is known to work for applying the module. It isn't proven to be the smallest, and some of the roles are powerful (the account can grant itself anything in the project), so protect the pipeline accordingly:

| For | Role |
| --- | --- |
| Turning on APIs | `roles/serviceusage.serviceUsageAdmin` |
| Cloud Run | `roles/run.admin` |
| Cloud SQL | `roles/cloudsql.admin` |
| Secrets, and who can read them | `roles/secretmanager.admin` |
| Service accounts | `roles/iam.serviceAccountAdmin`, `roles/iam.serviceAccountUser` |
| Project-level access and the custom role | `roles/resourcemanager.projectIamAdmin`, `roles/iam.roleAdmin` |
| Encryption keys | `roles/cloudkms.admin` |
| Images | `roles/artifactregistry.admin` |
| Pub/Sub | `roles/pubsub.admin` |
| Reading a policy plan's or apply's result | `roles/logging.viewer` |
| Buckets | `roles/storage.admin` |
| The tools' network, firewall and DNS | `roles/compute.networkAdmin`, `roles/compute.securityAdmin`, `roles/dns.admin` |

The commands in steps 3 to 7 need the same project and its secrets, so a person or a job with these roles runs them.

**Usage report.** An install set up this way sends Kuriko no usage report. See [what the report sends](../../../docs/telemetry.md).

## About the module

Installs Kuriko into one GCP project: Cloud Run (web, gateway, migrate job), Cloud SQL Postgres 17, Secret Manager, Cloud KMS, Artifact Registry, and three service accounts. The IAM layout is the security model; see the header of `main.tf`.

Before applying, the security team creates the IdP client secret (it never passes through Terraform):

```bash
printf '%s' "$CLIENT_SECRET" | gcloud secrets create kuriko-idp-client-secret --data-file=- --project=$PROJECT
```

Data source credentials go in Secret Manager the same way, under any name (an existing one is fine). The install's `policy.yaml` names them, and `kuriko policy apply` lets the gateway read exactly those secrets, and nothing else (with Terraform only, `data_source_secrets` does that).

Cloud Run URLs are deterministic (`https://kuriko-web-<project number>.<region>.run.app`), so the IdP redirect URI is known before the first apply: `terraform output idp_redirect_uri`.

Works with organizations that enforce domain-restricted sharing: the two public services turn off Cloud Run's invoker check rather than granting `allUsers`.
