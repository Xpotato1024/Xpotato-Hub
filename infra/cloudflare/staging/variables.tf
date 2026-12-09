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
