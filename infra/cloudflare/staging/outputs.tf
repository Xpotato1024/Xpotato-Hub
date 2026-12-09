output "staging_access_audience" {
  description = "Access application audience to set as ACCESS_AUDIENCE in the staging Worker."
  value       = one(cloudflare_zero_trust_access_application.review[*].aud)
}

output "staging_d1_database_id" {
  description = "D1 database ID for a separate Wrangler staging binding, if enabled."
  value       = one(cloudflare_d1_database.staging[*].id)
}
