variable "project_id" {
  description = "GCP project Kuriko installs into. Kuriko should have the project to itself."
  type        = string
}

variable "region" {
  description = "Region for Cloud Run, Cloud SQL, KMS and Artifact Registry."
  type        = string
  default     = "europe-west2"
}

variable "images" {
  description = "Image references for this Kuriko version (ideally by digest). Pushed to this install's Artifact Registry by `kuriko install`."
  type = object({
    gateway = string
    web     = string
    migrate = string
  })
}

variable "idp" {
  description = <<-EOT
    The company's identity provider (OIDC). The client secret is NOT passed here: the security team
    stores it in Secret Manager as `client_secret_name` before applying.
  EOT
  type = object({
    issuer             = string
    client_id          = string
    client_secret_name = optional(string, "kuriko-idp-client-secret")
    domain             = string # email domain(s) that sign in, comma-separated
    groups_claim       = optional(string, "groups")
    groups_source      = optional(string, "token") # "token", or "google-workspace" (looked up via Cloud Identity)
  })
}

variable "db_tier" {
  description = "Cloud SQL machine tier. The smallest is plenty for a small team."
  type        = string
  default     = "db-f1-micro"
}

variable "deletion_protection" {
  description = "Protect the database and services from `terraform destroy`. Turn off only for throwaway installs."
  type        = bool
  default     = true
}

variable "db_instance_name" {
  description = "Cloud SQL instance name. Fixed once created: changing it replaces the database. A deleted instance's name stays reserved for about a week, so a reinstall picks another (kuriko-1, …)."
  type        = string
  default     = "kuriko"
}

variable "release_registry" {
  description = <<-EOT
    Pull Kuriko's released images from Kuriko's private registry, through a remote repository in this
    project (`kuriko-releases`). The registry token is created by the security team in Secret Manager
    (`token_secret_name`), never passed to Terraform; `token_version` is its version number. Null when
    images are built from source and pushed to the install's own `kuriko` repository (development).
  EOT
  type = object({
    upstream          = string # e.g. https://ghcr.io
    username          = string
    token_secret_name = optional(string, "kuriko-release-token")
    token_version     = string
    # Sends the daily usage report (docs/telemetry.md); can't pull images. Null: no report.
    report_id = optional(string)
  })
  default = null
}

variable "tool_address_tags" {
  description = "Tags on the gateway's service, one per tool's own address (https://<tag>---<gateway host>). kuriko install and upgrade keep a pool of free ones; never remove one a tool has."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for t in var.tool_address_tags : can(regex("^t-[0-9a-f]{8}$", t))]) && length(var.tool_address_tags) == length(distinct(var.tool_address_tags))
    error_message = "Each tool address tag is t- and 8 hex digits, listed once."
  }
}

variable "data_source_secrets" {
  description = "The secrets policy.yaml names for data sources (a Snowflake key, an API token), in Secret Manager. The module lets the gateway read each one, and nothing else, so the grant is part of your Terraform and a later apply can't undo it. A secret in this project is its name (hubspot-token); one in another project is projects/<project>/secrets/<name>, and the identity that applies this needs to be able to change that secret's access. Leave it empty to have kuriko policy apply grant access with gcloud instead (what kuriko install does); use one way or the other, not both, or apply will take away what Terraform added. BigQuery datasets aren't listed here: whoever manages a dataset grants the gateway read access (output gateway_member)."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for s in var.data_source_secrets : can(regex("^([A-Za-z0-9_-]{1,255}|projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/secrets/[A-Za-z0-9_-]{1,255})$", s))])
    error_message = "Each is a secret's name (letters, digits, - and _), or projects/<project>/secrets/<name> for one in another project."
  }
  validation {
    condition     = alltrue([for s in var.data_source_secrets : !can(regex("(?i)^(projects/[^/]+/secrets/)?kuriko-", s))])
    error_message = "Names starting kuriko- are Kuriko's own secrets, which the module reads by name already. Data sources use their own."
  }
}

variable "tool_address_count" {
  description = "How many tool addresses this module makes for you, on top of tool_address_tags. Each tool gets one of its own, so this is how many tools the install can hold at once; a removed tool's address is free again after a waiting period. Raise it, never lower it: the extra addresses stay the same from one apply to the next, but lowering the count drops the last ones, and Terraform can't see whether a tool is using them. Raising it again makes new addresses, not those back; if it was lowered by mistake, kuriko addresses lists the lost ones to put in tool_address_tags. kuriko install keeps its own list in tool_address_tags and leaves this at 0; installing with Terraform only, 200 is the number the installer starts with. Cloud Run allows 2,000 tags per project and region, shared with each tool's previews."
  type        = number
  default     = 0
  validation {
    condition     = var.tool_address_count == floor(var.tool_address_count) && var.tool_address_count >= 0 && var.tool_address_count <= 1000
    error_message = "tool_address_count is a whole number from 0 to 1000."
  }
}

variable "db_password" {
  description = "The owner database user's password, from kuriko-database-url (kuriko install and upgrade pass it in). Write-only: never stored in state, and only sent when db_password_version changes."
  type        = string
  sensitive   = true
  ephemeral   = true
  default     = null
}

variable "db_password_version" {
  description = "Bump to send db_password to Cloud SQL again (a rotation). kuriko install and upgrade keep it."
  type        = number
  default     = 1
}
