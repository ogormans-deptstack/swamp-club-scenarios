# Day-to-day policy for the human principal, created here but attached by hand
# (see docs/aws-auth.md "Remove bootstrap access"). It lets the human assume
# the workload roles and use `aws login`, nothing else. The stack never
# modifies the human principal itself, so a bad apply cannot lock you out.

data "aws_iam_policy_document" "human" {
  statement {
    sid       = "AssumeSwampWorkloadRoles"
    actions   = ["sts:AssumeRole", "sts:SetSourceIdentity", "sts:TagSession"]
    resources = [for r in aws_iam_role.this : r.arn]
  }

  statement {
    sid       = "WhoAmI"
    actions   = ["sts:GetCallerIdentity"]
    resources = ["*"]
  }

  # Equivalent of the AWS managed SignInLocalDevelopmentAccess policy, needed
  # for `aws login` when the principal is an IAM user or federated role.
  statement {
    sid       = "AwsLoginLocalDevelopment"
    actions   = ["signin:AuthorizeOAuth2Access", "signin:CreateOAuth2Token"]
    resources = ["arn:${local.partition}:signin:*:${var.account_id}:oauth2/public-client/localhost"]
  }
}

resource "aws_iam_policy" "human" {
  name        = "${var.role_name_prefix}human-assume-workload-roles"
  description = "Attach to the human principal after bootstrap: assume swamp-* workload roles only."
  policy      = data.aws_iam_policy_document.human.json
}
