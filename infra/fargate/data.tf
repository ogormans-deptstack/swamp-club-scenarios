# Swamp's data and the code it runs, both in one encrypted bucket. The bucket has
# a KMS key of its own (about $1 a month): only roles that may use the key can
# read the data, and disabling the key locks everyone out.

resource "aws_kms_key" "data" {
  description             = "Swamp data written by the Fargate runs"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "data" {
  name          = "alias/swamp-data"
  target_key_id = aws_kms_key.data.key_id
}

module "data_bucket" {
  source = "../modules/private-bucket"

  name                              = "swamp-data-${var.account_id}" # the only bucket the permissions boundary allows
  kms_key_arn                       = aws_kms_key.data.arn
  noncurrent_version_retention_days = 30
  force_destroy                     = true # `down` deletes the run history too
}

# The behaviors, models and workflows as one archive. Its name changes with its
# contents, so each task definition runs exactly the code it was made for.
resource "aws_s3_object" "source" {
  bucket = module.data_bucket.name
  key    = "source/${var.source_hash}.tgz"
  source = "${path.module}/source.tgz"
}

# Every swamp command needs a swamp-club.com API key. scripts/aws-fargate.sh
# sets the value, so it is never in the tofu state. The name is outside swamp/*,
# which swamp-rotation can read.
resource "aws_secretsmanager_secret" "api_key" {
  name                    = "${local.name}/api-key"
  description             = "swamp-club.com API key for the Fargate runs"
  recovery_window_in_days = 0 # delete at once, so the name can be used again
}
