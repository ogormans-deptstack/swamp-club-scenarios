output "service_role_arns" {
  description = "FinOps agent service roles (null when not created)."
  value = var.create_agent_service_role ? {
    agent    = aws_iam_role.agent[0].arn
    operator = aws_iam_role.operator[0].arn
  } : null
}
