variable "create" {
  description = "Create the provider (false = reuse existing_provider_arn)."
  type        = bool
  default     = true
}

variable "existing_provider_arn" {
  description = "Existing GitHub OIDC provider ARN, used when create = false."
  type        = string
  default     = null
}

variable "url" {
  description = "GitHub Actions OIDC issuer URL."
  type        = string
  default     = "https://token.actions.githubusercontent.com"
}

variable "audience" {
  description = "Audience (client ID) GitHub Actions requests via aws-actions/configure-aws-credentials."
  type        = string
  default     = "sts.amazonaws.com"
}
