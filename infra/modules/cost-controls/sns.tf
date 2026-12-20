# Alerts topic for Budgets and Cost Anomaly Detection.
#
# Slack: optionally subscribe this topic to an Amazon Q Developer in chat
# applications (formerly AWS Chatbot) Slack channel configuration. That needs a
# one-time Slack workspace authorization in the console first; then add an
# aws_chatbot_slack_channel_configuration with sns_topic_arns = [this topic].
# The Swamp health workflow posts to Slack separately via its own webhook.

data "aws_iam_policy_document" "alerts_topic" {
  statement {
    sid       = "CostServicesPublish"
    actions   = ["SNS:Publish"]
    resources = [aws_sns_topic.alerts.arn]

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

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["SNS:Publish", "SNS:Subscribe"]
    resources = [aws_sns_topic.alerts.arn]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_sns_topic" "alerts" {
  name              = "${var.name_prefix}-cost-alerts"
  kms_master_key_id = aws_kms_key.alerts.arn
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts_topic.json
}

# Stays "PendingConfirmation" until the recipient clicks the link in the email.
resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}
