# Permissions boundary for every swamp-* workload role.
#
# A boundary caps the maximum permissions; it grants nothing by itself. The
# effective permissions of a role are (identity policy) AND (boundary), minus
# any explicit deny. This boundary:
#   1. Allows only the service namespaces Swamp workflows use (allowlist).
#   2. Explicitly denies IAM writes, Organizations, Account, billing changes,
#      AssumeRole into non-swamp roles, and untagged resource creation.
# Explicit denies are defense in depth: they survive a future over-broad
# identity policy or an accidental widening of the allowlist.

data "aws_partition" "current" {}

locals {
  partition = data.aws_partition.current.partition

  allowed_service_actions = [
    "ec2:Describe*",
    "route53:Get*",
    "route53:List*",
    "rds:Describe*",
    "secretsmanager:*",
    "kms:Decrypt",
    "kms:GenerateDataKey",
    "kms:DescribeKey",
    "logs:StartQuery",
    "logs:StopQuery",
    "logs:GetQueryResults",
    "logs:DescribeLogGroups",
    "cloudwatch:GetMetricData",
    "cloudwatch:ListMetrics",
    "ce:Get*",
    "ce:Describe*",
    "ce:List*",
    "budgets:View*",
    "budgets:Describe*",
    "cost-optimization-hub:Get*",
    "cost-optimization-hub:List*",
    "compute-optimizer:Get*",
    "compute-optimizer:Describe*",
    "finops-agent:Get*",
    "finops-agent:List*",
    "sts:GetCallerIdentity",
    "lambda:ListFunctions",
    "lambda:ListFunctionUrlConfigs",
    "lambda:ListTags",
    "elasticloadbalancing:DescribeLoadBalancers",
    "elasticloadbalancing:DescribeTags",
    # By name: appsync:List* would include ListApiKeys, which returns the keys.
    "appsync:GetApi",
    "appsync:ListApis",
    "appsync:ListGraphqlApis",
    # By name: bedrock-agentcore:Get* would include the calls that return tokens,
    # and GetAgentRuntime, which returns environment variables.
    "bedrock-agentcore:ListAgentRuntimes",
    "bedrock-agentcore:ListGateways",
    "bedrock-agentcore:GetGateway",
    "bedrock-agentcore:ListTagsForResource",
  ]

  iam_write_actions = [
    "iam:Add*",
    "iam:Attach*",
    "iam:Change*",
    "iam:Create*",
    "iam:Deactivate*",
    "iam:Delete*",
    "iam:Detach*",
    "iam:Enable*",
    "iam:PassRole",
    "iam:Put*",
    "iam:Remove*",
    "iam:Reset*",
    "iam:Resync*",
    "iam:Set*",
    "iam:Tag*",
    "iam:Untag*",
    "iam:Update*",
    "iam:Upload*",
  ]

  billing_write_actions = [
    "aws-portal:Modify*",
    "billing:Create*",
    "billing:Delete*",
    "billing:Put*",
    "billing:Redeem*",
    "billing:Update*",
    "budgets:Create*",
    "budgets:Delete*",
    "budgets:Execute*",
    "budgets:Modify*",
    "budgets:Update*",
    "ce:Create*",
    "ce:Delete*",
    "ce:Update*",
    "ce:Start*",
    "ce:Provide*",
    "cur:Delete*",
    "cur:Modify*",
    "cur:Put*",
    "freetier:Put*",
    "invoicing:Create*",
    "invoicing:Delete*",
    "invoicing:Put*",
    "invoicing:Update*",
    "payments:*",
    "purchase-orders:*",
    "savingsplans:Create*",
    "savingsplans:Delete*",
    "savingsplans:Return*",
    "tax:*",
  ]

  # Create actions that support aws:RequestTag. Denied unless the request
  # carries swamp-managed=true. Resource-scoped where the action touches
  # untaggable sub-resources (e.g. RunInstances -> network-interface).
  tag_on_create_actions = [
    "ec2:RunInstances",
    "ec2:CreateVolume",
    "ec2:CreateSnapshot",
    "ec2:CreateSecurityGroup",
    "rds:CreateDBInstance",
    "rds:CreateDBSnapshot",
    "secretsmanager:CreateSecret",
    "logs:CreateLogGroup",
    "sns:CreateTopic",
    "lambda:CreateFunction",
    "dynamodb:CreateTable",
  ]

  tag_on_create_resources = [
    "arn:${local.partition}:ec2:*:${var.account_id}:instance/*",
    "arn:${local.partition}:ec2:*:${var.account_id}:volume/*",
    "arn:${local.partition}:ec2:*::snapshot/*",
    "arn:${local.partition}:ec2:*:${var.account_id}:security-group/*",
    "arn:${local.partition}:rds:*:${var.account_id}:db:*",
    "arn:${local.partition}:rds:*:${var.account_id}:snapshot:*",
    "arn:${local.partition}:secretsmanager:*:${var.account_id}:secret:*",
    "arn:${local.partition}:logs:*:${var.account_id}:log-group:*",
    "arn:${local.partition}:sns:*:${var.account_id}:*",
    "arn:${local.partition}:lambda:*:${var.account_id}:function:*",
    "arn:${local.partition}:dynamodb:*:${var.account_id}:table/*",
  ]
}

