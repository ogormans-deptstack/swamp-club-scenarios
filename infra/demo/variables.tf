variable "account_id" {
  description = "12-digit ID of the AWS account to create the demo targets in."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Region for the demo targets. The behavior instances in models/ expect us-east-1."
  type        = string
  default     = "us-east-1"
}

variable "client_cidr" {
  description = "The one IPv4 address that may connect to the database, as a /32."
  type        = string

  validation {
    condition     = can(cidrhost(var.client_cidr, 0)) && endswith(var.client_cidr, "/32")
    error_message = "client_cidr must be a single IPv4 address ending in /32."
  }
}
