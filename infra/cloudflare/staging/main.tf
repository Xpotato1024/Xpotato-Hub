resource "cloudflare_zero_trust_access_application" "review" {
  count = var.enable_staging_access ? 1 : 0

  account_id               = var.account_id
  name                     = "Xpotato Hub staging review"
  type                     = "self_hosted"
  allowed_idps             = [var.staging_idp_id]
  session_duration         = "1h"
  options_preflight_bypass = false
  app_launcher_visible     = false

  destinations = [{
    type      = "worker"
    worker_id = var.staging_worker_id
  }]

  policies = [{
    decision   = "allow"
    name       = "Hub staging owner"
    precedence = 1
    include = [{
      email = { email = var.operator_email }
    }]
  }]

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.account_id != null && var.staging_worker_id != null
      error_message = "Staging Access requires explicit account_id and staging_worker_id values."
    }

    precondition {
      condition     = var.staging_worker_verified
      error_message = "Confirm that the Worker already exists, is dedicated to staging, and has preview URLs disabled."
    }

    precondition {
      condition     = var.operator_email != null && var.staging_idp_id != null
      error_message = "Staging Access requires an explicit operator_email and staging_idp_id."
    }
  }
}

resource "cloudflare_d1_database" "staging" {
  count = var.create_staging_d1 ? 1 : 0

  account_id = var.account_id
  name       = "xpotato-hub-staging"

  lifecycle {
    prevent_destroy = true

    precondition {
      condition     = var.account_id != null
      error_message = "Staging D1 requires an explicit account_id."
    }
  }
}
