output "cloudtrail_bucket" {
  description = "CloudTrail log bucket name."
  value       = aws_s3_bucket.trail.id
}

output "trail_arn" {
  description = "CloudTrail trail ARN."
  value       = aws_cloudtrail.this.arn
}

output "analyzer_arns" {
  description = "Access Analyzer ARNs keyed by kind."
  value = {
    external = aws_accessanalyzer_analyzer.external.arn
    unused   = one(aws_accessanalyzer_analyzer.unused[*].arn)
  }
}
