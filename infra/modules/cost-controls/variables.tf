variable "account_id" {
  description = "AWS account ID."
  type        = string
}

variable "name_prefix" {
  description = "Prefix for resource names."
  type        = string
  default     = "swamp"
}

variable "monthly_budget_usd" {
  description = "Monthly cost budget (USD)."
  type        = number
}

variable "daily_budget_usd" {
  description = "Daily cost budget (USD)."
  type        = number
}

variable "alert_email" {
  description = "Email address subscribed to alerts."
  type        = string
}

variable "anomaly_threshold_usd" {
  description = "Minimum absolute anomaly impact (USD) that triggers an alert."
  type        = number
}

variable "killswitch_role_names" {
  description = "Role names the budget action attaches the deny-all policy to."
  type        = list(string)
}

variable "killswitch_role_arns" {
  description = "ARNs of the same roles (scopes the budget execution role's permissions)."
  type        = list(string)
}

variable "managed_tag_key" {
  description = "Tag key the CUSTOM anomaly monitor tracks."
  type        = string
}

variable "managed_tag_value" {
  description = "Tag value the CUSTOM anomaly monitor tracks."
  type        = string
}

variable "enable_cost_anomaly_detection" {
  description = "Create the anomaly monitors and their alert. Cost Explorer must be on in the account."
  type        = bool
}

variable "create_service_anomaly_monitor" {
  description = "Create the (one-per-account) DIMENSIONAL SERVICE monitor."
  type        = bool
}

variable "existing_service_anomaly_monitor_arn" {
  description = "Existing SERVICE monitor ARN, used when create_service_anomaly_monitor = false."
  type        = string
  default     = null
}

variable "activate_cost_allocation_tag" {
  description = "Activate managed_tag_key as a cost allocation tag."
  type        = bool
}

variable "kms_deletion_window_days" {
  description = "Waiting period before the SNS KMS key is deleted."
  type        = number
  default     = 30
}

variable "budget_scope" {
  description = "account: budgets (and the kill-switch) measure all account spend. swamp_tag: only swamp-managed=true tagged spend."
  type        = string
  default     = "account"
}

variable "account_alert_budget_usd" {
  description = "If > 0, an alert-only account-wide monthly budget (no kill-switch action)."
  type        = number
  default     = 0
}

variable "budget_include_credits" {
  description = "Count credits and refunds in budgets. Keep false so budgets track gross usage (credits would mask spend)."
  type        = bool
  default     = false
}
