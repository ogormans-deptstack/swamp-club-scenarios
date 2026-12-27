output "run_task" {
  description = "Request for `aws ecs run-task --cli-input-json`, with the same settings as the schedules. Name the task with --task-definition."
  value = jsonencode({
    cluster       = aws_ecs_cluster.swamp.name
    launchType    = "FARGATE"
    propagateTags = "TASK_DEFINITION"
    networkConfiguration = {
      awsvpcConfiguration = {
        subnets        = data.aws_subnets.default.ids
        securityGroups = [aws_security_group.task.id]
        assignPublicIp = "ENABLED"
      }
    }
  })
}
