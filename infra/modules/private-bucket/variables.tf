variable "name" {
  description = "Bucket name. Include the account ID, because names are global."
  type        = string
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key for every object. null uses the AWS managed key aws/s3, which costs nothing per month."
  type        = string
  default     = null
}

variable "noncurrent_version_retention_days" {
  description = "Days to keep an object's old versions."
  type        = number
}

variable "force_destroy" {
  description = "Let tofu delete the bucket even while it holds objects."
  type        = bool
  default     = false
}
