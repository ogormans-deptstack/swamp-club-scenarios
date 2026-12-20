output "provider_arn" {
  description = "ARN of the GitHub Actions OIDC provider."
  value       = var.create ? aws_iam_openid_connect_provider.github[0].arn : var.existing_provider_arn
}

output "audience" {
  description = "Audience value that trust policies must require."
  value       = var.audience
}
