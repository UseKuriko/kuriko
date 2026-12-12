# Kuriko on GCP. One project per install.
#
# Who can do what (README "Rules that don't bend", enforced here by IAM):
#   kuriko-gateway  reads data source credentials (only the secrets policy.yaml names, granted one by one), uses the KMS key,
#                   deploys tools as kuriko-tools. The only identity that can touch credentials. Reads the BigQuery
#                   datasets policy.yaml names (granted by whoever manages each dataset: see output gateway_member).
#   kuriko-web      reads only its own secrets (database URL, session secret, IdP client secret).
#   kuriko-tools    nothing. Tools reach data only through the gateway.
#   kuriko-builder  builds tools: reads uploaded sources, writes build logs, pushes to kuriko-tools.
#                   Builds run builders' code, so it can touch nothing else (not Kuriko's own images).

provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_project" "this" {}

locals {
  n = data.google_project.this.number
  # Cloud Run's deterministic URLs, known before the services exist (they reference each other).
  web_url     = "https://kuriko-web-${local.n}.${var.region}.run.app"
  gateway_url = "https://kuriko-gateway-${local.n}.${var.region}.run.app"
  issuer      = "${local.web_url}/api/auth"
  mcp_url     = "${local.gateway_url}/mcp"
  labels      = { managed-by = "kuriko" }
}

resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "sqladmin.googleapis.com",
    "secretmanager.googleapis.com",
    "cloudkms.googleapis.com",
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "cloudidentity.googleapis.com",
    "cloudbuild.googleapis.com",
    "storage.googleapis.com",
    "pubsub.googleapis.com",
    "bigquery.googleapis.com",
    "compute.googleapis.com", # the tools' network, which has no way out
    "dns.googleapis.com",     # and resolves no names
  ])
  service            = each.value
  disable_on_destroy = false
}

# ---------------------------------------------------------------- identities

