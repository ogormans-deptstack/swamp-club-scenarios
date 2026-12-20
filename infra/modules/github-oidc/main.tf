# IAM OIDC identity provider for GitHub Actions. CI never holds AWS keys:
# workflows exchange their short-lived GitHub OIDC token for role credentials.
#
# thumbprint_list is omitted: AWS validates token.actions.githubusercontent.com
# against its own trusted CA library, and the provider accepts no thumbprints.

resource "aws_iam_openid_connect_provider" "github" {
  count = var.create ? 1 : 0

  url            = var.url
  client_id_list = [var.audience]
}

check "existing_provider_supplied" {
  assert {
    condition     = var.create || var.existing_provider_arn != null
    error_message = "existing_provider_arn is required when create = false."
  }
}
