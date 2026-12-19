# Kuriko in your own Google Cloud, applied from your own repo and pipeline: no `kuriko install`.
# Copy this folder into your repo, fill in the variables, and apply it the way you apply the rest of
# your infrastructure. Nothing secret goes in this file or in Terraform state.
#
# Two versions have to match: the `?ref=` below (the module) and `version_tag` (the images). Both are
# the release you run, e.g. v0.19.0 and 0.19.0. Upgrading means changing both: see "Upgrading" in the guide (the migrate image moves first, with migrate_version_tag).

terraform {
  required_version = ">= 1.11" # the module uses write-only attributes
  backend "gcs" {
    bucket = "acme-terraform-state" # your own state bucket
    prefix = "kuriko"
  }
}

variable "project_id" { type = string }
variable "version_tag" { type = string }           # a Kuriko release, e.g. "0.19.0"
variable "idp_client_id" { type = string }         # the Google OAuth client you made for sign-in
variable "idp_domain" { type = string }            # your company's email domain, e.g. "acme.com"
variable "release_token_version" { type = string } # the version of the kuriko-release-token secret
variable "migrate_version_tag" {                   # only while upgrading: the new release, ahead of version_tag
  type    = string
  default = null
}
variable "db_password" { # from `kuriko secrets`: it prints how to set this
  type      = string
  sensitive = true
  ephemeral = true # never reaches state or the plan
  default   = null
}

locals {
  region = "europe-west2"
  repo   = "${local.region}-docker.pkg.dev/${var.project_id}/kuriko-releases/usekuriko"
}

module "kuriko" {
  source = "github.com/UseKuriko/kuriko//infra/terraform/gcp?ref=v0.19.0"

  project_id  = var.project_id
  region      = local.region
  db_password = var.db_password
  images = {
    gateway = "${local.repo}/gateway:${var.version_tag}"
    web     = "${local.repo}/web:${var.version_tag}"
    migrate = "${local.repo}/web-migrate:${coalesce(var.migrate_version_tag, var.version_tag)}"
  }
  idp = {
    issuer        = "https://accounts.google.com"
    client_id     = var.idp_client_id
    domain        = var.idp_domain
    groups_source = "google-workspace"
  }
  release_registry = {
    upstream      = "https://registry.kuriko.dev"
    username      = "kuriko"
    token_version = var.release_token_version
  }

  tool_address_count  = 200 # spare web addresses for new tools; `kuriko addresses` shows how many are left
  data_source_secrets = []  # the secrets your policy.yaml names for data sources
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri } # give this to your sign-in app
output "gateway_member" { value = module.kuriko.gateway_member }
