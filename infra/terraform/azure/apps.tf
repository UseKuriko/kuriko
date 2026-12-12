# Kuriko's own apps: the web app, the migrate job and the gateway, and the images they run.
#
# Who can do what, beyond main.tf:
#   kuriko-web        reads its own database URL, the auth secret and the sign-in client secret.
#   kuriko-migrate    reads the owner's database URL (it owns the schema) and makes the web app's and
#                     gateway's database roles from their URLs; reads its own runs, to record who
#                     started a policy apply.
#   kuriko-gateway    reads its own database URL.
#   All three pull Kuriko's images from Kuriko's own registry, which only this Terraform writes to.

locals {
  # Container Apps' addresses, known once the environment exists (the apps name each other).
  web_url     = "https://kuriko-web.${azurerm_container_app_environment.kuriko.default_domain}"
  gateway_url = "https://kuriko-gateway.${azurerm_container_app_environment.kuriko.default_domain}"
  issuer      = "${local.web_url}/api/auth"
  mcp_url     = "${local.gateway_url}/mcp"
  vault_url   = trimsuffix(data.azurerm_key_vault.kuriko.vault_uri, "/")

  # The tags images are copied under: the migrate job can run a newer release than the apps (README, upgrading).
  release_images = {
    gateway       = var.release.version
    web           = var.release.version
    "web-migrate" = coalesce(var.release.migrate_version, var.release.version)
    doorman       = var.release.version
  }
  image = { for k, v in local.release_images : k => "${azurerm_container_registry.kuriko.login_server}/kuriko/${k}:${v}" }
}

# ---------------------------------------------------------------- Kuriko's images

# Kuriko's own images only. Tools' builds push to the tools' registry, never here, so a build can't
# replace Kuriko.
resource "azurerm_container_registry" "kuriko" {
  name                = local.images_registry
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  sku                 = "Basic"
  admin_enabled       = false
  tags                = local.tags
}

# The install's access key to Kuriko's registry, read from the vault for this apply only: it goes
# straight into the copy below and is never in state or the plan.
ephemeral "azurerm_key_vault_secret" "release_token" {
  count        = var.release.token_secret_name == null ? 0 : 1
  name         = var.release.token_secret_name
  key_vault_id = var.key_vault_id
}

# Each release image, copied in from Kuriko's registry. A new version copies again.
resource "azapi_resource_action" "release_images" {
  for_each    = local.release_images
  type        = "Microsoft.ContainerRegistry/registries@2023-07-01"
  resource_id = azurerm_container_registry.kuriko.id
  action      = "importImage"
  body = {
    source     = { registryUri = var.release.registry, sourceImage = "${var.release.repository}/${each.key}:${each.value}" }
    targetTags = ["kuriko/${each.key}:${each.value}"]
    mode       = "Force"
  }
  sensitive_body = var.release.token_secret_name == null ? null : {
    source = { credentials = { username = var.release.username, password = ephemeral.azurerm_key_vault_secret.release_token[0].value } }
  }
}

# The doorman goes in the tools' registry too: tools' apps can only pull from there (main.tf).
resource "azapi_resource_action" "doorman_image" {
  type        = "Microsoft.ContainerRegistry/registries@2023-07-01"
  resource_id = azurerm_container_registry.tools.id
  action      = "importImage"
  body = {
    source     = { resourceId = azurerm_container_registry.kuriko.id, sourceImage = "kuriko/doorman:${var.release.version}" }
    targetTags = ["kuriko/doorman:${var.release.version}"]
    mode       = "Force"
  }
  depends_on = [azapi_resource_action.release_images]
}

# ---------------------------------------------------------------- identities and what they read

resource "azurerm_user_assigned_identity" "web" {
  name                = "kuriko-web"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  tags                = local.tags
}

resource "azurerm_user_assigned_identity" "migrate" {
  name                = "kuriko-migrate"
  resource_group_name = data.azurerm_resource_group.kuriko.name
  location            = local.location
  tags                = local.tags
}

