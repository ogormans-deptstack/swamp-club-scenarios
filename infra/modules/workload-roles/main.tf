# Four per-purpose, least-privilege roles. Every role:
#   - has the swamp permissions boundary attached,
#   - caps sessions at one hour,
#   - trusts only the single human principal (with MFA / SourceIdentity
#     conditions) and, optionally, GitHub Actions on the main branch and ECS
#     tasks in this account.

data "aws_partition" "current" {}

locals {
  partition = data.aws_partition.current.partition

  roles = {
    audit = {
      name        = "${var.role_name_prefix}audit-ro"
      description = "Swamp audit and check-in workflows: read-only inventory."
      policy      = data.aws_iam_policy_document.audit.json
    }
    rotation = {
      name        = "${var.role_name_prefix}rotation"
      description = "Swamp rotation workflow: rotate swamp/* secrets; RDS passwords change via SQL, not the RDS API."
      policy      = data.aws_iam_policy_document.rotation.json
    }
    health = {
      name        = "${var.role_name_prefix}health-ro"
      description = "Swamp health workflow: Logs Insights on allowlisted log groups, metrics, RDS status."
      policy      = data.aws_iam_policy_document.health.json
    }
    finops = {
      name        = "${var.role_name_prefix}finops-ro"
      description = "Swamp cost-guard workflow: read-only Cost Explorer, Budgets, anomalies, optimization recommendations."
      policy      = data.aws_iam_policy_document.finops.json
    }
  }
}

resource "aws_iam_role" "this" {
  for_each = local.roles

  name                 = each.value.name
  description          = each.value.description
  assume_role_policy   = data.aws_iam_policy_document.trust[each.key].json
  permissions_boundary = var.permissions_boundary_arn
  max_session_duration = var.max_session_duration
}

resource "aws_iam_role_policy" "this" {
  for_each = local.roles

  name   = "${each.value.name}-permissions"
  role   = aws_iam_role.this[each.key].id
  policy = each.value.policy
}
