output "alerts_topic_arn" {
  description = "Alerts SNS topic ARN."
  value       = aws_sns_topic.alerts.arn
}

output "killswitch_policy_arn" {
  description = "Deny-all kill-switch policy ARN."
  value       = aws_iam_policy.killswitch.arn
}

output "budget_names" {
  description = "Budget names."
  value       = [aws_budgets_budget.monthly.name, aws_budgets_budget.daily.name]
}

output "anomaly_monitor_arns" {
  description = "Anomaly monitors covered by the subscription."
  value       = local.anomaly_monitor_arns
}