locals {
  identities = {
    web     = azurerm_user_assigned_identity.web
    migrate = azurerm_user_assigned_identity.migrate
    gateway = azurerm_user_assigned_identity.gateway
  }
  # Kuriko's own secrets, made by `kuriko secrets --cloud azure` (and the sign-in app's, by you) before
  # the first apply. Terraform never reads them: each app reads its own, as a Key Vault reference.
  kuriko_secrets = {
    database_url         = "kuriko-database-url" # the owner's: the migrate job only
    auth_secret          = "kuriko-auth-secret"
    web_database_url     = "kuriko-web-database-url"
    gateway_database_url = "kuriko-gateway-database-url"
    idp_client_secret    = var.idp.client_secret_name
  }
  secret_readers = {
    web     = ["web_database_url", "auth_secret", "idp_client_secret"]
    migrate = ["database_url", "auth_secret", "idp_client_secret", "web_database_url", "gateway_database_url"]
    gateway = ["gateway_database_url"]
  }
}

# Each secret granted on its own, never the whole vault.
resource "azurerm_role_assignment" "kuriko_secrets" {
  for_each             = toset(flatten([for who, secrets in local.secret_readers : [for s in secrets : "${who}/${s}"]]))
  scope                = "${var.key_vault_id}/secrets/${local.kuriko_secrets[split("/", each.key)[1]]}"
  role_definition_name = "Key Vault Secrets User"
  principal_id         = local.identities[split("/", each.key)[0]].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "pulls_kuriko_images" {
  for_each             = local.identities
  scope                = azurerm_container_registry.kuriko.id
  role_definition_name = "AcrPull"
  principal_id         = each.value.principal_id
  principal_type       = "ServicePrincipal"
}

# Azure takes a little while to honour a new grant, and an app whose secret or image it can't read
# yet fails to create.
resource "time_sleep" "grants" {
  create_duration = "60s"
  triggers        = { grants = join(",", sort(concat(keys(azurerm_role_assignment.kuriko_secrets), keys(azurerm_role_assignment.pulls_kuriko_images)))) }
  depends_on      = [azurerm_role_assignment.kuriko_secrets, azurerm_role_assignment.pulls_kuriko_images]
}

# ---------------------------------------------------------------- settings

locals {
  # The daily usage report (docs/telemetry.md): only for installs running Kuriko's released images.
  report_env = var.release.report_id == null ? {} : {
    KURIKO_REPORT_URL = "https://${var.release.registry}/api/usage"
    KURIKO_REPORT_ID  = var.release.report_id
  }
  web_env = {
    KURIKO_VERSION          = var.release.version
    BETTER_AUTH_URL         = local.web_url
    KURIKO_IDP_PROVIDER_ID  = "idp"
    KURIKO_IDP_DOMAIN       = var.idp.domain
    KURIKO_IDP_ISSUER       = var.idp.issuer
    KURIKO_IDP_CLIENT_ID    = var.idp.client_id
    KURIKO_IDP_GROUPS_CLAIM = var.idp.groups_claim
    # Groups come with the sign-in. Google Workspace's (looked up instead) need a Google identity,
    # which Kuriko on Azure doesn't have yet: apps/web/src/lib/cloud.ts.
    KURIKO_IDP_GROUPS_SOURCE = "token"
    KURIKO_GATEWAY_RESOURCE  = local.mcp_url
    KURIKO_CLOUD             = "azure"
  }
  # Environment variable => which of Kuriko's secrets.
  web_secrets = {
    DATABASE_URL             = "web_database_url" # its own role (packages/db/src/roles.ts), never the owner's
    BETTER_AUTH_SECRET       = "auth_secret"
    KURIKO_IDP_CLIENT_SECRET = "idp_client_secret"
  }
  migrate_secrets = merge(local.web_secrets, {
    DATABASE_URL                = "database_url" # the owner's: the job migrates and owns the schema
    KURIKO_WEB_DATABASE_URL     = "web_database_url"
    KURIKO_GATEWAY_DATABASE_URL = "gateway_database_url"
  })
  # The data sources' secrets, by address: policy plan and apply check the file's against them.
  data_source_secret_urls = [for s in var.data_source_secrets : "https://${provider::azurerm::parse_resource_id(coalesce(s.key_vault_id, var.key_vault_id))["resource_name"]}.vault.azure.net/secrets/${s.name}"]
  migrate_job_id          = "${data.azurerm_resource_group.kuriko.id}/providers/Microsoft.App/jobs/kuriko-migrate"
}

# ---------------------------------------------------------------- the migrate job

resource "azurerm_container_app_job" "migrate" {
  name                         = "kuriko-migrate"
  resource_group_name          = data.azurerm_resource_group.kuriko.name
  location                     = local.location
  container_app_environment_id = azurerm_container_app_environment.kuriko.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 1800
  replica_retry_limit          = 0
  tags                         = local.tags

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.migrate.id]
  }
  registry {
    server   = azurerm_container_registry.kuriko.login_server
    identity = azurerm_user_assigned_identity.migrate.id
  }
  dynamic "secret" {
    for_each = toset(local.secret_readers.migrate)
    content {
      name                = replace(secret.value, "_", "-")
      key_vault_secret_id = "${local.vault_url}/secrets/${local.kuriko_secrets[secret.value]}"
      identity            = azurerm_user_assigned_identity.migrate.id
    }
  }
  template {
    container {
      name   = "migrate"
      image  = local.image["web-migrate"]
      cpu    = 0.5
      memory = "1Gi"
      dynamic "env" {
        for_each = merge(local.web_env, {
          AZURE_CLIENT_ID            = azurerm_user_assigned_identity.migrate.client_id
          KURIKO_AZURE_JOB           = local.migrate_job_id
          KURIKO_AZURE_KEY_VAULT     = local.vault_url
          KURIKO_DATA_SOURCE_SECRETS = jsonencode(local.data_source_secret_urls)
        })
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = local.migrate_secrets
        content {
          name        = env.key
          secret_name = replace(env.value, "_", "-")
        }
      }
    }
  }
  depends_on = [
    time_sleep.grants,
    azapi_resource_action.release_images,
    azurerm_postgresql_flexible_server_database.kuriko,
    # So the job's list of readable secrets never names one whose grant failed.
    azurerm_role_assignment.gateway_data_sources,
  ]
}

