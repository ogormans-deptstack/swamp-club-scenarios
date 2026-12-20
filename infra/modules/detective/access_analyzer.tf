# External-access analyzer (free) flags resources shared outside the account.
# Unused-access analyzer (billed per IAM role/user analyzed per month) flags
# stale roles, permissions and credentials - the account has only a handful.

resource "aws_accessanalyzer_analyzer" "external" {
  analyzer_name = "${var.name_prefix}-external-access"
  type          = "ACCOUNT"
}

resource "aws_accessanalyzer_analyzer" "unused" {
  count         = var.enable_unused_access_analyzer ? 1 : 0
  analyzer_name = "${var.name_prefix}-unused-access"
  type          = "ACCOUNT_UNUSED_ACCESS"

  configuration {
    unused_access {
      unused_access_age = var.unused_access_age_days
    }
  }
}