resource "google_service_account" "gateway" {
  account_id   = "kuriko-gateway"
  display_name = "Kuriko gateway (the only identity that reads credentials)"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "web" {
  account_id   = "kuriko-web"
  display_name = "Kuriko web app (no credential access)"
  depends_on   = [google_project_service.apis]
}

# The migrate job, and the admin tasks it runs (policy apply, person remove): the only identity that
# signs in to the database as its owner. kuriko-web and the gateway each have a role of their own.
resource "google_service_account" "migrate" {
  account_id   = "kuriko-migrate"
  display_name = "Kuriko database migrations and admin tasks (the database owner)"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "builder" {
  account_id   = "kuriko-builder"
  display_name = "Kuriko tool builds (sources in, tool images out)"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "tools" {
  account_id   = "kuriko-tools"
  display_name = "Kuriko tools (no permissions)"
  depends_on   = [google_project_service.apis]
}

# ---------------------------------------------------------------- images

resource "google_artifact_registry_repository" "kuriko" {
  repository_id = "kuriko"
  format        = "DOCKER"
  description   = "Kuriko's own images and the tools built on it"
  labels        = local.labels
  depends_on    = [google_project_service.apis]
}

# Released images, pulled through from Kuriko's private registry with this install's own token.
# Only Artifact Registry's service agent can read the token.
data "google_secret_manager_secret" "release_token" {
  count     = var.release_registry == null ? 0 : 1
  secret_id = var.release_registry.token_secret_name
}

resource "google_secret_manager_secret_iam_member" "registry_reads_release_token" {
  count     = var.release_registry == null ? 0 : 1
  secret_id = data.google_secret_manager_secret.release_token[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:service-${local.n}@gcp-sa-artifactregistry.iam.gserviceaccount.com"
}

resource "google_artifact_registry_repository" "releases" {
  count         = var.release_registry == null ? 0 : 1
  repository_id = "kuriko-releases"
  format        = "DOCKER"
  mode          = "REMOTE_REPOSITORY"
  description   = "Kuriko's released images, pulled through from Kuriko's registry"
  labels        = local.labels
  remote_repository_config {
    description = "Kuriko releases"
    docker_repository {
      custom_repository {
        uri = var.release_registry.upstream
      }
    }
    upstream_credentials {
      username_password_credentials {
        username                = var.release_registry.username
        password_secret_version = "${data.google_secret_manager_secret.release_token[0].id}/versions/${var.release_registry.token_version}"
      }
    }
  }
  depends_on = [google_project_service.apis, google_secret_manager_secret_iam_member.registry_reads_release_token]
}

# ---------------------------------------------------------------- database

resource "google_sql_database_instance" "kuriko" {
  name                = var.db_instance_name
  database_version    = "POSTGRES_17"
  deletion_protection = var.deletion_protection
  settings {
    edition           = "ENTERPRISE"
    tier              = var.db_tier
    availability_type = "ZONAL"
    user_labels       = local.labels
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
    ip_configuration {
      # No authorized networks: the only way in is the Cloud SQL connector, which checks IAM.
      ipv4_enabled = true
      ssl_mode     = "ENCRYPTED_ONLY"
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_sql_database" "kuriko" {
  name     = "kuriko"
  instance = google_sql_database_instance.kuriko.name
  # Goes with the instance. Dropping it first fails while anything is connected.
  deletion_policy = "ABANDON"
}

# The owner's database user. Its password is write-only (never in Terraform state): kuriko install
# and upgrade make it, keep it in Secret Manager (kuriko-database-url), and pass it in for each
# apply. It's only sent to Cloud SQL when db_password_version changes.
resource "google_sql_user" "kuriko" {
  name                = "kuriko"
  instance            = google_sql_database_instance.kuriko.name
  password_wo         = var.db_password
  password_wo_version = var.db_password_version
  # Goes with the instance. Postgres refuses to drop a user that still owns tables.
  deletion_policy = "ABANDON"
}

# ---------------------------------------------------------------- Kuriko's own secrets

# Kuriko's own secrets are made by kuriko install and upgrade (gcloud, values on stdin), never by
# Terraform, so no value passes through Terraform state: state plus the database must not be enough
# to sign in as anyone (security review S17). Terraform reads them by name.
data "google_secret_manager_secret" "database_url" {
  secret_id = "kuriko-database-url"
}

data "google_secret_manager_secret" "auth_secret" {
  secret_id = "kuriko-auth-secret"
}

# Installs from before kept these in state. Forgotten, not destroyed: the secrets stay, and the
# upgrade that drops them puts new values in them and destroys the old versions.
removed {
  from = random_password.db
  lifecycle { destroy = false }
}
removed {
  from = random_password.auth_secret
  lifecycle { destroy = false }
}
removed {
  from = google_secret_manager_secret.database_url
  lifecycle { destroy = false }
}
removed {
  from = google_secret_manager_secret_version.database_url
  lifecycle { destroy = false }
}
removed {
  from = google_secret_manager_secret.auth_secret
  lifecycle { destroy = false }
}
removed {
  from = google_secret_manager_secret_version.auth_secret
  lifecycle { destroy = false }
}

# The gateway's own database role (packages/db/src/roles.ts): it reaches only the tables the gateway
# uses, never kuriko-web's sessions, accounts or signing key. kuriko install and upgrade make the
# password and store this URL with gcloud, so it never passes through Terraform state; the migrate
# job sets the role's password from it.
data "google_secret_manager_secret" "gateway_database_url" {
  secret_id = "kuriko-gateway-database-url"
}

# kuriko-web's own database role, made the same way: it reaches Better Auth's tables and what
# kuriko-web's pages read, never people's connection tokens, the audit log's history or policy.
data "google_secret_manager_secret" "web_database_url" {
  secret_id = "kuriko-web-database-url"
}

# Created by the security team (`gcloud secrets create`), never by Terraform, so the IdP secret
# never passes through Terraform state.
data "google_secret_manager_secret" "idp_client_secret" {
  secret_id = var.idp.client_secret_name
}

# ---------------------------------------------------------------- who reads which secret

# The owner's database URL: the migrate job only. kuriko-web and the gateway have their own (below).
# A resource of its own, not one entry of a for_each with the old services' reads: upgrades apply the
# migrate job and its dependencies first, and the services still running must keep their read until
# the switch, when the reads installs from before 0.12 had (database_url["web"], ["gateway"]) go.
resource "google_secret_manager_secret_iam_member" "migrate_database_url" {
  secret_id = data.google_secret_manager_secret.database_url.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.migrate.member
}

# Installs upgraded by 0.12.0-canary.1 have it under the for_each's key: the same grant, kept as is.
moved {
  from = google_secret_manager_secret_iam_member.database_url["migrate"]
  to   = google_secret_manager_secret_iam_member.migrate_database_url
}

# The gateway's database URL: the gateway, and the migrate job to set the role's password.
resource "google_secret_manager_secret_iam_member" "gateway_database_url" {
  for_each  = { gateway = google_service_account.gateway.member, migrate = google_service_account.migrate.member }
  secret_id = data.google_secret_manager_secret.gateway_database_url.id
  role      = "roles/secretmanager.secretAccessor"
  member    = each.value
}

# kuriko-web's database URL: kuriko-web, and the migrate job to set the role's password.
resource "google_secret_manager_secret_iam_member" "web_database_url" {
  for_each  = { web = google_service_account.web.member, migrate = google_service_account.migrate.member }
  secret_id = data.google_secret_manager_secret.web_database_url.id
  role      = "roles/secretmanager.secretAccessor"
  member    = each.value
}

# The secrets policy.yaml names for data sources: the gateway reads each, and no others (it's the only
# identity that reads company data). Added one by one, never as the secret's whole policy, so a secret's
# other readers are left as they are. Without this list, kuriko policy apply grants them with gcloud.
locals {
  data_source_secrets = {
    for s in toset(var.data_source_secrets) : s => {
      project   = startswith(s, "projects/") ? split("/", s)[1] : var.project_id
      secret_id = startswith(s, "projects/") ? split("/", s)[3] : s
    }
  }
}

resource "google_secret_manager_secret_iam_member" "data_sources" {
  for_each  = local.data_source_secrets
  project   = each.value.project
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.gateway.member
}

# The migrate job runs Better Auth's migrations, so it reads kuriko-web's settings too.
resource "google_secret_manager_secret_iam_member" "migrate_auth_secret" {
  secret_id = data.google_secret_manager_secret.auth_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.migrate.member
}

resource "google_secret_manager_secret_iam_member" "migrate_idp_client_secret" {
  secret_id = data.google_secret_manager_secret.idp_client_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.migrate.member
}

# install's check that Google lets kuriko-web read group membership (Groups Reader) runs in the
# migrate job, as kuriko-web: a short-lived token for kuriko-web's account. Not an escalation: the
# migrate job holds the database owner's access, which is more than kuriko-web has.
resource "google_service_account_iam_member" "migrate_checks_as_web" {
  service_account_id = google_service_account.web.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = google_service_account.migrate.member
}

resource "google_secret_manager_secret_iam_member" "web_auth_secret" {
  secret_id = data.google_secret_manager_secret.auth_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.web.member
}

resource "google_secret_manager_secret_iam_member" "web_idp_client_secret" {
  secret_id = data.google_secret_manager_secret.idp_client_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.web.member
}

# Data source credentials: the gateway can read exactly the secrets the install's policy.yaml names,
# each granted on the secret itself by `kuriko policy apply` (and taken away when the file stops
# naming it). There is deliberately no project-wide secret access here.

resource "google_project_iam_member" "cloudsql_client" {
  for_each = { gateway = google_service_account.gateway.member, web = google_service_account.web.member, migrate = google_service_account.migrate.member }
  project  = var.project_id
  role     = "roles/cloudsql.client"
  member   = each.value
}

# ---------------------------------------------------------------- per-user token encryption

resource "google_kms_key_ring" "kuriko" {
  name       = "kuriko"
  location   = var.region
  depends_on = [google_project_service.apis]
}

resource "google_kms_crypto_key" "user_tokens" {
  name            = "user-tokens"
  key_ring        = google_kms_key_ring.kuriko.id
  rotation_period = "7776000s" # 90 days
  labels          = local.labels
  lifecycle {
    prevent_destroy = true # destroying it makes every stored token unreadable
  }
}

resource "google_kms_crypto_key_iam_member" "gateway" {
  crypto_key_id = google_kms_crypto_key.user_tokens.id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = google_service_account.gateway.member
}

# ---------------------------------------------------------------- the gateway reads BigQuery

# Running a query (a row rule, or a view) is a job in this project, billed here. It reads nothing by
# itself: which datasets the gateway can read is granted on each dataset by whoever manages it.
resource "google_project_iam_member" "gateway_bigquery_jobs" {
  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = google_service_account.gateway.member
}

# ---------------------------------------------------------------- the gateway runs tools

# Exactly what the gateway does with Cloud Run (packages/adapters/gcp/src/runtime.ts): read, make and
# deploy tool services, follow their revisions and Cloud Run's operations, and call them. Nothing on
# jobs, so it can never run kuriko-migrate (the database owner), and nothing that deletes. Changing
# any service also needs acting as its service account, and the gateway may act only as kuriko-tools,
# so it can't redeploy kuriko-web or itself either. A plain list rather than an IAM condition on
# resource names: the condition S16 first used refused the gateway even a tool's own service on real
# Cloud Run (kuriko-3389, 2026-11-18), and a list depends on no resource-name format.
resource "google_project_iam_custom_role" "gateway_tool_runner" {
  project     = var.project_id
  role_id     = "kurikoToolRunner"
  title       = "Kuriko gateway: runs tools"
  description = "Deploys and calls Kuriko's tool services. No jobs, no deletes; acting as a service's account is granted separately (kuriko-tools only)."
  permissions = [
    "run.services.get",
    "run.services.create",
    "run.services.update",
    "run.revisions.get",
    "run.revisions.list",
    "run.operations.get",
    "run.routes.invoke",
  ]
  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "gateway_tool_runner" {
  project = var.project_id
  role    = google_project_iam_custom_role.gateway_tool_runner.name
  member  = google_service_account.gateway.member
}

# ---------------------------------------------------------------- tools can't send data out

# Every tool's outbound traffic goes into this network (Direct VPC egress, all traffic), and the
# network leads nowhere: no Cloud NAT or router, and every egress denied. So a tool's server can't
# send what it's given anywhere (security review S6). Data reaches tools only through the gateway,
# and leaves only to the person's own browser. Tools have no Kuriko reason to call out: the SDK's
# data calls come from the browser, through the tool's own address.
resource "google_compute_network" "tools" {
  name                    = "kuriko-tools"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

resource "google_compute_subnetwork" "tools" {
  name    = "kuriko-tools"
  region  = var.region
  network = google_compute_network.tools.id
  # Direct VPC egress takes addresses per instance: room for every tool at its most instances.
  ip_cidr_range = "10.200.0.0/18"
  # Not even Google's APIs: tools run as an identity with no roles, and have nothing to call.
  private_ip_google_access = false
}

resource "google_compute_firewall" "tools_no_egress" {
  name               = "kuriko-tools-no-egress"
  network            = google_compute_network.tools.id
  direction          = "EGRESS"
  priority           = 100
  destination_ranges = ["0.0.0.0/0"]
  deny {
    protocol = "all"
  }
}

# Names don't resolve either: otherwise a tool's server could carry data out a little at a time in
# the names it looks up (<data>.attacker.example reaches the attacker's name server through Google's
# resolver), which the firewall can't see. Every lookup from the tools' network goes to an address
# nobody answers at: the subnet's second-to-last, which Google reserves in every subnet, so it's never
# a machine. Tools have no reason to look names up; the probe on kuriko-3389 found they could.
resource "google_dns_policy" "tools_no_dns" {
  name                      = "kuriko-tools-no-dns"
  enable_inbound_forwarding = false
  alternative_name_server_config {
    target_name_servers {
      ipv4_address    = cidrhost(google_compute_subnetwork.tools.ip_cidr_range, -2)
      forwarding_path = "private"
    }
  }
  networks {
    network_url = google_compute_network.tools.id
  }
  depends_on = [google_project_service.apis]
}

# The gateway deploys tool services into that subnet, and nothing else of the network.
resource "google_compute_subnetwork_iam_member" "gateway_uses_tools_subnet" {
  project    = var.project_id
  region     = var.region
  subnetwork = google_compute_subnetwork.tools.name
  role       = "roles/compute.networkUser"
  member     = google_service_account.gateway.member
}

resource "google_service_account_iam_member" "gateway_acts_as_tools" {
  service_account_id = google_service_account.tools.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.gateway.member
}

# ---------------------------------------------------------------- the gateway builds tools

# Tool images only. Kuriko's own images live elsewhere, so a build can't replace them.
resource "google_artifact_registry_repository" "tools" {
  repository_id = "kuriko-tools"
  format        = "DOCKER"
  description   = "Images of the tools people build on Kuriko"
  labels        = local.labels
  depends_on    = [google_project_service.apis]
}

# Uploaded source archives: written once through an upload link under sources/, read by the build.
# Once a source builds, the gateway copies it to kept/ so its owner can read it back to change the
# tool; uploads that never built are deleted after a few days.
resource "google_storage_bucket" "sources" {
  name                        = "${var.project_id}-kuriko-sources"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
  labels                      = local.labels
  lifecycle_rule {
    condition {
      age            = 3
      matches_prefix = ["sources/"]
    }
    action {
      type = "Delete"
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket" "build_logs" {
  name                        = "${var.project_id}-kuriko-build-logs"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
  labels                      = local.labels
  lifecycle_rule {
    condition {
      age = 30
    }
    action {
      type = "Delete"
    }
  }
  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket_iam_member" "builder_reads_sources" {
  for_each = toset(["roles/storage.objectViewer", "roles/storage.legacyBucketReader"])
  bucket   = google_storage_bucket.sources.name
  role     = each.value
  member   = google_service_account.builder.member
}

resource "google_storage_bucket_iam_member" "builder_writes_logs" {
  for_each = toset(["roles/storage.objectAdmin", "roles/storage.legacyBucketReader"])
  bucket   = google_storage_bucket.build_logs.name
  role     = each.value
  member   = google_service_account.builder.member
}

resource "google_artifact_registry_repository_iam_member" "builder_pushes_tools" {
  repository = google_artifact_registry_repository.tools.name
  location   = var.region
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.builder.member
}

# Cloud Run checks that whoever deploys an image can read it.
resource "google_artifact_registry_repository_iam_member" "gateway_reads_tools" {
  repository = google_artifact_registry_repository.tools.name
  location   = var.region
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.gateway.member
}

# The gateway opens upload links, starts builds as kuriko-builder, and reads their logs.
resource "google_storage_bucket_iam_member" "gateway_sources" {
  bucket = google_storage_bucket.sources.name
  role   = "roles/storage.objectAdmin"
  member = google_service_account.gateway.member
}

resource "google_storage_bucket_iam_member" "gateway_reads_logs" {
  bucket = google_storage_bucket.build_logs.name
  role   = "roles/storage.objectViewer"
  member = google_service_account.gateway.member
}

resource "google_project_iam_member" "gateway_builds" {
  project = var.project_id
  role    = "roles/cloudbuild.builds.editor"
  member  = google_service_account.gateway.member
}

resource "google_service_account_iam_member" "gateway_acts_as_builder" {
  service_account_id = google_service_account.builder.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.gateway.member
}

# ---------------------------------------------------------------- deploys finish on their own

# Google tells the gateway when an upload lands and when a build changes state, so a deploy goes
# from upload to preview without anyone checking on it. Pushes are signed as kuriko-events, which
# can do nothing else; the gateway accepts only tokens for that identity.
resource "google_service_account" "events" {
  account_id   = "kuriko-events"
  display_name = "Kuriko deploy events (signs Pub/Sub pushes to the gateway)"
  depends_on   = [google_project_service.apis]
}

resource "google_service_account_iam_member" "pubsub_signs_as_events" {
  service_account_id = google_service_account.events.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:service-${local.n}@gcp-sa-pubsub.iam.gserviceaccount.com"
  depends_on         = [google_project_service.apis]
}

# Cloud Build publishes every build's status changes to a topic with exactly this name.
resource "google_pubsub_topic" "cloud_builds" {
  name       = "cloud-builds"
  labels     = local.labels
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_topic" "sources" {
  name       = "kuriko-sources"
  labels     = local.labels
  depends_on = [google_project_service.apis]
}

data "google_storage_project_service_account" "gcs" {}

resource "google_pubsub_topic_iam_member" "gcs_publishes_sources" {
  topic  = google_pubsub_topic.sources.id
  role   = "roles/pubsub.publisher"
  member = "serviceAccount:${data.google_storage_project_service_account.gcs.email_address}"
}

resource "google_storage_notification" "sources" {
  bucket         = google_storage_bucket.sources.name
  topic          = google_pubsub_topic.sources.id
  payload_format = "JSON_API_V1"
  event_types    = ["OBJECT_FINALIZE"]
  # Copies the gateway keeps under kept/ send events too; they match no deploy, so /hooks/source
  # ignores them. (Limiting this to sources/ would replace the notification, which upgrades refuse.)
  depends_on = [google_pubsub_topic_iam_member.gcs_publishes_sources]
}

resource "google_pubsub_subscription" "events" {
  for_each = { "cloud-build" = google_pubsub_topic.cloud_builds.id, source = google_pubsub_topic.sources.id }
  name     = "kuriko-gateway-${each.key}"
  topic    = each.value
  labels   = local.labels
  push_config {
    push_endpoint = "${local.gateway_url}/hooks/${each.key}"
    oidc_token {
      service_account_email = google_service_account.events.email
      audience              = "${local.gateway_url}/hooks"
    }
  }
  ack_deadline_seconds       = 60
  message_retention_duration = "3600s"
  retry_policy {
    minimum_backoff = "5s"
    maximum_backoff = "60s"
  }
  expiration_policy {
    ttl = ""
  }
  depends_on = [google_service_account_iam_member.pubsub_signs_as_events]
}

# ---------------------------------------------------------------- services

locals {
  # The daily usage report (docs/telemetry.md): only for installs running Kuriko's released images.
  # kuriko-web gets an ID that can send reports and nothing else, never the access key.
  report_env = try(var.release_registry.report_id, null) == null ? {} : {
    KURIKO_REPORT_URL = "${var.release_registry.upstream}/api/usage"
    KURIKO_REPORT_ID  = var.release_registry.report_id
  }
  web_env = {
    # Which Kuriko this is, for the admin pages: the web image's tag (a release, or a commit).
    KURIKO_VERSION           = reverse(split(":", var.images.web))[0]
    BETTER_AUTH_URL          = local.web_url
    KURIKO_IDP_PROVIDER_ID   = "idp"
    KURIKO_IDP_DOMAIN        = var.idp.domain
    KURIKO_IDP_ISSUER        = var.idp.issuer
    KURIKO_IDP_CLIENT_ID     = var.idp.client_id
    KURIKO_IDP_GROUPS_CLAIM  = var.idp.groups_claim
    KURIKO_IDP_GROUPS_SOURCE = var.idp.groups_source
    KURIKO_GATEWAY_RESOURCE  = local.mcp_url
    # Where it runs, separate from where people sign in: which cloud's identity reads Workspace groups.
    KURIKO_CLOUD = "gcp"
  }
  web_secrets = {
    # Its own role (packages/db/src/roles.ts), never the owner's.
    DATABASE_URL             = data.google_secret_manager_secret.web_database_url.secret_id
    BETTER_AUTH_SECRET       = data.google_secret_manager_secret.auth_secret.secret_id
    KURIKO_IDP_CLIENT_SECRET = data.google_secret_manager_secret.idp_client_secret.secret_id
  }
}

resource "google_cloud_run_v2_service" "web" {
  name     = "kuriko-web"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"
  # Reached from the internet and authenticates every request itself (SSO sessions, OAuth tokens).
  # Turning off Cloud Run's IAM check works with domain-restricted sharing, unlike an allUsers grant.
  invoker_iam_disabled = true
  deletion_protection  = var.deletion_protection
  labels               = local.labels
  template {
    service_account = google_service_account.web.email
    scaling {
      max_instance_count = 3
    }
    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.kuriko.connection_name]
      }
    }
    containers {
      image = var.images.web
      ports {
        container_port = 3000
      }
      dynamic "env" {
        for_each = merge(local.web_env, local.report_env)
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.web_secrets
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }
    }
  }
  depends_on = [
    google_secret_manager_secret_iam_member.web_database_url,
    google_secret_manager_secret_iam_member.web_auth_secret,
    google_secret_manager_secret_iam_member.web_idp_client_secret,
    google_project_iam_member.cloudsql_client,
    google_artifact_registry_repository.releases,
    # The migrate job makes kuriko-web's role; install and upgrade run it before kuriko-web serves.
    google_cloud_run_v2_job.migrate,
  ]
}

resource "google_cloud_run_v2_job" "migrate" {
  name                = "kuriko-migrate"
  location            = var.region
  deletion_protection = var.deletion_protection
  labels              = local.labels
  template {
    template {
      service_account = google_service_account.migrate.email
      max_retries     = 0
      volumes {
        name = "cloudsql"
        cloud_sql_instance {
          instances = [google_sql_database_instance.kuriko.connection_name]
        }
      }
      containers {
        image = var.images.migrate
        dynamic "env" {
          for_each = local.web_env
          content {
            name  = env.key
            value = env.value
          }
        }
        dynamic "env" {
          # kuriko-web's settings, but the owner's database URL: the job migrates and owns the schema.
          for_each = merge(local.web_secrets, { DATABASE_URL = data.google_secret_manager_secret.database_url.secret_id })
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }
        # The secrets the gateway is let read, by name: policy plan and apply check the file's against it.
        env {
          name  = "KURIKO_DATA_SOURCE_SECRETS"
          value = jsonencode(var.data_source_secrets)
        }
        # Who install's groups check runs as (kuriko-web, which looks groups up at every sign-in).
        env {
          name  = "KURIKO_WEB_SERVICE_ACCOUNT"
          value = google_service_account.web.email
        }
        # kuriko-web's role is made (and its password set) from this.
        env {
          name = "KURIKO_WEB_DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.web_database_url.secret_id
              version = "latest"
            }
          }
        }
        # The gateway's role is made (and its password set) from this; only the job gets it.
        env {
          name = "KURIKO_GATEWAY_DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = data.google_secret_manager_secret.gateway_database_url.secret_id
              version = "latest"
            }
          }
        }
        volume_mounts {
          name       = "cloudsql"
          mount_path = "/cloudsql"
        }
      }
    }
  }
  # What the job needs, not the web service itself: upgrades apply the job alone (with -target, which
  # also applies a target's dependencies) to migrate before the new version serves.
  depends_on = [
    google_secret_manager_secret_iam_member.migrate_database_url,
    google_secret_manager_secret_iam_member.migrate_auth_secret,
    google_secret_manager_secret_iam_member.migrate_idp_client_secret,
    google_secret_manager_secret_iam_member.gateway_database_url,
    google_secret_manager_secret_iam_member.web_database_url,
    google_service_account_iam_member.migrate_checks_as_web,
    google_project_iam_member.cloudsql_client,
    google_sql_user.kuriko,
    google_artifact_registry_repository.releases,
    # So the job's list of readable secrets never names one whose grant failed.
    google_secret_manager_secret_iam_member.data_sources,
  ]
}

# The job reads its own runs, to record in the audit log who Google says started a policy apply.
# That one permission, on this one job.
resource "google_project_iam_custom_role" "run_reader" {
  project     = var.project_id
  role_id     = "kurikoRunReader"
  title       = "Kuriko migrate job: reads its own runs"
  description = "Reads a job execution, which says who started it."
  permissions = ["run.executions.get"]
  depends_on  = [google_project_service.apis]
}

resource "google_cloud_run_v2_job_iam_member" "migrate_reads_own_runs" {
  name     = google_cloud_run_v2_job.migrate.name
  location = google_cloud_run_v2_job.migrate.location
  role     = google_project_iam_custom_role.run_reader.name
  member   = google_service_account.migrate.member
}

# ---------------------------------------------------------------- tool addresses

# The tags the gateway answers at, one per tool: the ones kuriko install keeps (tool_address_tags) and
# any this module makes (tool_address_count). A made one is a random id kept in state, so it's the same
# on every apply and only lowering the count drops it. Same shape either way: t- and 8 hex digits.
resource "random_id" "tool_address" {
  count       = var.tool_address_count
  byte_length = 4
}

locals {
  tool_address_tags = distinct(concat(var.tool_address_tags, [for r in random_id.tool_address : "t-${r.hex}"]))
}

check "tool_addresses" {
  assert {
    condition     = length(local.tool_address_tags) > 0
    error_message = "No tool addresses: set tool_address_count (200 is a good start). Without one, a tool can't be given an address and fails to open."
  }
}

resource "google_cloud_run_v2_service" "gateway" {
  name     = "kuriko-gateway"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"
  # Reached from the internet and authenticates every request itself (SSO sessions, OAuth tokens).
  # Turning off Cloud Run's IAM check works with domain-restricted sharing, unlike an allUsers grant.
  invoker_iam_disabled = true
  deletion_protection  = var.deletion_protection
  labels               = local.labels
  template {
    service_account = google_service_account.gateway.email
    scaling {
      max_instance_count = 3
    }
    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.kuriko.connection_name]
      }
    }
    containers {
      image = var.images.gateway
      ports {
        container_port = 3939
      }
      dynamic "env" {
        for_each = {
          PUBLIC_URL                         = local.gateway_url
          OIDC_ISSUER                        = local.issuer
          OIDC_AUDIENCE                      = local.mcp_url
          OIDC_GROUPS_CLAIM                  = var.idp.groups_claim
          OIDC_REQUIRE_TYP                   = "at+jwt"
          KURIKO_EMAIL_DOMAINS               = var.idp.domain # only the company's own accounts
          KURIKO_CLOUD                       = "gcp"
          KURIKO_GCP_PROJECT                 = var.project_id
          KURIKO_GCP_REGION                  = var.region
          KURIKO_GCP_KMS_KEY                 = google_kms_crypto_key.user_tokens.id
          KURIKO_GCP_TOOL_SERVICE_ACCOUNT    = google_service_account.tools.email
          KURIKO_GCP_BUILDER_SERVICE_ACCOUNT = google_service_account.builder.email
          KURIKO_GCP_SOURCES_BUCKET          = google_storage_bucket.sources.name
          KURIKO_GCP_BUILD_LOGS_BUCKET       = google_storage_bucket.build_logs.name
          KURIKO_GCP_TOOLS_REPOSITORY        = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.tools.repository_id}"
          KURIKO_GCP_TOOLS_SUBNETWORK        = google_compute_subnetwork.tools.id # tools' only way out, which leads nowhere
          KURIKO_TOOL_ADDRESS_TAGS           = join(",", local.tool_address_tags) # the tags below, for the gateway to hand out
          KURIKO_WEB_URL                     = local.web_url
          KURIKO_EVENTS_SERVICE_ACCOUNT      = google_service_account.events.email
        }
        content {
          name  = env.key
          value = env.value
        }
      }
      # Its own role, never the owner's (packages/db/src/roles.ts).
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = data.google_secret_manager_secret.gateway_database_url.secret_id
            version = "latest"
          }
        }
      }
      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }
    }
  }
  # Everyone reaches whatever revision is newest.
  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
  # Each tool's own address: a tag that follows the newest revision too, made here with the operator's
  # rights so the gateway never changes its own service (packages/adapters/gcp/src/addresses.ts). The
  # gateway hands them out from KURIKO_TOOL_ADDRESS_TAGS. Tags only ever get added: removing one would
  # take a tool's address away.
  dynamic "traffic" {
    for_each = local.tool_address_tags
    content {
      type = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
      tag  = traffic.value
    }
  }
  depends_on = [
    google_secret_manager_secret_iam_member.gateway_database_url,
    google_compute_subnetwork_iam_member.gateway_uses_tools_subnet,
    google_project_iam_member.cloudsql_client,
    google_artifact_registry_repository.releases,
    # The migrate job makes the gateway's role; install and upgrade run it before the gateway serves.
    google_cloud_run_v2_job.migrate,
  ]
}
