# Remote state (optional). State for this stack contains no secrets, but it does
# contain ARNs and policy documents, so keep it private.
#
# Bootstrap with local state first (see docs/aws-auth.md). To move it to S3:
#   1. Apply with create_tofu_state_bucket = true. `scripts/aws-fargate.sh up`
#      does that, and keeps the state of infra/fargate in the same bucket.
#   2. Use OpenTofu 1.12 or later. Older versions can't read an `aws login`
#      session here.
#   3. Uncomment this, then name the bucket on the command line, so that your
#      account ID stays out of git:
#      tofu init -migrate-state -backend-config="bucket=swamp-tofu-state-<account-id>"
#
# The bucket encrypts with KMS by itself. Don't add `encrypt = true`: without a
# key ID that asks S3 for plain AES256 instead.
#
# terraform {
#   backend "s3" {
#     key          = "swamp-club-scenarios/infra.tfstate"
#     region       = "us-east-1"
#     use_lockfile = true # S3-native locking; no DynamoDB table needed
#   }
# }
