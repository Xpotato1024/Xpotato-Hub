variable "enable_staging_access" {
  description = "Manage Access for the single existing staging review Worker."
  type        = bool
  default     = false
  nullable    = false
}

variable "create_staging_d1" {
  description = "Create the optional Xpotato Hub staging D1 database."
  type        = bool
  default     = false
  nullable    = false
}

variable "account_id" {
  description = "Cloudflare account ID dedicated to the staging resources."
  type        = string
  default     = null

  validation {
    condition     = var.account_id == null || can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare account ID."
  }
}

variable "staging_worker_id" {
  description = "Cloudflare Worker ID for the existing staging-only review Worker."
  type        = string
  default     = null

  validation {
    condition     = var.staging_worker_id == null || can(regex("^[0-9a-f]{32}$", var.staging_worker_id))
    error_message = "staging_worker_id must be a 32-character lowercase hexadecimal Worker ID."
  }
}

variable "staging_worker_verified" {
  description = "Operator confirmation that the ID belongs to an existing staging-only Worker in account_id with preview URLs disabled."
  type        = bool
  default     = false
  nullable    = false
}

variable "operator_email" {
  description = "Single owner email admitted by the staging Access policy."
  type        = string
  default     = null

  validation {
    condition     = var.operator_email == null || can(regex("^[A-Za-z0-9.!#$%&'+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$", var.operator_email))
    error_message = "operator_email must be one email address without whitespace or wildcards."
  }
}

variable "staging_idp_id" {
  description = "ID of the one existing identity provider approved for staging Access."
  type        = string
  default     = null

  validation {
    condition     = var.staging_idp_id == null || can(regex("^([0-9a-f]{32}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$", var.staging_idp_id))
    error_message = "staging_idp_id must be a lowercase hexadecimal ID or UUID."
  }
}

variable "enable_staging_runner_access" {
  description = "Manage path-scoped service-token Access on the existing staging review Worker."
  type        = bool
  default     = false
  nullable    = false
}

variable "staging_runner_host" {
  description = "Dedicated staging hostname already mapped to staging_worker_id, without a scheme, port, or path."
  type        = string
  default     = null

  validation {
    condition = var.staging_runner_host == null ? true : (
      length(var.staging_runner_host) <= 253 &&
      can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.staging_runner_host)) &&
      !can(regex("(^|\\.)workers\\.dev$", var.staging_runner_host))
    )
    error_message = "staging_runner_host must be a lowercase DNS hostname with a dot, outside workers.dev, without wildcards or URL components."
  }
}

variable "staging_runner_host_verified" {
  description = "Operator attestation that staging_runner_host is dedicated to staging and already mapped to staging_worker_id in account_id."
  type        = bool
  default     = false
  nullable    = false
}

variable "staging_runner_token_id" {
  description = "Lowercase UUID of the one existing service token explicitly approved for the staging Runner."
  type        = string
  default     = null

  validation {
    condition     = var.staging_runner_token_id == null || can(regex("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", var.staging_runner_token_id))
    error_message = "staging_runner_token_id must be one lowercase UUID for an existing staging Runner service token."
  }
}
