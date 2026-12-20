data "aws_caller_identity" "current" {}

# Belt and braces on top of provider.allowed_account_ids: surface a clear
# message if the credentials in use belong to a different account.
check "credentials_match_account" {
  assert {
    condition     = data.aws_caller_identity.current.account_id == var.account_id
    error_message = "The active AWS credentials do not belong to var.account_id. Check AWS_PROFILE."
  }
}

check "human_principal_for_mode" {
  assert {
    condition     = var.human_identity_mode == "sso" ? length(var.sso_permission_set_names) > 0 : var.admin_principal_arn != ""
    error_message = "Set admin_principal_arn for saml_federated/iam_user, or sso_permission_set_names for sso."
  }
}
