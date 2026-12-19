# Kuriko on AWS (Terraform)

This module installs Kuriko into your own AWS account: the web app people sign in to, the gateway Claude connects to, the migrate task, the database, and everywhere tools are built and run. It's written to be applied the way you apply the rest of your infrastructure: added to your repo, reviewed in a pull request, applied by your pipeline.

Kuriko's own secrets never pass through it: they're made in Secrets Manager before the first apply, and ECS hands each app its own at start. One value is in Terraform state: the key EventBridge sends the gateway with deploy events, because AWS takes it only as a plain value (see "Deploy events" below). Keep your state private, as you would anyway.

`npx kuriko install` does all of this for you, from your machine, if your names are in Route 53 zones in the account (#282). This page is for applying the module yourself, from your own pipeline.

A few things can't be Terraform, because they need a person (making the access key, registering the sign-in app) or because their values must never pass through Terraform (passwords, the access key). They're the steps under "Before the first apply", done once.

## What it makes, and why

| | |
| --- | --- |
| **Kuriko's network** (`network`, `10.40.0.0/16`) | Two private subnets for the apps, the database and the load balancer, and two public ones holding only a NAT gateway: the apps' way out, to your sign-in, your data sources and AWS. Nothing in it has a public address. A private DNS zone gives the database a fixed name, `db.<prefix>.internal`, so Kuriko's database URLs can be written before it exists. |
| **The way in** | Two CloudFront distributions, one for the web app and one for the gateway and every tool's address, both reaching one internal load balancer through a CloudFront VPC origin. The load balancer has no public address, and lets in only CloudFront. Each distribution adds a random header value of its own, and the load balancer forwards a request only with the right one, so nothing reaches the gateway except through its own distribution. Its CloudFront Function is the gateway's front door (`packages/adapters/aws/README.md`, "Tools' addresses and the front door"). HTTPS only, with one certificate for every name (made in us-east-1 and checked through your Route 53 zones, or yours: `certificate_arn`). |
| **Kuriko's apps** | ECS Fargate: the web app (port 3000), the gateway (3939) and the migrate task, run by hand. Each has its own role for starting it, which pulls its own image and reads its own secrets only. |
| **The gateway's role** (`<prefix>-gateway`) | The only one of Kuriko's apps that reads credentials: the tools' side (below), the deploy events' key, and each data source secret you list, one by one. The web app runs with no role at all; the migrate task's (`<prefix>-migrate`) only reads CloudTrail's event history, to know who started a policy apply. |
| **The tools' side** (`./tools`) | Where tools are built and run: Lambda Web Functions behind a network connector with no way out (`egress_lockdown`), CodeBuild, the tools' bucket, and the key that seals people's connection tokens. See [`tools/README.md`](tools/README.md) for each, and for exactly what the gateway may do there. |
| **The database** | RDS PostgreSQL 17 (`db.t4g.micro`), private and encrypted, TLS required (the certificate isn't checked: see below), backed up for 7 days. The owner's password is sent write-only: never in state or the plan. Protected from deletion, with a final snapshot (`deletion_protection`). |
| **Kuriko's images** | Kuriko's released images, copied into this install's own ECR by a CodeBuild run that reads your access key from Secrets Manager itself. Terraform starts it and waits, so applying needs the `aws` CLI. |
| **Deploy events** | EventBridge tells the gateway when an upload lands or a tool's build finishes, so a deploy moves on at once. |
| **Logs** | CloudWatch Logs: `/<prefix>/web`, `/gateway`, `/migrate` (90 days), and the tools' and builds' groups. |

About $90 to $100 a month in eu-west-2 when idle: the NAT gateway (about $35 plus data), the load balancer (about $20), two Fargate tasks at 0.5 vCPU and 1 GB (about $30), the database (about $15), and a little for CloudFront, logs and secrets. Tools cost nothing until they run.

## Before the first apply

**You'll need:**

- An AWS account and a region for Kuriko. Whoever applies (a person or your pipeline's role) needs to create everything listed above, IAM roles and policies included: see "What your pipeline's role needs".
- **Three names**: one where people sign in (`kuriko.acme.com`), one Claude connects to (`kuriko-mcp.acme.com`), and **a domain for tools**, each getting `t-<8 hex>.<domain>`. The tools' domain must be a site apart from the other two (`acme-tools.com`, not `tools.acme.com`): a tool's page could otherwise set cookies for your whole company domain. With the names in Route 53 zones, the module makes the certificate and the records; otherwise give `certificate_arn` and add `dns_records` yourself.
- Terraform 1.11 or newer and the `aws` CLI where it runs, and Node 22 or newer for `npx kuriko`. Use the same Kuriko release for the module, the images and `npx kuriko`.

```bash
export AWS_REGION=<region, e.g. eu-west-2>
export PREFIX=kuriko # the module's prefix
export KURIKO=<release, e.g. 0.19.0>
```

### 1. Kuriko's own secrets

The database sign-ins and the web app's auth secret. Values go to Secrets Manager on stdin: never into an argument, a file or Terraform. Running this again never replaces a secret that exists.

```bash
npx kuriko@$KURIKO secrets --cloud aws --region $AWS_REGION --prefix $PREFIX
```

Or with the `aws` CLI alone (`create-secret` refuses a name that exists):

```bash
db=db.$PREFIX.internal
new() { printf '%s' "$2" | aws secretsmanager create-secret --name "$1" --secret-string file:///dev/stdin --tags Key=managed-by,Value=kuriko --query Name --output text; }
new kuriko-database-url         "postgres://kuriko:$(openssl rand -hex 20)@$db:5432/kuriko?sslmode=no-verify"
new kuriko-web-database-url     "postgres://kuriko_web:$(openssl rand -hex 20)@$db:5432/kuriko?sslmode=no-verify"
new kuriko-gateway-database-url "postgres://kuriko_gateway:$(openssl rand -hex 20)@$db:5432/kuriko?sslmode=no-verify"
new kuriko-auth-secret          "$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=\n')"
```

**`sslmode=no-verify`**: connections to the database are encrypted, but Kuriko doesn't check the database's certificate. RDS's certificates come from Amazon's own authority, which Node doesn't trust, and name RDS's own hostname rather than `db.<prefix>.internal`. The database takes connections only from Kuriko's apps, inside Kuriko's private network, so pretending to be it would take someone already inside that network. On Google Cloud and Azure, the certificate is checked.

`kuriko-database-url` is the owner's: the module reads its password once, as an ephemeral value, and sends it to the database. The migrate task makes the web app's and gateway's own roles with the other two. Keep these in your account's default Secrets Manager key: ECS reads them as each app's start role, which isn't given any other key.

### 2. The access key

Kuriko's images come from Kuriko's registry, with a free access key, one per install. Making one opens your browser to sign in; it prints the key once. Put it in Secrets Manager:

```bash
npx kuriko@<release> keys create my-company-prod
printf '%s' 'kuriko_...' | aws secretsmanager create-secret --name kuriko-release-token --secret-string file:///dev/stdin --query Name --output text
```

Only the copy run reads it, each time the release changes: never Terraform.

### 3. The sign-in app

Register an OpenID Connect app for Kuriko in your identity provider (Entra ID, Okta, Google, Cognito): a confidential web app with a client secret, the `openid email profile` scopes, and a groups claim in the ID token (`groups` by default: `idp.groups_claim`). Its redirect URI is:

`https://<domains.web>/api/auth/sso/callback/idp`

If its token, userinfo or key endpoints aren't on the issuer's own host, list their origins in `idp.trusted_origins`: sign-in calls nothing else. Cognito's are on its domain, `https://<domain>.auth.<region>.amazoncognito.com`, and its groups claim is `cognito:groups`.

Store its client secret straight in Secrets Manager, keeping the client ID and issuer URL for the module:

```bash
printf '%s' '<client secret>' | aws secretsmanager create-secret --name kuriko-idp-client-secret --secret-string file:///dev/stdin --query Name --output text
```

## The module

Copy [`examples/terraform-only`](examples/terraform-only/main.tf) into your repo: it's the module with its settings written as variables, the two providers it needs (CloudFront's certificate is made in us-east-1), and a state backend to fill in. Or add the module to your own configuration:

```hcl
module "kuriko" {
  source    = "github.com/UseKuriko/kuriko//infra/terraform/aws?ref=v<release>"
  providers = { aws = aws, aws.us_east_1 = aws.us_east_1 }

  domains = { web = "kuriko.acme.com", gateway = "kuriko-mcp.acme.com", tools = "acme-tools.com" }
  dns     = { zone_id = "<zone for acme.com>", tools_zone_id = "<zone for acme-tools.com>" }

  release = { version = "<release>" } # the same release as ?ref= above
  idp = {
    issuer    = "https://login.microsoftonline.com/<tenant id>/v2.0"
    client_id = "<client id>"
    domain    = "acme.com" # the email domain(s) people sign in with
  }

  data_source_secrets = [] # the secrets your policy.yaml names for data sources
}
```

Then `terraform init && terraform apply`. The first apply takes 15 to 25 minutes, most of it CloudFront and the database.

Other settings: `prefix` (names everything, default `kuriko`), `network`, `egress_lockdown` (keep it on: see the tools' README), `app_count` (2 keeps each app up through the loss of one), `db_instance_class`, `db_password_version` (bump after changing the owner's password in `kuriko-database-url`), `deletion_protection`, `tags`.

## After the first apply

**The database.** Run the migrate task, which makes the database ready and the web app's and gateway's own database roles. This starts it, waits, and exits non-zero with its last log lines if it fails:

```bash
npx kuriko@$KURIKO migrate --cloud aws --region $AWS_REGION --prefix $PREFIX
```

Or with the `aws` CLI alone: `terraform output -raw migrate_command` prints the command, which starts the task and prints its ARN. Wait for it to stop with exit code 0:

```bash
task=$(eval "$(terraform output -raw migrate_command)")
aws ecs wait tasks-stopped --cluster $PREFIX --tasks $task
aws ecs describe-tasks --cluster $PREFIX --tasks $task --query 'tasks[0].containers[0].exitCode'
```

Its log is in `/<prefix>/migrate`. Until it has run, the web app and gateway fail their health checks and ECS keeps starting them again: that's expected, and they settle within a few minutes of it.

Then open `web_url` and sign in, and add `mcp_url` to Claude as a connector.

## Who can do what: policy.yaml

Roles, data sources and who can use them are in `policy.yaml`, kept in your repo. Until it's applied, everyone who signs in is a Viewer with no data sources. Groups are named as your IdP sends them (Cognito: the group's name; Entra: its object ID):

```yaml
roles:
  kuriko-admins: Admin   # your Kuriko admins group
  kuriko-builders: Builder
```

A data source's `secret` is a Secrets Manager secret: by its name for one in the install's own account and region, or by its full ARN for one elsewhere. Each must also be in the module's `data_source_secrets`, applied first; a plan or apply that names one that isn't says what to add. A name with `/` or `.` in it needs its ARN.

Plan, read it, then apply. `apply` shows the plan again and asks first (`--yes` doesn't ask, for a pipeline). Both check that every secret the file names exists and is in the module's `data_source_secrets`, and print the line to add if it isn't:

```bash
npx kuriko@$KURIKO policy plan  --cloud aws --region $AWS_REGION --prefix $PREFIX --file policy.yaml
npx kuriko@$KURIKO policy apply --cloud aws --region $AWS_REGION --prefix $PREFIX --file policy.yaml
```

Without Node, copy [`policy.sh`](examples/terraform-only/policy.sh) into your repo; it needs the `aws` CLI and `jq`, and apply takes the hash the plan printed:

```bash
PREFIX=kuriko ./policy.sh plan
PREFIX=kuriko ./policy.sh apply <plan hash>
```

Both only start a run of the install's migrate task and reads its log. This is that interface, if you'd rather call it your own way:

- **Starting a run:** `aws ecs run-task` with the migrate task's definition (`<prefix>-migrate`), the apps' subnets and security group (the web service's network configuration), and a command override for the container `migrate`: `["node", "scripts/policy.ts", "plan", <file>]` or `["node", "scripts/policy.ts", "apply", <file>, <plan hash>]`. `<file>` is `policy.yaml` in base64, gzipped or not. ECS takes at most 8,192 characters of overrides: about 30 KB of YAML, gzipped.
- **Result:** in the task's log, `/<prefix>/migrate`, stream `migrate/migrate/<task id>`. The changes one per line, then one line starting `KURIKO_RESULT ` followed by JSON: `version` (1), `mode`, `changes` (each with `op` and `description`), and for a plan `hash` and `lastApply`, for an apply `appliedBy`.
- **Failure:** the task exits non-zero, with the reason in its log. That covers an invalid file, a secret that isn't in `data_source_secrets`, an install that changed since the plan, and removing a data source that tools use.
- **Plan** changes nothing. **Apply** needs the hash from a plan and refuses if the install's access changed since. The hash says nothing about the file, so apply the same file you planned.
- **Who applied it:** the audit log records who started the task as CloudTrail recorded it: the ARN of the role session that called `RunTask` (for a person signed in through IAM Identity Center, their sign-in name is its last part). A name the caller gives (`--by=`, which `npx kuriko` sends) is only recorded beside it. The task finds the one `RunTask` that started it, by its own task ARN, so two runs at once can't be mixed up. CloudTrail takes up to fifteen minutes to show a call, usually five: an apply waits for it, up to twenty, and applies nothing if it never shows. Its event history needs no trail. The migrate task's role may read that history (`cloudtrail:LookupEvents`), which AWS can't narrow: who did what in the account and region, never data or secrets.
- **Never put a credential in `policy.yaml`.** The file is kept in the run's command, which anyone who can see the task, or CloudTrail, can read.

## Upgrading

With an install `npx kuriko install` made, `npx kuriko@<new release> upgrade` does these steps for you, and `npx kuriko destroy` removes an install (its tools' functions first, which Terraform doesn't know about).

Release notes say if a release changes the database. In order, and each is its own pipeline run (or a reviewed change):

1. Set `release.migrate_version` (`migrate_version` in the example) to the new release and apply, leaving `release.version` and the `?ref=` as they are. This copies the new images and changes only the migrate task: the running apps are untouched.
2. Run the migrate task as above (`npx kuriko@<new release> migrate --cloud aws …`), and check it exited 0.
3. Change the module's `?ref=` and `release.version` to the new release, remove `migrate_version`, and apply. ECS starts each app's new version beside the old one, moves the load balancer over once it's healthy, then stops the old one.

## Deploy events

S3 sends the tools' bucket's events to EventBridge, and two rules pick out uploads under `sources/` and Kuriko's finished builds. An API destination sends them to the gateway's `/hooks/aws` with `Authorization: Bearer <key>`. The gateway checks the key against `kuriko-events-key` (Secrets Manager), and an event only tells it which deploy to look at again: it reads what happened from S3 and CodeBuild itself. So someone with the key can make the gateway look early, never move a deploy on that shouldn't.

EventBridge's connection keeps the key itself and takes it only as a plain value, never write-only, so the key is in Terraform's state. To rotate it, `terraform apply -replace=module.kuriko.random_password.events_key`: the secret and the connection change in the same apply, and the gateway reads the secret on each call.

## What your pipeline's role needs

The module was tested applied by an account administrator. What it does, so you can give a pipeline less: create and change VPCs, subnets, route tables, NAT and internet gateways, security groups, an Elastic IP and a private Route 53 zone; RDS; ECS; ECR; Elastic Load Balancing; CloudFront (distributions, VPC origins, functions, cache policies); ACM in us-east-1; Route 53 records in your zones; IAM roles and policies (each role named `<prefix>-*`), with `iam:PassRole` for them; S3, CodeBuild, CloudWatch Logs, KMS, Lambda (network connectors), EventBridge (rules, connections, API destinations) and Secrets Manager (`kuriko-events-key`, and reading `kuriko-database-url` and the names of Kuriko's other secrets). It also runs `aws codebuild start-build` and `batch-get-builds` for `<prefix>-image-copy`.

**Usage report.** An install set up this way sends Kuriko no usage report unless `release.report_id` is set. See [what the report sends](../../../docs/telemetry.md).

## Checked on a real install

Applied to a test account in eu-west-2 with domains of its own and a Cognito pool for sign-in, using images built from this module's branch (`release.copy = false`):

- The web app and gateway answer through their own distributions only: the gateway's paths through the web app's name get the web app's 404, and the other way round. Plain HTTP is sent to HTTPS.
- The migrate task makes the schema and the apps' own database roles, over TLS (`sslmode=no-verify`).
- Signing in through Cognito, with the person's groups from its ID token; adding the gateway to Claude Code, signing in, and `whoami` showing the role `policy.yaml` gives that group.
- A pages-only tool and one with its own Node server and Dockerfile: registered, deployed (built and running within the deploy's first wait), opened at their own addresses, published, changed and rolled back.
- Records added and changed from Claude show up in the tool's open page without a reload, and records added there reach Claude.
- Deploy events: EventBridge delivered every upload and finished build to the gateway, with none failed.

- `policy.sh` plan and apply: a plan naming a secret the module doesn't list is refused with the line to add; an apply recorded the person's IAM Identity Center session from CloudTrail (51 seconds after it started); a Postgres data source, its secret named by its name, read through Claude with its masked column masked.
- `npx kuriko secrets`, `migrate` and `policy plan|apply` with `--cloud aws`: secrets left as they were, the migration run and waited for, a plan naming a missing secret and one not in `data_source_secrets` each saying what to do, and an apply recorded as the person's session from CloudTrail.
- `npx kuriko install` from a checkout, as a second install in eu-west-1 signing in through the same Cognito pool as "another OIDC provider" (images pushed by hand: `KURIKO_AWS_DEV_IMAGES`): the questions and plan, the state bucket, Kuriko's secrets and the sign-in app's secret, the Cognito domain found from its discovery document and put in `trusted_origins`, the apply, migrate and the first policy; stopped at the client secret and carried on from its folder. Then `kuriko list`, and `policy apply` in its folder adding a data source (its secret added to `data_source_secrets` in `main.tf` and applied) and taking it away again.

Not checked there: the image copy from Kuriko's registry (`release.copy`), and Okta and Entra ID for real.

## Not done yet

- **One install per account and region.** Kuriko's own secrets have fixed names (`kuriko-database-url` and the rest), so a second install goes in another region or account (#285).
- **Without a NAT gateway.** The NAT gateway is about a third of the idle cost. A setting to run the apps in public subnets with locked-down security groups instead would save it; it isn't there yet (#278).
