variable "account_id" {
  description = "AWS account ID."
  type        = string
}

variable "role_name_prefix" {
  description = "Prefix for every workload role name."
  type        = string
}

variable "permissions_boundary_arn" {
  description = "Permissions boundary attached to every workload role."
  type        = string
}

variable "admin_principal_arn" {
  description = "The single human principal allowed to assume workload roles."
  type        = string
}

variable "human_identity_mode" {
  description = "saml_federated, iam_user or sso; selects the trust conditions applied to the human principal."
  type        = string
}

variable "sso_permission_set_names" {
  description = "sso mode: permission set names whose AWSReservedSSO_<name>_* roles are trusted."
  type        = list(string)
  default     = []
}

variable "github_oidc_provider_arn" {
  description = "GitHub Actions OIDC provider ARN."
  type        = string
}

variable "github_repo" {
  description = "owner/repo allowed to assume roles from refs/heads/main."
  type        = string
}

variable "github_audience" {
  description = "Required aud claim on GitHub OIDC tokens."
  type        = string
  default     = "sts.amazonaws.com"
}

variable "ci_trusted_roles" {
  description = "Role keys (audit, rotation, health, finops) that GitHub Actions may assume."
  type        = set(string)
}

variable "ecs_trusted_roles" {
  description = "Role keys (audit, rotation, health, finops) that ECS tasks in this account may use."
  type        = set(string)
}

variable "log_group_arns" {
  description = "Log group ARNs swamp-health-ro may query with Logs Insights."
  type        = list(string)
}

variable "secrets_kms_key_arns" {
  description = "Customer-managed KMS keys protecting swamp/* secrets."
  type        = list(string)
}

variable "finops_agent_read_actions" {
  description = "finops-agent read actions granted to swamp-finops-ro."
  type        = list(string)
}

variable "max_session_duration" {
  description = "Maximum session duration in seconds for every workload role."
  type        = number
  default     = 3600
}
