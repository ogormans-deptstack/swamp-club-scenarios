variable "account_id" {
  description = "12-digit ID of the AWS account to run Swamp in."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Region for the tasks and Swamp's data."
  type        = string
  default     = "us-east-1"
}

variable "source_hash" {
  description = "Hash of the files in source.tgz. scripts/aws-fargate.sh works it out."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{12,64}$", var.source_hash))
    error_message = "source_hash must be a hexadecimal hash."
  }
}

variable "swamp_version" {
  description = "Tag of the swampclub/swamp image. scripts/aws-fargate.sh uses the version on your machine."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{8}\\.[0-9]{6}\\.[0-9]+-sha\\.[0-9a-f]+$", var.swamp_version))
    error_message = "swamp_version must be a full release version, such as 20261219.212937.0-sha.7743952a."
  }
}

variable "s3_datastore_version" {
  description = "Version of the @swamp/s3-datastore extension. scripts/aws-fargate.sh pins it."
  type        = string
}

variable "examples" {
  description = "Create four empty APIs for the check-in to find: three that have checked in, and one that has not."
  type        = bool
  default     = false
}

variable "report_usage" {
  description = "Let swamp report the commands of each run to swamp-club.com, as it does on your own machine. They hold names, timings and error messages, but no inputs or results. Leave this off in a client's account."
  type        = bool
  default     = false
}

variable "aws_cli_image" {
  description = "Public image that fetches the source archive."
  type        = string
  default     = "public.ecr.aws/aws-cli/aws-cli:2.43.4"
}
