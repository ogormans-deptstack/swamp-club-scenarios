# ---------------------------------------------------------------------------
# Account and identity
# ---------------------------------------------------------------------------

variable "account_id" {
  description = "12-digit ID of the standalone AWS account this stack manages."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "Home region for regional resources (SNS, KMS, CloudTrail home region, analyzers). Budgets/Cost Explorer are global."
  type        = string
  default     = "us-east-1"
}

variable "admin_principal_arn" {
  description = <<-EOT
    ARN of the single human principal allowed to assume the swamp-* workload roles.
    Not used (leave "") when human_identity_mode = "sso".
    Either the IAM role your workforce IdP federates into (human_identity_mode = "saml_federated"),
    e.g. arn:aws:iam::<acct>:role/swamp-human, or the MFA-protected IAM user
    (human_identity_mode = "iam_user"), e.g. arn:aws:iam::<acct>:user/<name>. Never the root user.
  EOT
  type        = string

  validation {
    condition     = var.admin_principal_arn == "" || can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:(role|user)/.+$", var.admin_principal_arn))
    error_message = "admin_principal_arn must be an IAM role or IAM user ARN (root is not allowed), or empty in sso mode."
  }
}

variable "human_identity_mode" {
  description = <<-EOT
    How the human principal authenticates (see docs/aws-auth.md):
      saml_federated - IAM SAML federation from a workforce IdP. MFA is enforced at the IdP;
                       the IdP must send the SourceIdentity SAML attribute. Trust requires sts:SourceIdentity.
      iam_user       - One IAM user, console password + phishing-resistant MFA, no access keys,
                       CLI credentials via `aws login`. Trust requires aws:MultiFactorAuthPresent and
                       role_session_name == IAM user name.
      sso            - IAM Identity Center (organization instance). Trust allows only this account's
                       AWSReservedSSO_<permission set>_* roles (aws:PrincipalArn), for the permission
                       sets in sso_permission_set_names. MFA and sign-in policy are enforced by Identity Center.
  EOT
  type        = string
  default     = "saml_federated"

  validation {
    condition     = contains(["saml_federated", "iam_user", "sso"], var.human_identity_mode)
    error_message = "human_identity_mode must be \"saml_federated\", \"iam_user\" or \"sso\"."
  }
}

variable "github_repo" {
  description = "GitHub repository (owner/name) whose main-branch workflows may assume workload roles via OIDC."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repo))
    error_message = "github_repo must look like owner/repo."
  }
}

variable "create_github_oidc_provider" {
  description = "Create the GitHub OIDC provider. Set false and pass existing_github_oidc_provider_arn if one already exists in the account (only one per URL is allowed)."
  type        = bool
  default     = true
}

variable "existing_github_oidc_provider_arn" {
  description = "ARN of an existing token.actions.githubusercontent.com OIDC provider (used when create_github_oidc_provider = false)."
  type        = string
  default     = null
}

variable "ci_trusted_roles" {
  description = "Which workload roles GitHub Actions (main branch) may assume. Subset of: audit, rotation, health, finops. Rotation is excluded by default: any workflow or action on main could otherwise read every swamp/* secret. If CI must rotate, pin it to a GitHub environment with required reviewers first."
  type        = set(string)
  default     = ["audit", "health", "finops"]

  validation {
    condition     = alltrue([for r in var.ci_trusted_roles : contains(["audit", "rotation", "health", "finops"], r)])
    error_message = "ci_trusted_roles may only contain audit, rotation, health, finops."
  }
}

variable "ecs_trusted_roles" {
  description = "Which workload roles ECS tasks in this account may use. Subset of: audit, rotation, health, finops. `scripts/aws-fargate.sh up` sets it to [\"audit\"] in fargate.auto.tfvars."
  type        = set(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.ecs_trusted_roles : contains(["audit", "rotation", "health", "finops"], r)])
    error_message = "ecs_trusted_roles may only contain audit, rotation, health, finops."
  }
}

# ---------------------------------------------------------------------------
# Remote state
# ---------------------------------------------------------------------------

variable "create_tofu_state_bucket" {
  description = "Create the encrypted bucket swamp-tofu-state-<account_id>. infra/fargate keeps its tofu state there, and this stack can too (backend.tf). `scripts/aws-fargate.sh up` sets it in fargate.auto.tfvars."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Workload scoping
# ---------------------------------------------------------------------------

variable "log_group_arns" {
  description = "CloudWatch Logs log group ARNs swamp-health-ro may run Logs Insights queries against. Use the form arn:aws:logs:<region>:<acct>:log-group:<name>:*"
  type        = list(string)
  default     = []
}

variable "secrets_kms_key_arns" {
  description = "Customer-managed KMS keys that encrypt swamp/* secrets (empty if secrets use the AWS-managed aws/secretsmanager key)."
  type        = list(string)
  default     = []
}

variable "finops_agent_read_actions" {
  description = <<-EOT
    finops-agent:* read actions granted to swamp-finops-ro. The `finops-agent` IAM prefix is confirmed in
    https://docs.aws.amazon.com/finops-agent/latest/userguide/setting-up.html (preview; subject to change).
    Set to [] to disable FinOps-agent reads entirely.
  EOT
  type        = list(string)
  default = [
    "finops-agent:GetAgentSpace",
    "finops-agent:ListAgentSpaces",
    "finops-agent:ListAutomations",
    "finops-agent:GetAutomation",
    "finops-agent:ListTasks",
    "finops-agent:GetTask",
    "finops-agent:ListArtifacts",
    "finops-agent:GetArtifactMetadata",
    "finops-agent:GetArtifactContent",
    "finops-agent:ListConversations",
    "finops-agent:ListTurns",
    "finops-agent:GetTurn",
  ]

  validation {
    condition     = alltrue([for a in var.finops_agent_read_actions : can(regex("^finops-agent:(Get|List)[A-Za-z]+$", a))])
    error_message = "finops_agent_read_actions may only contain finops-agent:Get*/List* actions."
  }
}

# ---------------------------------------------------------------------------
# Cost controls
# ---------------------------------------------------------------------------

variable "monthly_budget_usd" {
  description = "Monthly cost budget in USD. Reaching 100% (actual) triggers the kill-switch budget action."
  type        = number
  default     = 50

  validation {
    condition     = var.monthly_budget_usd > 0
    error_message = "monthly_budget_usd must be positive."
  }
}

variable "daily_budget_usd" {
  description = "Daily cost budget in USD (alerts only, no action)."
  type        = number
  default     = 5

  validation {
    condition     = var.daily_budget_usd > 0
    error_message = "daily_budget_usd must be positive."
  }
}

variable "alert_email" {
  description = "Email address for budget and anomaly alerts (SNS subscription must be confirmed from the inbox)."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alert_email))
    error_message = "alert_email must be a valid email address."
  }

  validation {
    condition     = !can(regex("@example\\.(com|net|org)$", lower(var.alert_email)))
    error_message = "alert_email in infra/terraform.tfvars is still an example address, so no cost alert would reach anyone. Put your own there."
  }
}

