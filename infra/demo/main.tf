# Throwaway targets, so credential-rotation and health-check-and-alert can run
# against real AWS: one small PostgreSQL database, the secret that gets rotated,
# and the database's log group. This is a separate stack with its own state, so
# deleting it never touches the roles, budgets or trail in infra/.
#
# Use scripts/aws-demo.sh (up, run, down) instead of calling tofu here. The
# script also creates the database roles and stores the passwords swamp needs.

provider "aws" {
  region = var.region

  # Refuse to run against any account other than the one the swamp profiles use.
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      "swamp-managed" = "true"
      "swamp-stack"   = "swamp-demo"
    }
  }
}

locals {
  name = "swamp-demo"
}

# ---------------------------------------------------------------------------
# Network: the default VPC, open to one address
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

resource "aws_db_subnet_group" "demo" {
  name       = local.name
  subnet_ids = data.aws_subnets.default.ids
}

resource "aws_security_group" "db" {
  name        = "${local.name}-db"
  description = "PostgreSQL from the one machine that runs swamp"
  vpc_id      = data.aws_vpc.default.id
}

resource "aws_vpc_security_group_ingress_rule" "db" {
  security_group_id = aws_security_group.db.id
  cidr_ipv4         = var.client_cidr
  from_port         = 5432
  to_port           = 5432
  ip_protocol       = "tcp"
}

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

# Created before the database (which would otherwise create it with no expiry).
# health-logs queries it.
resource "aws_cloudwatch_log_group" "db" {
  name              = "/aws/rds/instance/${local.name}/postgresql"
  retention_in_days = 1
}

resource "aws_db_instance" "demo" {
  identifier     = local.name
  engine         = "postgres"
  engine_version = "17"
  instance_class = "db.t4g.micro" # the Free plan allows only the micro classes

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  # RDS generates the admin password and keeps it in Secrets Manager, so it
  # never appears in the tofu state.
  db_name                     = "app"
  username                    = "swamp_rotator"
  manage_master_user_password = true

  # Public, because swamp connects from a laptop. The security group admits one
  # address, and PostgreSQL 15 and later on RDS refuse connections without TLS.
  publicly_accessible    = true
  db_subnet_group_name   = aws_db_subnet_group.demo.name
  vpc_security_group_ids = [aws_security_group.db.id]

  enabled_cloudwatch_logs_exports = ["postgresql"]

  # Throwaway data: no backups to pay for, and nothing that blocks a delete.
  backup_retention_period = 0
  skip_final_snapshot     = true
  deletion_protection     = false

  # Never slide into paid Extended Support.
  engine_lifecycle_support = "open-source-rds-extended-support-disabled"

  depends_on = [aws_cloudwatch_log_group.db]
}

# The secret credential-rotation rotates. scripts/aws-demo.sh sets its first
# value, so that password is not in the tofu state either.
resource "aws_secretsmanager_secret" "app_db" {
  name                    = "swamp/staging/app-db"
  description             = "Login of app_user on the swamp demo database."
  recovery_window_in_days = 0 # delete at once, so the name can be used again
}

# ---------------------------------------------------------------------------
# Access and cost
# ---------------------------------------------------------------------------

# Lets the existing health role query this one log group while the demo is up.
resource "aws_iam_role_policy" "health_logs" {
  name = "swamp-demo-log-query"
  role = "swamp-health-ro"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "QueryDemoDatabaseLog"
      Effect   = "Allow"
      Action   = "logs:StartQuery"
      Resource = [aws_cloudwatch_log_group.db.arn, "${aws_cloudwatch_log_group.db.arn}:*"]
    }]
  })
}

data "aws_sns_topic" "cost_alerts" {
  name = "swamp-cost-alerts"
}

# A forgotten database costs too little per day to trip the $1/day budget in
# infra/, but enough to drain trial credits. A full day costs RDS about $0.46.
resource "aws_budgets_budget" "left_running" {
  name         = "swamp-demo-left-running"
  budget_type  = "COST"
  limit_amount = "0.30"
  limit_unit   = "USD"
  time_unit    = "DAILY"

  # Count usage that credits pay for, as the budgets in infra/ do.
  cost_types {
    include_credit = false
    include_refund = false
  }

  cost_filter {
    name   = "Service"
    values = ["Amazon Relational Database Service"]
  }

  notification {
    comparison_operator       = "GREATER_THAN"
    notification_type         = "ACTUAL"
    threshold                 = 100
    threshold_type            = "PERCENTAGE"
    subscriber_sns_topic_arns = [data.aws_sns_topic.cost_alerts.arn]
  }
}
