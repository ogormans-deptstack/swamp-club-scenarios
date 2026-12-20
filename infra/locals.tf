locals {
  managed_tag_key   = "swamp-managed"
  managed_tag_value = "true"

  common_tags = merge(var.extra_tags, {
    (local.managed_tag_key) = local.managed_tag_value
    "swamp-stack"           = "swamp-club-scenarios"
  })

  # Prefix every workload role shares; the boundary only permits
  # sts:AssumeRole into roles matching this prefix.
  role_name_prefix = "swamp-"
}
