# Cost Anomaly Detection: one per-service monitor (account-wide) plus a CUSTOM
# monitor scoped to resources tagged swamp-managed=true. The tag monitor only
# sees spend once swamp-managed is an *active* cost allocation tag.
#
# All of it needs Cost Explorer. AWS switches that on when the account's first
# budget is created, so in a new account these come with a second apply. Before
# that AWS answers "User not enabled for cost explorer access".

resource "aws_ce_anomaly_monitor" "services" {
  count = var.enable_cost_anomaly_detection && var.create_service_anomaly_monitor ? 1 : 0

  name              = "${var.name_prefix}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

resource "aws_ce_anomaly_monitor" "swamp_tag" {
  count = var.enable_cost_anomaly_detection ? 1 : 0

  name         = "${var.name_prefix}-tagged-resources"
  monitor_type = "CUSTOM"

  monitor_specification = jsonencode({
    Tags = {
      Key          = var.managed_tag_key
      Values       = [var.managed_tag_value]
      MatchOptions = ["EQUALS"]
    }
  })

  # AWS stores the key as "user:<key>". Tofu takes that for a change, and would
  # replace the monitor, with all it has learned, on every apply.
  lifecycle {
    ignore_changes = [monitor_specification]
  }
}

resource "aws_ce_cost_allocation_tag" "swamp_managed" {
  count = var.activate_cost_allocation_tag ? 1 : 0

  tag_key = var.managed_tag_key
  status  = "Active"
}

locals {
  service_monitor_arn = var.create_service_anomaly_monitor ? one(aws_ce_anomaly_monitor.services[*].arn) : var.existing_service_anomaly_monitor_arn

  anomaly_monitor_arns = compact(concat([local.service_monitor_arn], aws_ce_anomaly_monitor.swamp_tag[*].arn))
}

# SNS subscribers require IMMEDIATE frequency.
resource "aws_ce_anomaly_subscription" "alerts" {
  count = var.enable_cost_anomaly_detection ? 1 : 0

  name             = "${var.name_prefix}-anomalies"
  frequency        = "IMMEDIATE"
  monitor_arn_list = local.anomaly_monitor_arns

  subscriber {
    type    = "SNS"
    address = aws_sns_topic.alerts.arn
  }

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = [tostring(var.anomaly_threshold_usd)]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts]
}
