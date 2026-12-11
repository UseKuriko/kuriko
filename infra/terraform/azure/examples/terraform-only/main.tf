# Kuriko in your own Azure subscription, applied from your own repo and pipeline: no `kuriko install`.
# Copy this folder into your repo, fill in the variables, and apply it the way you apply the rest of
# your infrastructure. Nothing secret goes in this file or in Terraform state.
#
# Two versions have to match: the `?ref=` below (the module) and `kuriko_version` (the images). Both
# are the release you run, e.g. v0.18.0 and 0.18.0. Upgrading means changing both: see "Upgrading" in
# the guide (the migrate job moves first, with migrate_version).

terraform {
  required_version = ">= 1.11" # the module uses write-only attributes and ephemeral values
  backend "azurerm" {
    resource_group_name  = "acme-terraform-state" # your own state storage
    storage_account_name = "acmetfstate"
    container_name       = "tfstate"
    key                  = "kuriko.tfstate"
    use_azuread_auth     = true
  }
}

variable "subscription_id" { type = string }
variable "key_vault_id" { type = string }   # Kuriko's vault: RBAC permissions, purge protection on
variable "kuriko_version" { type = string } # a Kuriko release, e.g. "0.18.0"
variable "tenant_id" { type = string }      # your Entra tenant
variable "idp_client_id" { type = string }  # the sign-in app you registered
variable "idp_domain" { type = string }     # your company's email domain, e.g. "acme.com"
variable "migrate_version" {                # only while upgrading: the new release, ahead of kuriko_version
  type    = string
  default = null
}
variable "db_password" { # from `kuriko secrets`: it prints how to set this
  type      = string
  sensitive = true
  ephemeral = true # never reaches state or the plan
  default   = null
}

module "kuriko" {
  source = "github.com/UseKuriko/kuriko//infra/terraform/azure?ref=v0.18.0"

  subscription_id           = var.subscription_id
  name                      = "acme" # short (3-11 lowercase letters and digits): names registries, storage and the database server
  resource_group_name       = "kuriko"
  tools_resource_group_name = "kuriko-tools" # tools only: the gateway can change what's in it
  key_vault_id              = var.key_vault_id
  db_password               = var.db_password

  release = {
    version         = var.kuriko_version
    migrate_version = var.migrate_version
  }
  idp = {
    issuer    = "https://login.microsoftonline.com/${var.tenant_id}/v2.0"
    client_id = var.idp_client_id
    domain    = var.idp_domain
  }

  tool_address_count  = 200 # spare web addresses for new tools
  data_source_secrets = []  # the secrets your policy.yaml names for data sources, e.g. [{ name = "hubspot-token" }]
}

output "web_url" { value = module.kuriko.web_url }
output "mcp_url" { value = module.kuriko.mcp_url }
output "idp_redirect_uri" { value = module.kuriko.idp_redirect_uri } # give this to your sign-in app
output "tool_pull_token" { value = module.kuriko.tool_pull_token }   # for the one-off step after the first apply
