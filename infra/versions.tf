terraform {
  required_version = ">= 1.8"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # Pinned exactly. 6.75.0 was released 2026-12-03 (>= 2 weeks before this
      # config was written). Bump deliberately after reading the changelog.
      version = "= 6.75.0"
    }
  }
}
