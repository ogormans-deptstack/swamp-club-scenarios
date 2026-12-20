output "workload_role_arns" {
  description = "Workload role ARNs keyed by purpose (audit, rotation, health, finops). Use these as role_arn in ~/.aws/config."
  value       = module.workload_roles.role_arns
}

output "permissions_boundary_arn" {
  description = "Permissions boundary attached to every workload role."
  value       = module.iam_boundary.policy_arn
}

output "github_oidc_provider_arn" {
  description = "GitHub Actions OIDC provider ARN."
  value       = module.github_oidc.provider_arn
}

output "alerts_topic_arn" {
  description = "KMS-encrypted SNS topic receiving budget and anomaly alerts."
  value       = module.cost_controls.alerts_topic_arn
}

output "killswitch_policy_arn" {
  description = "Deny-all policy the monthly budget action attaches to workload roles at 100% actual spend."
  value       = module.cost_controls.killswitch_policy_arn
}

output "cloudtrail_bucket" {
  description = "S3 bucket holding CloudTrail logs."
  value       = one(module.detective[*].cloudtrail_bucket)
}

output "access_analyzer_arns" {
  description = "IAM Access Analyzer ARNs (external access and unused access)."
  value       = one(module.detective[*].analyzer_arns)
}

output "finops_agent_service_role_arns" {
  description = "Pre-created FinOps agent service roles (null when not created)."
  value       = module.finops_agent.service_role_arns
}

output "human_policy_arn" {
  description = "Attach this to the human principal after bootstrap, then detach AdministratorAccess (docs/aws-auth.md)."
  value       = module.workload_roles.human_policy_arn
}
