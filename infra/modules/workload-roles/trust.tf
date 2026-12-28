# Trust policies.
#
# Human statement, by var.human_identity_mode:
#   saml_federated: the IdP sets SourceIdentity on the federated session; it
#     persists through role chaining and is stamped on every CloudTrail event.
#     We require it to be present AND equal to the inherited aws:SourceIdentity. (aws:MultiFactorAuthPresent is not populated
#     for SAML sessions, so MFA is enforced at the IdP instead.)
#   iam_user: require MFA on the calling session and force the role session
#     name to equal the IAM user name, so CloudTrail attribution cannot be
#     spoofed. (The shared config file cannot set SourceIdentity.)
#
#   sso: the account principal, restricted by aws:PrincipalArn to this account's
#     AWSReservedSSO_<permission set>_* roles. The session name is the user's
#     Identity Center username (email), so CloudTrail attribution is preserved.
#
# CI statement: GitHub OIDC tokens from refs/heads/main of var.github_repo only.
#
# ECS statement: tasks in this account, for example the scheduled audit in
# infra/fargate. Starting a task with a role also needs iam:PassRole on it.

locals {
  saml_conditions = [
    { test = "Null", variable = "sts:SourceIdentity", values = ["false"] },
    # Must be inherited from the IdP-stamped caller, never self-asserted.
    { test = "StringEquals", variable = "sts:SourceIdentity", values = ["$${aws:SourceIdentity}"] },
  ]

  iam_user_conditions = [
    { test = "Bool", variable = "aws:MultiFactorAuthPresent", values = ["true"] },
    { test = "StringEquals", variable = "sts:RoleSessionName", values = ["$${aws:username}"] },
  ]

  # SSO: trust the account, narrowed to Identity Center reserved roles for the named
  # permission sets. The path includes the Identity Center region, hence the wildcard.
  sso_conditions = [
    {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values = [for n in var.sso_permission_set_names :
      "arn:aws:iam::${var.account_id}:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_${n}_*"]
    },
  ]

  human_conditions = {
    saml_federated = tolist(local.saml_conditions)
    iam_user       = tolist(local.iam_user_conditions)
    sso            = tolist(local.sso_conditions)
  }[var.human_identity_mode]

  human_principal = var.human_identity_mode == "sso" ? "arn:aws:iam::${var.account_id}:root" : var.admin_principal_arn
}

data "aws_iam_policy_document" "trust" {
  for_each = local.roles

  statement {
    sid     = "HumanPrincipal"
    effect  = "Allow"
    actions = ["sts:AssumeRole", "sts:SetSourceIdentity", "sts:TagSession"]

    principals {
      type        = "AWS"
      identifiers = [local.human_principal]
    }

    dynamic "condition" {
      for_each = local.human_conditions
      content {
        test     = condition.value.test
        variable = condition.value.variable
        values   = condition.value.values
      }
    }
  }

  dynamic "statement" {
    for_each = contains(var.ci_trusted_roles, each.key) ? [1] : []
    content {
      sid     = "GitHubActionsMain"
      effect  = "Allow"
      actions = ["sts:AssumeRoleWithWebIdentity"]

      principals {
        type        = "Federated"
        identifiers = [var.github_oidc_provider_arn]
      }

      condition {
        test     = "StringEquals"
        variable = "token.actions.githubusercontent.com:aud"
        values   = [var.github_audience]
      }

      condition {
        test     = "StringEquals"
        variable = "token.actions.githubusercontent.com:sub"
        values   = ["repo:${var.github_repo}:ref:refs/heads/main"]
      }
    }
  }

  dynamic "statement" {
    for_each = contains(var.ecs_trusted_roles, each.key) ? [1] : []
    content {
      sid     = "EcsTasks"
      effect  = "Allow"
      actions = ["sts:AssumeRole"]

      principals {
        type        = "Service"
        identifiers = ["ecs-tasks.amazonaws.com"]
      }

      condition {
        test     = "StringEquals"
        variable = "aws:SourceAccount"
        values   = [var.account_id]
      }

      # ECS cannot match a single cluster here, only the whole account.
      condition {
        test     = "ArnLike"
        variable = "aws:SourceArn"
        values   = ["arn:${local.partition}:ecs:*:${var.account_id}:*"]
      }
    }
  }
}
