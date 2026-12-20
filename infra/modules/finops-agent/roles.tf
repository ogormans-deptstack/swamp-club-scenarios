# Service roles per the FinOps agent IAM setup guide:
# https://docs.aws.amazon.com/finops-agent/latest/userguide/setting-up.html
# Both trust finops-agent.amazonaws.com, scoped to agent spaces in this
# account, and allow sts:SetSourceIdentity so CloudTrail attributes agent
# activity to the human who asked. No permissions boundary: the agent's AWS
# managed policy spans more services than the Swamp boundary allows, and these
# roles cannot be assumed by any human or workload principal.

data "aws_partition" "current" {}

locals {
  partition     = data.aws_partition.current.partition
  create_roles  = var.create_agent_service_role ? 1 : 0
  agentspace_id = "arn:${local.partition}:finops-agent:*:${var.account_id}:agentspace/*"
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole", "sts:SetSourceIdentity"]

    principals {
      type        = "Service"
      identifiers = ["finops-agent.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [var.account_id]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = [local.agentspace_id]
    }
  }
}

resource "aws_iam_role" "agent" {
  count = local.create_roles

  name                 = "${var.name_prefix}-finops-agent"
  path                 = "/service-role/"
  description          = "Assumed by AWS Ops Agent for FinOps to read cost and optimization data."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "agent" {
  count = local.create_roles

  role       = aws_iam_role.agent[0].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/${var.agent_managed_policy_name}"
}

# Operator policy authored inline from the setup guide (Policy 3) rather than
# relying on an AWS managed policy name that may change during preview.
data "aws_iam_policy_document" "operator" {
  statement {
    sid = "FinOpsAgentOperatorAccess"
    actions = [
      "finops-agent:CreateConversation",
      "finops-agent:ListConversations",
      "finops-agent:CreateTurn",
      "finops-agent:GetTurn",
      "finops-agent:ListTurns",
      "finops-agent:CancelTurn",
      "finops-agent:AcceptAgentRequest",
      "finops-agent:RejectAgentRequest",
      "finops-agent:GetAgentRequest",
      "finops-agent:CreateTask",
      "finops-agent:GetTask",
      "finops-agent:ListTasks",
      "finops-agent:CancelTask",
      "finops-agent:CreateAutomation",
      "finops-agent:GetAutomation",
      "finops-agent:ListAutomations",
      "finops-agent:UpdateAutomation",
      "finops-agent:DeleteAutomation",
      "finops-agent:CreateDocument",
      "finops-agent:GetDocumentContent",
      "finops-agent:GetDocumentMetadata",
      "finops-agent:ListDocuments",
      "finops-agent:UpdateDocument",
      "finops-agent:DeleteDocument",
      "finops-agent:RestoreDocument",
      "finops-agent:DeleteArtifact",
      "finops-agent:GetArtifactContent",
      "finops-agent:GetArtifactMetadata",
      "finops-agent:ListArtifacts",
      "finops-agent:ListRecords",
      "finops-agent:SendFeedback",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role" "operator" {
  count = local.create_roles

  name                 = "${var.name_prefix}-finops-agent-operator"
  path                 = "/service-role/"
  description          = "Assumed by AWS Ops Agent for FinOps for web-app operations (chat, tasks, automations)."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "operator" {
  count = local.create_roles

  name   = "${var.name_prefix}-finops-agent-operator"
  role   = aws_iam_role.operator[0].id
  policy = data.aws_iam_policy_document.operator.json
}
