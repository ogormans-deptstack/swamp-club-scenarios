# Kill switch. With no AWS Organizations there are no SCPs, so the strongest
# automatic spend control available is a Budgets action that attaches a
# deny-all policy to every Swamp workload role once actual monthly spend
# reaches 100%. Explicit Deny wins over every Allow, so all Swamp workflows
# stop making AWS calls. It does NOT stop already-running resources (e.g. an
# RDS instance keeps billing); see docs/aws-auth.md for the manual runbook.
#
# Reset: after the cause is fixed, the budget action is reversed from the
# Budgets console ("Reverse action") or by detaching the policy manually.

data "aws_iam_policy_document" "killswitch" {
  statement {
    sid       = "SwampCostKillSwitch"
    effect    = "Deny"
    actions   = ["*"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "killswitch" {
  name        = "${var.name_prefix}-cost-killswitch"
  description = "Deny-all attached by the ${var.name_prefix}-monthly budget action at 100% actual spend."
  policy      = data.aws_iam_policy_document.killswitch.json
}

data "aws_iam_policy_document" "budget_action_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${local.partition}:budgets::${var.account_id}:budget/*"]
    }
  }
}

# Scoped to attaching/detaching exactly the kill-switch policy on exactly the
# workload roles. If AWS Budgets reports an execution failure, compare with the
# AWS managed policy AWSBudgetsActionsWithAWSResourceControlAccess.
data "aws_iam_policy_document" "budget_action_exec" {
  statement {
    sid       = "AttachKillSwitchToWorkloadRoles"
    actions   = ["iam:AttachRolePolicy", "iam:DetachRolePolicy"]
    resources = var.killswitch_role_arns

    condition {
      test     = "ArnEquals"
      variable = "iam:PolicyARN"
      values   = [aws_iam_policy.killswitch.arn]
    }
  }
}

resource "aws_iam_role" "budget_action" {
  name                 = "${var.name_prefix}-budget-action-exec"
  description          = "Assumed by AWS Budgets to apply the cost kill-switch."
  assume_role_policy   = data.aws_iam_policy_document.budget_action_trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "budget_action" {
  name   = "${var.name_prefix}-budget-action-exec"
  role   = aws_iam_role.budget_action.id
  policy = data.aws_iam_policy_document.budget_action_exec.json
}

resource "aws_budgets_budget_action" "killswitch" {
  budget_name        = aws_budgets_budget.monthly.name
  action_type        = "APPLY_IAM_POLICY"
  approval_model     = "AUTOMATIC"
  notification_type  = "ACTUAL"
  execution_role_arn = aws_iam_role.budget_action.arn

  action_threshold {
    action_threshold_type  = "PERCENTAGE"
    action_threshold_value = 100
  }

  definition {
    iam_action_definition {
      policy_arn = aws_iam_policy.killswitch.arn
      roles      = var.killswitch_role_names
    }
  }

  subscriber {
    address           = var.alert_email
    subscription_type = "EMAIL"
  }

  subscriber {
    address           = aws_sns_topic.alerts.arn
    subscription_type = "SNS"
  }

  depends_on = [aws_iam_role_policy.budget_action]
}
