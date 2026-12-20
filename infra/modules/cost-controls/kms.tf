# Customer-managed key for the alerts topic. The AWS-managed aws/sns key cannot
# be used here: its key policy cannot grant AWS Budgets or Cost Anomaly
# Detection permission to publish encrypted messages.

data "aws_partition" "current" {}

locals {
  partition = data.aws_partition.current.partition

  publishing_services = ["budgets.amazonaws.com", "costalerts.amazonaws.com"]
}

data "aws_iam_policy_document" "alerts_key" {
  statement {
    sid       = "AccountAdministersKey"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${var.account_id}:root"]
    }
  }

  statement {
    sid       = "CostServicesPublishEncrypted"
    actions   = ["kms:GenerateDataKey*", "kms:Decrypt"]
    resources = ["*"]

    principals {
      type        = "Service"
      identifiers = local.publishing_services
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }
  }
}

resource "aws_kms_key" "alerts" {
  description             = "${var.name_prefix} cost alerts SNS topic"
  enable_key_rotation     = true
  deletion_window_in_days = var.kms_deletion_window_days
  policy                  = data.aws_iam_policy_document.alerts_key.json
}

resource "aws_kms_alias" "alerts" {
  name          = "alias/${var.name_prefix}-cost-alerts"
  target_key_id = aws_kms_key.alerts.key_id
}
