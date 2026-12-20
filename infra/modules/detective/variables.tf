variable "account_id" {
  description = "AWS account ID."
  type        = string
}

variable "region" {
  description = "Home region of the trail."
  type        = string
}

variable "name_prefix" {
  description = "Prefix for resource names."
  type        = string
  default     = "swamp"
}

variable "log_retention_days" {
  description = "Days before CloudTrail log objects expire."
  type        = number

  validation {
    condition     = var.log_retention_days >= 90
    error_message = "Keep CloudTrail logs for at least 90 days."
  }
}

variable "noncurrent_version_retention_days" {
  description = "Days before noncurrent (overwritten/deleted) object versions expire."
  type        = number
  default     = 30
}

variable "unused_access_age_days" {
  description = "Inactivity threshold for the unused-access analyzer."
  type        = number
}

variable "kms_deletion_window_days" {
  description = "Waiting period before the CloudTrail KMS key is deleted."
  type        = number
  default     = 30
}

variable "enable_unused_access_analyzer" {
  description = "Create the ACCOUNT_UNUSED_ACCESS analyzer (billed per IAM role/user per month)."
  type        = bool
  default     = true
}

variable "cloudtrail_use_kms" {
  description = "Encrypt CloudTrail logs with a customer-managed KMS key (~$1/month) instead of SSE-S3."
  type        = bool
  default     = true
}
