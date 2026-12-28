# Root composition for the Swamp AWS footprint in a single standalone account.
# No AWS Organizations => no SCPs. Guardrails are: a permissions boundary on
# every workload role, per-purpose least-privilege policies, and a Budgets
# action that attaches a deny-all policy when the monthly budget is exhausted.

module "iam_boundary" {
  source = "./modules/iam-boundary"

  account_id        = var.account_id
  role_name_prefix  = local.role_name_prefix
  managed_tag_key   = local.managed_tag_key
  managed_tag_value = local.managed_tag_value
}

module "github_oidc" {
  source = "./modules/github-oidc"

  create                = var.create_github_oidc_provider
  existing_provider_arn = var.existing_github_oidc_provider_arn
}

module "workload_roles" {
  source = "./modules/workload-roles"

  account_id                = var.account_id
  role_name_prefix          = local.role_name_prefix
  permissions_boundary_arn  = module.iam_boundary.policy_arn
  admin_principal_arn       = var.admin_principal_arn
  human_identity_mode       = var.human_identity_mode
  sso_permission_set_names  = var.sso_permission_set_names
  github_oidc_provider_arn  = module.github_oidc.provider_arn
  github_repo               = var.github_repo
  ci_trusted_roles          = var.ci_trusted_roles
  ecs_trusted_roles         = var.ecs_trusted_roles
  log_group_arns            = var.log_group_arns
  secrets_kms_key_arns      = var.secrets_kms_key_arns
  finops_agent_read_actions = var.finops_agent_read_actions
}

module "tofu_state_bucket" {
  source = "./modules/private-bucket"
  count  = var.create_tofu_state_bucket ? 1 : 0

  name                              = "swamp-tofu-state-${var.account_id}"
  noncurrent_version_retention_days = 90
}

module "cost_controls" {
  source = "./modules/cost-controls"

  account_id                           = var.account_id
  monthly_budget_usd                   = var.monthly_budget_usd
  daily_budget_usd                     = var.daily_budget_usd
  budget_scope                         = var.budget_scope
  account_alert_budget_usd             = var.account_alert_budget_usd
  budget_include_credits               = var.budget_include_credits
  alert_email                          = var.alert_email
  anomaly_threshold_usd                = var.anomaly_threshold_usd
  killswitch_role_names                = values(module.workload_roles.role_names)
  killswitch_role_arns                 = values(module.workload_roles.role_arns)
  managed_tag_key                      = local.managed_tag_key
  managed_tag_value                    = local.managed_tag_value
  enable_cost_anomaly_detection        = var.enable_cost_anomaly_detection
  create_service_anomaly_monitor       = var.create_service_anomaly_monitor
  existing_service_anomaly_monitor_arn = var.existing_service_anomaly_monitor_arn
  activate_cost_allocation_tag         = var.activate_cost_allocation_tag
}

module "detective" {
  source = "./modules/detective"
  count  = var.enable_account_wide_controls ? 1 : 0

  account_id             = var.account_id
  region                 = var.region
  log_retention_days     = var.cloudtrail_log_retention_days
  unused_access_age_days = var.unused_access_age_days

  enable_unused_access_analyzer = var.enable_unused_access_analyzer
  cloudtrail_use_kms            = var.cloudtrail_use_kms
}

module "finops_agent" {
  source = "./modules/finops-agent"

  account_id                = var.account_id
  enable_enrollment         = var.enable_optimization_enrollment
  create_agent_service_role = var.create_finops_agent_service_roles
}
