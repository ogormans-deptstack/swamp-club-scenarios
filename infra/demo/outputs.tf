output "db_host" {
  description = "Database hostname. scripts/aws-demo.sh passes it to swamp as SWAMP_DEMO_DB_HOST."
  value       = aws_db_instance.demo.address
}

output "db_admin_secret_arn" {
  description = "Secrets Manager secret where RDS keeps the admin password."
  value       = one(aws_db_instance.demo.master_user_secret[*].secret_arn)
}
