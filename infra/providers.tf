provider "aws" {
  region = var.region

  # Refuse to run against any account other than the one declared in tfvars.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = local.common_tags
  }
}
