variable "allowed_origins" {
  description = <<-EOT
    Explicit browser origins permitted by API Gateway CORS. Must NOT be left
    unset/default; the api-gateway module defaults to ["*"], which fails the
    Todone authorization boundary (see docs/architecture/system-context.md).
    Include local development origins and the production Todone origin only.
  EOT
  type        = list(string)

  validation {
    condition     = length(var.allowed_origins) > 0 && !contains(var.allowed_origins, "*")
    error_message = "allowed_origins must be a non-empty list of explicit origins, not \"*\"."
  }

  validation {
    condition = length([
      for origin in var.allowed_origins : origin if startswith(origin, "https://")
    ]) == 1
    error_message = "allowed_origins must include exactly one HTTPS production PWA origin."
  }
}

variable "lambda_artifacts" {
  description = "Release-supplied S3 key and base64 SHA-256 for every deployable Lambda artifact."
  type = map(object({
    s3_key           = string
    source_code_hash = string
  }))

  validation {
    condition = alltrue([
      for name in ["session", "current-membership", "create-household", "profile", "family-directory", "create-child", "reset-child-password", "create-parent", "activate-parent", "pending-parent-actions", "recovery-email", "remove-child", "todos", "pre-signup", "recurrence"] :
      contains(keys(var.lambda_artifacts), name)
    ])
    error_message = "lambda_artifacts must include every deployable Lambda."
  }
}

variable "registration_gate_password_hash" {
  description = "Lower-case hexadecimal SHA-256 of the reusable registration gate password. Never output or log this value."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[a-f0-9]{64}$", var.registration_gate_password_hash))
    error_message = "registration_gate_password_hash must be a lower-case SHA-256 hex digest."
  }
}

variable "domain_name" {
  description = "Production custom hostname for the PWA. Leave empty to serve only at the default CloudFront hostname."
  type        = string
  default     = ""

  validation {
    condition     = var.domain_name == "" || can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", var.domain_name))
    error_message = "domain_name must be an empty string or a bare hostname such as todone.joewegner.com."
  }
}

variable "enable_custom_domain" {
  description = "Enable the CloudFront custom-domain alias only after external DNS validation makes the account-owned ACM certificate ISSUED."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_custom_domain || var.domain_name != ""
    error_message = "domain_name is required when enable_custom_domain is true."
  }
}