# The job names in the audit log who started a policy apply, as Azure recorded it
# (packages/adapters/azure/src/job-run.ts): when its run started, from the run itself, and who started
# the job then, from the Activity Log. Its own runs: on this one job.
resource "azurerm_role_definition" "run_reader" {
  name        = "Kuriko migrate job reads its own runs (${var.name})"
  scope       = data.azurerm_resource_group.kuriko.id
  description = "Reads a job's executions."
  permissions {
    actions = ["Microsoft.App/jobs/executions/read"]
  }
  assignable_scopes = [data.azurerm_resource_group.kuriko.id]
}

resource "azurerm_role_assignment" "migrate_reads_own_runs" {
  scope              = azurerm_container_app_job.migrate.id
  role_definition_id = azurerm_role_definition.run_reader.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.migrate.principal_id
  principal_type     = "ServicePrincipal"
}

# The Activity Log can only be read for the whole subscription: Azure answers a reader granted on the
# job, or on Kuriko's resource group, with no events at all (tried on a real install). It's records of
# who did what to which resource, never data. This one permission, nothing else.
resource "azurerm_role_definition" "activity_log_reader" {
  name        = "Kuriko migrate job reads the Activity Log (${var.name})"
  scope       = "/subscriptions/${var.subscription_id}"
  description = "Reads Activity Log events, to name who started a policy apply."
  permissions {
    actions = ["Microsoft.Insights/eventtypes/values/read"]
  }
  assignable_scopes = ["/subscriptions/${var.subscription_id}"]
}

resource "azurerm_role_assignment" "migrate_reads_activity_log" {
  scope              = "/subscriptions/${var.subscription_id}"
  role_definition_id = azurerm_role_definition.activity_log_reader.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.migrate.principal_id
  principal_type     = "ServicePrincipal"
}

# ---------------------------------------------------------------- the web app

