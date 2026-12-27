terraform {
  required_version = ">= 1.10" # the first version with use_lockfile

  # The bucket comes from infra/ (create_tofu_state_bucket), and scripts/aws-fargate.sh
  # passes its name. It encrypts every object with KMS by itself. Don't set
  # `encrypt = true`: without a key ID that asks S3 for plain AES256 instead.
  backend "s3" {
    key          = "swamp-club-scenarios/fargate.tfstate"
    region       = "us-east-1"
    use_lockfile = true # locks in the same bucket, no DynamoDB table
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.75.0" # same pin as infra/versions.tf
    }
  }
}
