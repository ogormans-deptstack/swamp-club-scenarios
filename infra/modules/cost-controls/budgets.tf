# Monthly budget: forecast alert at 80%, actual alert at 100% (the same
# threshold fires the kill-switch action in budget_action.tf).
# Daily budget: actual-only alerts (AWS does not support forecasted
# notifications on DAILY budgets).

locals {
  monthly_notifications = [
    { type = "FORECASTED", threshold = 80 },
    { type = "ACTUAL", threshold = 100 },
  ]

  daily_notifications = [
    { type = "ACTUAL", threshold = 80 },
    { type = "ACTUAL", threshold = 100 },
  ]
}

resource "aws_budgets_budget" "monthly" {
  name         = "${var.name_prefix}-monthly"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Track gross usage: promotional/free-plan credits and refunds would otherwise
  # net spend to ~$0, so the budget (and the kill-switch) would never fire while
  # credits are being burned.
  cost_types {
    include_credit = var.budget_include_credits
    include_refund = var.budget_include_credits
  }

  # swamp_tag scope: only spend on resources tagged swamp-managed=true (needs the
  # cost allocation tag activated). Untaggable API charges are not seen here; the
  # in-workflow cost-guard meter covers those.
  dynamic "cost_filter" {
    for_each = var.budget_scope == "swamp_tag" ? [1] : []
    content {
      name   = "TagKeyValue"
      values = ["user:swamp-managed$true"]
    }
  }

  dynamic "notification" {
    for_each = local.monthly_notifications
    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = notification.value.type
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
      subscriber_sns_topic_arns  = [aws_sns_topic.alerts.arn]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts]
}

resource "aws_budgets_budget" "daily" {
  name         = "${var.name_prefix}-daily"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.daily_budget_usd)
  limit_unit   = "USD"
  time_unit    = "DAILY"

  # Track gross usage: promotional/free-plan credits and refunds would otherwise
  # net spend to ~$0, so the budget (and the kill-switch) would never fire while
  # credits are being burned.
  cost_types {
    include_credit = var.budget_include_credits
    include_refund = var.budget_include_credits
  }

  # swamp_tag scope: only spend on resources tagged swamp-managed=true (needs the
  # cost allocation tag activated). Untaggable API charges are not seen here; the
  # in-workflow cost-guard meter covers those.
  dynamic "cost_filter" {
    for_each = var.budget_scope == "swamp_tag" ? [1] : []
    content {
      name   = "TagKeyValue"
      values = ["user:swamp-managed$true"]
    }
  }

  dynamic "notification" {
    for_each = local.daily_notifications
    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = notification.value.type
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
      subscriber_sns_topic_arns  = [aws_sns_topic.alerts.arn]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts]
}

# Alert-only, account-wide budget for shared accounts: tells you about account
# spikes without letting other teams' spend trip the swamp kill-switch.
resource "aws_budgets_budget" "account_alert" {
  count        = var.account_alert_budget_usd > 0 ? 1 : 0
  name         = "${var.name_prefix}-account-alert"
  budget_type  = "COST"
  limit_amount = format("%.2f", var.account_alert_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  # Track gross usage: promotional/free-plan credits and refunds would otherwise
  # net spend to ~$0, so the budget (and the kill-switch) would never fire while
  # credits are being burned.
  cost_types {
    include_credit = var.budget_include_credits
    include_refund = var.budget_include_credits
  }

  dynamic "notification" {
    for_each = local.monthly_notifications
    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = notification.value.type
      threshold                  = notification.value.threshold
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
      subscriber_sns_topic_arns  = [aws_sns_topic.alerts.arn]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts]
}
