# Proof of concept: Swamp workflows on a schedule, with no server.
#
#   EventBridge Scheduler -> Fargate task -> `swamp workflow run` -> the task ends
#
# Each job is a workflow that only reads, and runs against real AWS as
# swamp-audit-ro. Swamp's data (run history, results, cost-guard ledgers) lives
# in an encrypted bucket, so every run sees the ones before it. Nothing runs or
# bills between runs.
#
# Use scripts/aws-fargate.sh (up, run, down) instead of calling tofu here. The
# script also switches on what this needs from infra/: the bucket for this
# stack's state, and permission for ECS to use swamp-audit-ro.

provider "aws" {
  region = var.region

  # Refuse to run against any account other than the one the swamp profiles use.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      "swamp-managed" = "true"
      "swamp-stack"   = "swamp-fargate"
    }
  }
}

data "aws_partition" "current" {}

data "aws_iam_role" "audit" {
  name = "swamp-audit-ro"
}

locals {
  name      = "swamp-fargate"
  partition = data.aws_partition.current.partition

  # Each job gets a task and a schedule of its own.
  jobs = {
    audit = {
      workflow    = "cloud-resource-audit"
      description = "Read-only audit, weekday mornings"
      schedule    = "cron(0 6 ? * MON-FRI *)" # as in the workflow's own trigger, which only `swamp serve` reads
      inputs      = []
    }
    checkin = {
      workflow    = "environment-check-in"
      description = "Which APIs and MCP servers exist and who owns them, every morning"
      schedule    = "cron(30 6 * * ? *)"
      inputs      = ["publishTo=s3://${module.data_bucket.name}/${local.context_key}"]
    }
  }

  # The page checkin writes for agents. scripts/aws-fargate.sh reads it from here.
  context_key = "context/apis-and-mcp-servers.md"

  # Where Swamp keeps its data. scripts/aws-fargate.sh builds the same value, so
  # that a local swamp can read the data too.
  datastore = {
    bucket = module.data_bucket.name
    prefix = "data"
    region = var.region
  }
}

# ---------------------------------------------------------------------------
# Network: the default VPC, nothing comes in, only HTTPS goes out
# ---------------------------------------------------------------------------

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

resource "aws_security_group" "task" {
  name        = local.name
  description = "Swamp tasks: no inbound traffic, HTTPS out"
  vpc_id      = data.aws_vpc.default.id
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.task.id
  description       = "AWS APIs, container images, swamp-club.com and npm"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}