variable "anomaly_threshold_usd" {
  description = "Minimum absolute total impact (USD) of a cost anomaly before an alert is sent."
  type        = number
  default     = 5
}

variable "enable_cost_anomaly_detection" {
  description = "Create the anomaly monitors and their alert. They need Cost Explorer, which AWS switches on (up to 24h) when the account's first budget is created, so leave this false on the first apply. `scripts/aws-login.sh bootstrap` sets it in cost-explorer.auto.tfvars."
  type        = bool
  default     = false
}

variable "create_service_anomaly_monitor" {
  description = "Create a DIMENSIONAL/SERVICE anomaly monitor. Only one is allowed per account; set false if AWS already created a default services monitor and pass its ARN in existing_service_anomaly_monitor_arn."
  type        = bool
  default     = true
}

variable "existing_service_anomaly_monitor_arn" {
  description = "ARN of an existing DIMENSIONAL/SERVICE anomaly monitor to subscribe to (when create_service_anomaly_monitor = false)."
  type        = string
  default     = null
}

variable "activate_cost_allocation_tag" {
  description = "Activate swamp-managed as a cost allocation tag. Only works after the tag has appeared in billing data (up to 24h after first tagged resource); leave false on first apply."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------------------
# Detective controls
# ---------------------------------------------------------------------------

variable "cloudtrail_log_retention_days" {
  description = "Days to retain CloudTrail log objects in S3 before expiry."
  type        = number
  default     = 365
}

variable "unused_access_age_days" {
  description = "Days of inactivity before Access Analyzer flags unused access."
  type        = number
  default     = 90
}

# ---------------------------------------------------------------------------
# FinOps agent prerequisites
# ---------------------------------------------------------------------------

variable "enable_optimization_enrollment" {
  description = "Opt the account into Compute Optimizer and Cost Optimization Hub (prerequisites for swamp-finops-ro and the FinOps agent)."
  type        = bool
  default     = true
}

variable "create_finops_agent_service_roles" {
  description = "Pre-create the FinOps agent's agent/operator service roles (trusting finops-agent.amazonaws.com) so the console wizard can select them."
  type        = bool
  default     = true
}

variable "extra_tags" {
  description = "Additional tags applied to every resource (swamp-managed=true is always added and cannot be overridden)."
  type        = map(string)
  default     = {}
}

variable "sso_permission_set_names" {
  description = "sso mode only: IAM Identity Center permission set names whose AWSReservedSSO_<name>_* roles may assume the swamp-* roles. Prefer a dedicated, narrow permission set (e.g. SwampOperator) over AWSAdministratorAccess once one exists."
  type        = list(string)
  default     = ["AWSAdministratorAccess"]

  validation {
    condition     = alltrue([for n in var.sso_permission_set_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,32}$", n))])
    error_message = "sso_permission_set_names entries must be valid permission set names (no wildcards)."
  }
}

variable "enable_account_wide_controls" {
  description = "Create account-wide detective controls (CloudTrail trail + IAM Access Analyzer). Set false in a shared account where the organization already manages them."
  type        = bool
  default     = true
}

variable "budget_scope" {
  description = "account (dedicated account) or swamp_tag (shared account: budgets and the kill-switch only count swamp-managed=true tagged spend; requires activate_cost_allocation_tag)."
  type        = string
  default     = "account"

  validation {
    condition     = contains(["account", "swamp_tag"], var.budget_scope)
    error_message = "budget_scope must be \"account\" or \"swamp_tag\"."
  }
}

variable "account_alert_budget_usd" {
  description = "Alert-only account-wide monthly budget in USD (no kill-switch). 0 disables it. Useful in shared accounts."
  type        = number
  default     = 0

  validation {
    condition     = var.account_alert_budget_usd >= 0
    error_message = "account_alert_budget_usd must be >= 0."
  }
}

variable "enable_unused_access_analyzer" {
  description = "IAM Access Analyzer unused-access analyzer (paid per role/user per month). Disable on free/credit-limited accounts."
  type        = bool
  default     = true
}

variable "cloudtrail_use_kms" {
  description = "Customer-managed KMS key for CloudTrail logs (~$1/month). false = SSE-S3 (free), still encrypted at rest."
  type        = bool
  default     = true
}

variable "budget_include_credits" {
  description = "Count credits/refunds in budgets. Keep false so free-plan or promotional credits can't hide real usage."
  type        = bool
  default     = false
}