data "aws_iam_policy_document" "boundary" {
  statement {
    sid       = "AllowSwampServiceSurface"
    effect    = "Allow"
    actions   = local.allowed_service_actions
    resources = ["*"]
  }

  # The lists of APIs only, not what is inside an API.
  statement {
    sid     = "AllowListingApis"
    effect  = "Allow"
    actions = ["apigateway:GET"]
    resources = [
      "arn:${local.partition}:apigateway:*::/apis",
      "arn:${local.partition}:apigateway:*::/restapis",
    ]
  }

  # Swamp's own data, when it runs in AWS (infra/fargate). No other bucket.
  statement {
    sid     = "AllowSwampDataBucket"
    effect  = "Allow"
    actions = ["s3:ListBucket", "s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [
      "arn:${local.partition}:s3:::${var.role_name_prefix}data-${var.account_id}",
      "arn:${local.partition}:s3:::${var.role_name_prefix}data-${var.account_id}/*",
    ]
  }

  statement {
    sid       = "DenyIamWrites"
    effect    = "Deny"
    actions   = local.iam_write_actions
    resources = ["*"]
  }

  statement {
    sid       = "DenyOrganizationsAndAccount"
    effect    = "Deny"
    actions   = ["organizations:*", "account:*"]
    resources = ["*"]
  }

  statement {
    sid       = "DenyBillingModifications"
    effect    = "Deny"
    actions   = local.billing_write_actions
    resources = ["*"]
  }

  statement {
    sid     = "DenyAssumeNonSwampRoles"
    effect  = "Deny"
    actions = ["sts:AssumeRole", "sts:AssumeRoleWithWebIdentity", "sts:AssumeRoleWithSAML"]
    not_resources = [
      "arn:${local.partition}:iam::${var.account_id}:role/${var.role_name_prefix}*",
    ]
  }

  statement {
    sid       = "DenyUntaggedCreate"
    effect    = "Deny"
    actions   = local.tag_on_create_actions
    resources = local.tag_on_create_resources

    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestTag/${var.managed_tag_key}"
      values   = [var.managed_tag_value]
    }
  }

  statement {
    sid       = "DenyRemovingManagedTag"
    effect    = "Deny"
    actions   = ["ec2:DeleteTags", "rds:RemoveTagsFromResource", "secretsmanager:UntagResource", "logs:UntagResource", "sns:UntagResource"]
    resources = ["*"]

    condition {
      test     = "ForAnyValue:StringEquals"
      variable = "aws:TagKeys"
      values   = [var.managed_tag_key]
    }
  }
}

resource "aws_iam_policy" "boundary" {
  name        = var.policy_name
  description = "Permissions boundary for swamp-* workload roles (no SCPs in a standalone account)."
  policy      = data.aws_iam_policy_document.boundary.json
}
