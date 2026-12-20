variable "account_id" {
  description = "AWS account ID."
  type        = string
}

variable "name_prefix" {
  description = "Prefix for resource names."
  type        = string
  default     = "swamp"
}

variable "enable_enrollment" {
  description = "Opt in to Compute Optimizer and Cost Optimization Hub."
  type        = bool
}

variable "create_agent_service_role" {
  description = "Pre-create the agent and operator service roles for AWS Ops Agent for FinOps."
  type        = bool
}

variable "agent_managed_policy_name" {
  description = "AWS managed policy granting the FinOps agent its read access."
  type        = string
  default     = "FinOpsAgentAgentPolicy"
}
