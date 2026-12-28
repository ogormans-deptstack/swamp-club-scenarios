# A task uses two public images, so there is no image to build or store: one
# with the AWS CLI fetches the source archive, then the swamp one runs the workflow.

resource "aws_cloudwatch_log_group" "runs" {
  name              = "/swamp/fargate"
  retention_in_days = 14
}

resource "aws_ecs_cluster" "swamp" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "disabled" # billed per metric
  }
}

locals {
  log_configuration = { for name, job in local.jobs : name => {
    logDriver = "awslogs"
    options = {
      "awslogs-group"         = aws_cloudwatch_log_group.runs.name
      "awslogs-region"        = var.region
      "awslogs-stream-prefix" = name
    }
  } }

  workspace = [{ sourceVolume = "workspace", containerPath = "/workspace" }]

  # The swamp image runs as user 1000.
  fetch_source = <<-EOT
    aws s3 cp --only-show-errors "$SOURCE" /workspace/source.tgz
    chown -R 1000:1000 /workspace
  EOT

  # SWAMP_DATASTORE comes after the pull. Before it, swamp would install the
  # newest S3 extension by itself instead of this version. "$@" holds the job's inputs.
  # The full pull gives this new container an index of the data. Without one, every
  # step logs "Index merge failed" (swamp-club#3280). The run can do without the pull.
  # Swamp sends its usage reports from a background process, which would end with
  # the container, so with var.report_usage the container waits for it.
  run_workflow = <<-EOT
    tar -xzf source.tgz
    swamp extension pull "@swamp/s3-datastore@$S3_DATASTORE_VERSION" --yes --quiet
    export SWAMP_DATASTORE="@swamp/s3-datastore:$DATASTORE_CONFIG"
    swamp extension install
    swamp datastore sync --pull || true
    swamp workflow run "$WORKFLOW" --timeout 15m "$@"
    [ "$SWAMP_NO_TELEMETRY" = 1 ] || sleep 10
  EOT
}

resource "aws_ecs_task_definition" "job" {
  for_each = local.jobs

  family                   = "swamp-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 4096
  task_role_arn            = data.aws_iam_role.audit.arn
  execution_role_arn       = aws_iam_role.execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  volume {
    name = "workspace"
  }

  container_definitions = jsonencode([
    {
      name             = "source"
      image            = var.aws_cli_image
      essential        = false
      entryPoint       = ["sh", "-euc"]
      command          = [local.fetch_source]
      environment      = [{ name = "SOURCE", value = "s3://${module.data_bucket.name}/${aws_s3_object.source.key}" }]
      mountPoints      = local.workspace
      logConfiguration = local.log_configuration[each.key]
    },
    {
      name      = "swamp"
      image     = "swampclub/swamp:${var.swamp_version}"
      essential = true
      dependsOn = [{ containerName = "source", condition = "SUCCESS" }]

      # ECS never stops a task that hangs, so `timeout` does.
      entryPoint = ["/tini", "-s", "--", "timeout", "25m", "sh", "-euc"]
      command    = concat([local.run_workflow, "swamp"], flatten([for input in each.value.inputs : ["--input", input]]))
      environment = [
        { name = "DATASTORE_CONFIG", value = jsonencode(local.datastore) },
        { name = "S3_DATASTORE_VERSION", value = var.s3_datastore_version },
        { name = "SWAMP_MOCK", value = "false" },
        { name = "SWAMP_NO_INBOX_NOTICE", value = "1" },
        { name = "SWAMP_NO_TELEMETRY", value = var.report_usage ? "0" : "1" },
        { name = "SWAMP_NO_UPDATE_CHECK", value = "1" },
        { name = "WORKFLOW", value = each.value.workflow },
      ]
      secrets          = [{ name = "SWAMP_API_KEY", valueFrom = aws_secretsmanager_secret.api_key.arn }]
      mountPoints      = local.workspace
      logConfiguration = local.log_configuration[each.key]
    },
  ])
}

# ---------------------------------------------------------------------------
# Schedules
# ---------------------------------------------------------------------------

resource "aws_scheduler_schedule_group" "swamp" {
  name = local.name
}

resource "aws_scheduler_schedule" "job" {
  for_each = local.jobs

  name                         = each.value.workflow
  group_name                   = aws_scheduler_schedule_group.swamp.name
  description                  = each.value.description
  schedule_expression          = each.value.schedule
  schedule_expression_timezone = "Europe/London"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_ecs_cluster.swamp.arn
    role_arn = aws_iam_role.scheduler.arn

    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.job[each.key].arn
      launch_type         = "FARGATE"
      propagate_tags      = "TASK_DEFINITION"

      network_configuration {
        subnets          = data.aws_subnets.default.ids
        security_groups  = [aws_security_group.task.id]
        assign_public_ip = true # the default VPC has no NAT gateway
      }
    }

    # Retries only a task that could not be started, never a failed run.
    retry_policy {
      maximum_event_age_in_seconds = 3600
      maximum_retry_attempts       = 2
    }
  }

  depends_on = [aws_iam_role_policy.scheduler]
}

# The first version of this stack had only the audit. These keep its schedule.
moved {
  from = aws_ecs_task_definition.audit
  to   = aws_ecs_task_definition.job["audit"]
}

moved {
  from = aws_scheduler_schedule.audit
  to   = aws_scheduler_schedule.job["audit"]
}
