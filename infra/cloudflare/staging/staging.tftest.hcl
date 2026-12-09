mock_provider "cloudflare" {}

run "defaults_create_nothing" {
  command = plan

  assert {
    condition = (
      length(cloudflare_zero_trust_access_application.review) == 0 &&
      length(cloudflare_d1_database.staging) == 0 &&
      output.staging_access_audience == null &&
      output.staging_d1_database_id == null
    )
    error_message = "Defaults must create no Access application or D1 database."
  }
}

run "owner_only_worker_and_staging_d1" {
  command = plan

  variables {
    enable_staging_access   = true
    create_staging_d1       = true
    account_id              = "00000000000000000000000000000001"
    staging_worker_id       = "00000000000000000000000000000002"
    staging_worker_verified = true
    operator_email          = "owner@example.invalid"
    staging_idp_id          = "00000000000000000000000000000003"
  }

  assert {
    condition = (
      length(cloudflare_zero_trust_access_application.review) == 1 &&
      cloudflare_zero_trust_access_application.review[0].account_id == var.account_id &&
      cloudflare_zero_trust_access_application.review[0].type == "self_hosted" &&
      one(cloudflare_zero_trust_access_application.review[0].destinations).type == "worker" &&
      one(cloudflare_zero_trust_access_application.review[0].destinations).worker_id == var.staging_worker_id &&
      one(cloudflare_zero_trust_access_application.review[0].allowed_idps) == var.staging_idp_id
    )
    error_message = "Access must target exactly one Worker and one IdP in the explicit staging account."
  }

  assert {
    condition = (
      one(cloudflare_zero_trust_access_application.review[0].policies).decision == "allow" &&
      one(cloudflare_zero_trust_access_application.review[0].policies).name == "Hub staging owner" &&
      one(cloudflare_zero_trust_access_application.review[0].policies).precedence == 1 &&
      one(one(cloudflare_zero_trust_access_application.review[0].policies).include).email.email == var.operator_email &&
      cloudflare_zero_trust_access_application.review[0].session_duration == "1h" &&
      !cloudflare_zero_trust_access_application.review[0].options_preflight_bypass &&
      !cloudflare_zero_trust_access_application.review[0].app_launcher_visible
    )
    error_message = "Access must have one owner-only policy, a one-hour session, and no preflight bypass or launcher entry."
  }

  assert {
    condition = (
      length(cloudflare_d1_database.staging) == 1 &&
      cloudflare_d1_database.staging[0].account_id == var.account_id &&
      cloudflare_d1_database.staging[0].name == "xpotato-hub-staging"
    )
    error_message = "D1 must create exactly one database in the explicit staging account."
  }
}

run "access_requires_explicit_identity_values" {
  command = plan

  variables {
    enable_staging_access   = true
    account_id              = "00000000000000000000000000000001"
    staging_worker_id       = "00000000000000000000000000000002"
    staging_worker_verified = true
  }

  expect_failures = [cloudflare_zero_trust_access_application.review[0]]
}
