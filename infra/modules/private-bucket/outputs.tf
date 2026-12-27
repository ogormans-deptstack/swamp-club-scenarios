output "name" {
  description = "Bucket name, known once the bucket and its encryption exist."
  value       = aws_s3_bucket_server_side_encryption_configuration.this.bucket
}

output "arn" {
  description = "Bucket ARN."
  value       = aws_s3_bucket.this.arn
}
