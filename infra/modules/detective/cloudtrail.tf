# Multi-region management-event trail. The first copy of management events is
# free; cost is S3 storage + KMS requests. Data events are intentionally off.

resource "aws_cloudtrail" "this" {
  name                          = local.trail_name
  s3_bucket_name                = aws_s3_bucket.trail.id
  kms_key_id                    = var.cloudtrail_use_kms ? aws_kms_key.trail[0].arn : null
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true

  depends_on = [
    aws_s3_bucket_policy.trail,
    aws_s3_bucket_server_side_encryption_configuration.trail,
  ]
}