resource "azurerm_container_app" "web" {
  name                         = "kuriko-web"
  resource_group_name          = data.azurerm_resource_group.kuriko.name
  container_app_environment_id = azurerm_container_app_environment.kuriko.id
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.web.id]
  }
  registry {
    server   = azurerm_container_registry.kuriko.login_server
    identity = azurerm_user_assigned_identity.web.id
  }
  dynamic "secret" {
    for_each = toset(local.secret_readers.web)
    content {
      name                = replace(secret.value, "_", "-")
      key_vault_secret_id = "${local.vault_url}/secrets/${local.kuriko_secrets[secret.value]}"
      identity            = azurerm_user_assigned_identity.web.id
    }
  }
  # Reached from the internet; authenticates every request itself (SSO sessions, OAuth tokens).
  ingress {
    external_enabled = true
    target_port      = 3000
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }
  template {
    min_replicas = 1
    max_replicas = 3
    container {
      name   = "web"
      image  = local.image.web
      cpu    = 0.5
      memory = "1Gi"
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
          name        = env.key
          secret_name = replace(env.value, "_", "-")
        }
      }
    }
  }
  # The migrate job makes kuriko-web's role; install and upgrade run it before kuriko-web serves.
  depends_on = [time_sleep.grants, azapi_resource_action.release_images, azurerm_container_app_job.migrate]
}

# ---------------------------------------------------------------- tool addresses

# Labels on the gateway's app, one per tool's address: the ones kuriko install keeps
# (tool_address_tags) and any this module makes (tool_address_count). Made ones come from one random
# seed, made once, so raising the count gives addresses already known when planning: the gateway's
# revision is named from them, and the step that switches old revisions off needs its name then.
resource "random_id" "tool_address_seed" {
  byte_length = 16
}

locals {
  tool_address_tags = distinct(concat(var.tool_address_tags, [for i in range(var.tool_address_count) : "t-${substr(sha256("${random_id.tool_address_seed.hex}/${i}"), 0, 8)}"]))
}

check "tool_addresses" {
  assert {
    condition     = length(local.tool_address_tags) > 0
    error_message = "No tool addresses: set tool_address_count (200 is a good start). Without one, a tool can't be given an address and fails to open."
  }
}

# ---------------------------------------------------------------- the gateway

locals {
  gateway_settings = {
    KURIKO_AZURE_SUBSCRIPTION      = var.subscription_id
    KURIKO_AZURE_RESOURCE_GROUP    = data.azurerm_resource_group.tools.name
    KURIKO_AZURE_LOCATION          = local.location
    KURIKO_AZURE_TOOLS_ENVIRONMENT = azurerm_container_app_environment.tools.name
    KURIKO_AZURE_GATEWAY_SUBNET    = local.gateway_cidr
    KURIKO_AZURE_REGISTRY          = azurerm_container_registry.tools.name
    KURIKO_AZURE_STORAGE_ACCOUNT   = azurerm_storage_account.sources.name
    KURIKO_AZURE_SOURCES_CONTAINER = azurerm_storage_container.sources.name
    KURIKO_AZURE_KEY_VAULT         = local.vault_url
    KURIKO_AZURE_USER_TOKENS_KEY   = azurerm_key_vault_key.user_tokens.name
    KURIKO_AZURE_INVOKE_KEY        = azurerm_key_vault_key.tool_invoke.name
    KURIKO_AZURE_PULL_SECRET       = azurerm_key_vault_secret.tool_pull.name
    KURIKO_AZURE_DOORMAN_IMAGE     = "${azurerm_container_registry.tools.login_server}/kuriko/doorman:${var.release.version}"
    # Other vaults that hold data sources' secrets (Kuriko's own is always readable).
    KURIKO_AZURE_DATA_SOURCE_VAULTS = join(",", distinct([for s in var.data_source_secrets : "https://${provider::azurerm::parse_resource_id(s.key_vault_id)["resource_name"]}.vault.azure.net" if s.key_vault_id != null && s.key_vault_id != var.key_vault_id]))
  }
  gateway_env = merge(local.gateway_settings, {
    KURIKO_VERSION           = var.release.version
    PUBLIC_URL               = local.gateway_url
    OIDC_ISSUER              = local.issuer
    OIDC_AUDIENCE            = local.mcp_url
    OIDC_GROUPS_CLAIM        = var.idp.groups_claim
    OIDC_REQUIRE_TYP         = "at+jwt"
    KURIKO_EMAIL_DOMAINS     = var.idp.domain # only the company's own accounts
    KURIKO_CLOUD             = "azure"
    AZURE_CLIENT_ID          = azurerm_user_assigned_identity.gateway.client_id
    KURIKO_TOOL_ADDRESS_TAGS = join(",", local.tool_address_tags)
    KURIKO_WEB_URL           = local.web_url
  })
  # A new revision whenever what it runs changes. Its name is known before it exists, so traffic and
  # tools' addresses can be moved to it by name.
  gateway_revision = "kuriko-gateway--${substr(sha1(jsonencode([local.image.gateway, local.gateway_env])), 0, 8)}"
}

