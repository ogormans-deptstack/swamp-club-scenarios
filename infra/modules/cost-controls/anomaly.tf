# Cost Anomaly Detection: one per-service monitor (account-wide) plus a CUSTOM
# monitor scoped to resources tagged swamp-managed=true. The tag monitor only
# sees spend once swamp-managed is an *active* cost allocation tag.

resource "aws_ce_anomaly_monitor" "services" {
  count = var.create_service_anomaly_monitor ? 1 : 0

  name              = "${var.name_prefix}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

resource "aws_ce_anomaly_monitor" "swamp_tag" {
  name         = "${var.name_prefix}-tagged-resources"
  monitor_type = "CUSTOM"

  monitor_specification = jsonencode({
    Tags = {
      Key          = var.managed_tag_key
      Values       = [var.managed_tag_value]
      MatchOptions = ["EQUALS"]
    }
  })
}

resource "aws_ce_cost_allocation_tag" "swamp_managed" {
  count = var.activate_cost_allocation_tag ? 1 : 0

  tag_key = var.managed_tag_key
  status  = "Active"
}

locals {
  service_monitor_arn = var.create_service_anomaly_monitor ? aws_ce_anomaly_monitor.services[0].arn : var.existing_service_anomaly_monitor_arn

  anomaly_monitor_arns = compact([local.service_monitor_arn, aws_ce_anomaly_monitor.swamp_tag.arn])
}

# SNS subscribers require IMMEDIATE frequency.
resource "aws_ce_anomaly_subscription" "alerts" {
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
