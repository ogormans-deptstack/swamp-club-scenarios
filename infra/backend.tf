# Remote state (optional). State for this stack contains no secrets, but it does
# contain ARNs and policy documents, so keep it private.
#
# Bootstrap with local state first (see docs/aws-auth.md), then create the
# bucket and migrate with `tofu init -migrate-state`.
#
# terraform {
#   backend "s3" {
#     bucket       = "swamp-tofu-state-<account-id>"
#     key          = "swamp-club-scenarios/infra.tfstate"
#     region       = "us-east-1"
#     encrypt      = true
#     use_lockfile = true # S3-native locking; no DynamoDB table needed
#   }
# }
