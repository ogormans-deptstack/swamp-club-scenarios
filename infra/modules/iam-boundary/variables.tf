variable "account_id" {
  description = "AWS account ID."
  type        = string
}

variable "role_name_prefix" {
  description = "Name prefix of roles that bounded principals may assume."
  type        = string
}

variable "managed_tag_key" {
  description = "Tag key required on resources created by bounded principals."
  type        = string
}

variable "managed_tag_value" {
  description = "Required value of managed_tag_key."
  type        = string
}

variable "policy_name" {
  description = "Name of the boundary policy."
  type        = string
  default     = "swamp-workload-boundary"
}
