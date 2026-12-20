# AWS Ops Agent for FinOps (preview; also announced as "AWS FinOps Agent").
#
# NOT MANAGEABLE BY OPENTOFU YET: hashicorp/aws 6.75.0 has no resource for the
# `finops-agent` service (no agent space / connection resources). The
# `aws_devopsagent_*` resources belong to the separate AWS Ops Agent (DevOps
# Agent) service and do not create a FinOps agent space. Create the agent
# space in the console - see docs/aws-auth.md "FinOps agent (manual)".
#
# Placeholder for when the provider adds support (resource name unknown):
#
# resource "aws_finopsagent_agent_space" "swamp" {
#   name               = "swamp"
#   agent_role_arn     = aws_iam_role.agent[0].arn
#   operator_role_arn  = aws_iam_role.operator[0].arn
# }
#
# What this module does manage: the dependent-service opt-ins the agent (and
# swamp-finops-ro) need, and the two service roles the console wizard can use.

resource "aws_computeoptimizer_enrollment_status" "this" {
  count = var.enable_enrollment ? 1 : 0

  status = "Active"
}

resource "aws_costoptimizationhub_enrollment_status" "this" {
  count = var.enable_enrollment ? 1 : 0
}
