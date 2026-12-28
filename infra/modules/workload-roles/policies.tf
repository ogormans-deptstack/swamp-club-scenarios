# Identity policies. Each grants only what its workflow needs; the boundary
# caps them further.

locals {
  swamp_secret_arn = "arn:${local.partition}:secretsmanager:*:${var.account_id}:secret:swamp/*"
  budget_arn       = "arn:${local.partition}:budgets::${var.account_id}:budget/*"
}

data "aws_iam_policy_document" "audit" {
  statement {
    sid       = "Ec2Inventory"
    actions   = ["ec2:Describe*"]
    resources = ["*"]
  }

  statement {
    sid       = "Route53Inventory"
    actions   = ["route53:List*", "route53:Get*"]
    resources = ["*"]
  }

  # For environment-check-in (docs/check-in.md): that an API or MCP server
  # exists, its address and its tags. Not what is inside it.
  statement {
    sid = "EndpointInventory"
    actions = [
      "appsync:GetApi",
      "appsync:ListApis",
      "appsync:ListGraphqlApis",
      "bedrock-agentcore:GetGateway",
      "bedrock-agentcore:ListAgentRuntimes",
      "bedrock-agentcore:ListGateways",
      "bedrock-agentcore:ListTagsForResource",
      "elasticloadbalancing:DescribeLoadBalancers",
      "elasticloadbalancing:DescribeTags",
      "lambda:ListFunctions",
      "lambda:ListFunctionUrlConfigs",
      "lambda:ListTags",
    ]
    resources = ["*"]
  }

  statement {
    sid     = "ApiInventory"
    actions = ["apigateway:GET"]
    resources = [
      "arn:${local.partition}:apigateway:*::/apis",
      "arn:${local.partition}:apigateway:*::/restapis",
    ]
  }
}

data "aws_iam_policy_document" "rotation" {
  statement {
    sid = "RotateSwampSecrets"
    actions = [
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:PutSecretValue",
      "secretsmanager:UpdateSecretVersionStage",
    ]
    resources = [local.swamp_secret_arn]
  }

  statement {
    sid       = "GeneratePassword"
    actions   = ["secretsmanager:GetRandomPassword"]
    resources = ["*"]
  }

  # Needed to resolve the endpoint of the DB whose password is rotated.
  # No rds:ModifyDBInstance: the password is changed with ALTER ROLE over SQL.
  statement {
    sid       = "DescribeDatabases"
    actions   = ["rds:DescribeDBInstances"]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = length(var.secrets_kms_key_arns) > 0 ? [1] : []
    content {
      sid       = "SecretsCmkViaSecretsManager"
      actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
      resources = var.secrets_kms_key_arns

      condition {
        test     = "StringLike"
        variable = "kms:ViaService"
        values   = ["secretsmanager.*.amazonaws.com"]
      }
    }
  }
}

data "aws_iam_policy_document" "health" {
  dynamic "statement" {
    for_each = length(var.log_group_arns) > 0 ? [1] : []
    content {
      sid       = "LogsInsightsOnAllowlistedGroups"
      actions   = ["logs:StartQuery"]
      resources = var.log_group_arns
    }
  }

  # GetQueryResults/StopQuery act on a query ID and do not support
  # resource-level permissions.
  statement {
    sid       = "LogsInsightsQueryLifecycle"
    actions   = ["logs:GetQueryResults", "logs:StopQuery"]
    resources = ["*"]
  }

  statement {
    sid       = "MetricsAndDbStatus"
    actions   = ["cloudwatch:GetMetricData", "rds:DescribeDBInstances"]
    resources = ["*"]
  }
}

data "aws_iam_policy_document" "finops" {
  statement {
    sid = "CostExplorerRead"
    actions = [
      "ce:GetCostAndUsage",
      "ce:GetCostForecast",
      "ce:GetAnomalies",
      "ce:GetAnomalyMonitors",
      "ce:GetAnomalySubscriptions",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "BudgetsRead"
    actions   = ["budgets:ViewBudget"]
    resources = [local.budget_arn]
  }

  statement {
    sid = "OptimizationRecommendationsRead"
    actions = [
      "cost-optimization-hub:ListRecommendations",
      "cost-optimization-hub:GetRecommendation",
      "compute-optimizer:Get*",
    ]
    resources = ["*"]
  }

  dynamic "statement" {
    for_each = length(var.finops_agent_read_actions) > 0 ? [1] : []
    content {
      sid       = "FinOpsAgentRead"
      actions   = var.finops_agent_read_actions
      resources = ["*"]
    }
  }
}