# The gateway runs several revisions only while one replaces another: traffic, and every tool's
# address (a label), is pinned to a named revision, so a new one takes nothing until the step below.
resource "azurerm_container_app" "gateway" {
  name                         = "kuriko-gateway"
  resource_group_name          = data.azurerm_resource_group.kuriko.name
  container_app_environment_id = azurerm_container_app_environment.kuriko.id
  revision_mode                = "Multiple"
  workload_profile_name        = "Consumption"
  tags                         = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.gateway.id]
  }
  registry {
    server   = azurerm_container_registry.kuriko.login_server
    identity = azurerm_user_assigned_identity.gateway.id
  }
  secret {
    name                = "gateway-database-url"
    key_vault_secret_id = "${local.vault_url}/secrets/${local.kuriko_secrets.gateway_database_url}"
    identity            = azurerm_user_assigned_identity.gateway.id
  }
  # Reached from the internet; authenticates every request itself (SSO sessions, OAuth tokens).
  ingress {
    external_enabled = true
    target_port      = 3939
    # Only for the first apply: from then on the step below owns traffic.
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }
  template {
    revision_suffix = split("--", local.gateway_revision)[1]
    min_replicas    = 1
    max_replicas    = 3
    container {
      name   = "gateway"
      image  = local.image.gateway
      cpu    = 0.5
      memory = "1Gi"
      dynamic "env" {
        for_each = local.gateway_env
        content {
          name  = env.key
          value = env.value
        }
      }
      env {
        name        = "DATABASE_URL" # its own role, never the owner's (packages/db/src/roles.ts)
        secret_name = "gateway-database-url"
      }
    }
  }
  lifecycle {
    ignore_changes = [ingress[0].traffic_weight]
  }
  depends_on = [
    time_sleep.grants,
    azapi_resource_action.release_images,
    azapi_resource_action.doorman_image,
    # The migrate job makes the gateway's role; install and upgrade run it before the gateway serves.
    azurerm_container_app_job.migrate,
  ]
}

# Once the new revision is running (creating it waits for that): all traffic and every tool's address
# to it. Labels are only ever added: removing one would take a tool's address away.
resource "azapi_update_resource" "gateway_traffic" {
  type        = "Microsoft.App/containerApps@2025-01-01"
  resource_id = azurerm_container_app.gateway.id
  body = {
    properties = {
      configuration = {
        ingress = {
          traffic = concat(
            [{ revisionName = local.gateway_revision, weight = 100 }],
            [for t in local.tool_address_tags : { revisionName = local.gateway_revision, weight = 0, label = t }],
          )
        }
      }
    }
  }
}

# The revisions the gateway's traffic names now, read at plan time (none on the first apply). Once
# everything has moved, each but the new one is switched off, so one revision runs.
data "azapi_resource_list" "kuriko_apps" {
  type                   = "Microsoft.App/containerApps@2025-01-01"
  parent_id              = data.azurerm_resource_group.kuriko.id
  response_export_values = { apps = "value[].{name: name, traffic: properties.configuration.ingress.traffic[].revisionName}" }
}

locals {
  gateway_now      = [for a in data.azapi_resource_list.kuriko_apps.output.apps : a if a.name == "kuriko-gateway"]
  gateway_previous = toset([for r in try(local.gateway_now[0].traffic, []) : r if r != local.gateway_revision])
}

# Azure takes a little while to route by the new traffic: switching the old revision off at once loses
# a request or two (seen on a real install). Two minutes lost none.
resource "time_sleep" "gateway_settle" {
  create_duration = "120s"
  triggers        = { revision = local.gateway_revision }
  depends_on      = [azapi_update_resource.gateway_traffic]
}

resource "azapi_resource_action" "gateway_deactivate_previous" {
  for_each    = local.gateway_previous
  type        = "Microsoft.App/containerApps/revisions@2025-01-01"
  resource_id = "${azurerm_container_app.gateway.id}/revisions/${each.key}"
  action      = "deactivate"
  method      = "POST"
  depends_on  = [time_sleep.gateway_settle]
}
