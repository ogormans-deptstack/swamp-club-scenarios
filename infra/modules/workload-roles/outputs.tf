output "role_arns" {
  description = "Workload role ARNs keyed by purpose."
  value       = { for k, r in aws_iam_role.this : k => r.arn }
}

output "role_names" {
  description = "Workload role names keyed by purpose."
  value       = { for k, r in aws_iam_role.this : k => r.name }
}

output "human_policy_arn" {
  description = "Policy to attach to the human principal after bootstrap."
  value       = aws_iam_policy.human.arn
}
