# AWS authentication and guardrails for Swamp

Target: one **standalone** AWS account (no AWS Organizations, so no SCPs/RCPs),
four Swamp workflows (`audit`, `rotation`, `health`, `cost-guard`), one human
operator, and GitHub Actions for CI. Infrastructure lives in `infra/` (OpenTofu).

## TL;DR

| Who | How they get AWS credentials | Lifetime | Long-lived secret? |
|---|---|---|---|
| Human | Console sign-in with MFA (via workforce IdP SAML federation, or one IAM user with a passkey) then `aws login` | 15 min, auto-refreshed up to 12 h | None |
| Swamp workflow run locally | `AWS_PROFILE=swamp-<purpose>` then SDK assumes the matching role from the human session | 1 h max | None |
| GitHub Actions | OIDC token from `refs/heads/main` exchanged for a role session | 1 h max | None |
| Root user | Break-glass only. MFA on, no access keys | n/a | Password + MFA device, kept offline |

There are **no IAM access keys anywhere**: not in `~/.aws/credentials`, not in a
Swamp vault, not in workflow arguments, not in GitHub secrets.

## 0. Current target: free-plan standalone account (<ACCOUNT_ID>)

The target is a personal **AWS Free plan** (trial) account: $100 credits, which end 2027-06-20 or when spent. It's standalone, with no Organization, so:

- **Humans: `iam_user` mode.** In the console as root: add MFA (passkey) and check there are no root keys. Create one IAM user with console access only and a passkey MFA, and give it `AdministratorAccess` (temporary) and `SignInLocalDevelopmentAccess`. Then:
  ```sh
  scripts/aws-login.sh configure --account-id <ACCOUNT_ID> --mode iam_user --user <iam-user>
  # in the browser: sign out of root and sign in as the IAM user, or `aws login` will use root
  scripts/aws-login.sh login              # aws login (browser + MFA)
  # set admin_principal_arn / alert_email in infra/terraform.tfvars (TODOs)
  scripts/aws-login.sh bootstrap          # plan -> type "apply"
  scripts/aws-demo.sh up                  # throwaway database for real runs, then: run ..., down (§3.5)
  scripts/aws-login.sh finish-bootstrap   # attach least-privilege policy, detach AdministratorAccess
  ```
- **Budgets track gross usage** (`budget_include_credits = false`, the default). Otherwise the free-plan credits would net spend to ~$0, and neither the alerts nor the kill-switch would fire while the $100 is being burned. Sizing: $15/month, $1/day, anomaly alert at $2. The cost guard's own swamp budget is $15/month (metered).
- **Near-zero fixed cost:**
  - CloudTrail management events (first copy is free), with SSE-S3 instead of a KMS key (`cloudtrail_use_kms = false`).
  - The free external-access analyzer only (`enable_unused_access_analyzer = false`).
  - The SNS alerts key (one KMS key, ~$1/month) stays, because Budgets can't publish to an SNS topic encrypted with the AWS-managed key.
- **Check at first test:**
  - **Free-plan limits.** Some paid features are unavailable until you upgrade. If `tofu apply` or a service call is refused, check AWS Billing → Free plan.
  - **The free plan closes the account** when credits run out or the plan ends, unless you upgrade. The budgets email you well before that.
- The local, git-ignored `infra/terraform.tfvars` is for this account.

## 0b. Variant: a member account shared with other teams (IAM Identity Center)

Not used now. If the target is a **member account** in an AWS Organization that **other teams also use**, change these defaults:

- **Humans: IAM Identity Center SSO** (`human_identity_mode = "sso"`). The `swamp-*` roles trust only this account's `AWSReservedSSO_<permission set>_*` roles, via `aws:PrincipalArn`. Your Identity Center username is the session name in CloudTrail. Narrow `sso_permission_set_names` from `AWSAdministratorAccess` to a dedicated `SwampOperator` set when you can.
  ```sh
  aws configure sso --profile <sso-profile>     # once, in a real terminal (interactive)
  scripts/aws-login.sh configure --account-id <ACCOUNT_ID> --mode sso --sso-profile <sso-profile>
  scripts/aws-login.sh login                       # aws sso login + identity checks
  scripts/aws-login.sh bootstrap                   # tofu plan -> type "apply"
  scripts/aws-login.sh verify
  ```
- **No second CloudTrail trail or Access Analyzer** (`enable_account_wide_controls = false`). The Organization usually runs its own trail already (Control Tower does).
- **Swamp-only budgets** (`budget_scope = "swamp_tag"`):
  - The monthly and daily budgets and the IAM-deny kill-switch count only spend tagged `swamp-managed=true`, so other teams' spend can't lock swamp out.
  - An alert-only account budget (`account_alert_budget_usd`) still warns about account-wide spikes.
  - **Caveat:** cost allocation tags in an Organization are activated only from the **management account**. Until an org admin activates `swamp-managed`, the tag-scoped budgets see $0.
  - Untaggable API charges (Cost Explorer requests, Logs Insights scans) never show up in a tag filter. The in-workflow **cost-guard meter** (`budget.source: metered`) is therefore the primary control here. See docs/cost-guard.md.

## 1. Can IAM Identity Center be used? No, not for AWS account access

A standalone account can only have an **account instance** of IAM Identity
Center. AWS documents that:

> "Account instances do not support permission sets and therefore do not support access to AWS accounts."
> — https://docs.aws.amazon.com/singlesignon/latest/userguide/account-instances-identity-center.html

Account instances are only for AWS managed applications (Amazon Q, etc.).
Permission sets and account assignments, which `aws sso login` and
`sso_session` profiles need, require an **organization instance**, and that
requires AWS Organizations. So `sso-session` profiles **cannot** be used in this
setup. `docs/aws-config.example` keeps a commented `sso-session` block only for
a future migration.

> If you can accept turning this account into the management account of a
> new (free) AWS Organization, an organization instance + permission sets is
> AWS's preferred workforce model and would also give you SCPs. That changes the
> decided target, so this design does not assume it.

### Chosen fallback: console sign-in with MFA plus `aws login`, assuming per-purpose roles

Since AWS CLI 2.32.0, `aws login` exchanges an existing **console sign-in**
(root, IAM user, or **IAM-federated identity**) for short-term CLI/SDK
credentials. They last 15 minutes and refresh automatically for up to 12 hours,
with no access keys involved. The SDK for JavaScript v3 (used by Swamp
extensions) supports this provider.

- https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html
- https://docs.aws.amazon.com/sdkref/latest/guide/feature-login-credentials.html
- https://aws.amazon.com/blogs/security/simplified-developer-access-to-aws-with-aws-login/
- Required permission: AWS managed policy `SignInLocalDevelopmentAccess`
  (`signin:AuthorizeOAuth2Access`, `signin:CreateOAuth2Token`), see
  https://docs.aws.amazon.com/aws-managed-policy/latest/reference/SignInLocalDevelopmentAccess.html

The human principal (`admin_principal_arn`) is one of two kinds. Set
`human_identity_mode` to match:

| Mode | Principal | Where MFA is enforced | What the workload-role trust policy requires |
|---|---|---|---|
| **`saml_federated` (recommended)** | IAM role `swamp-human`, federated from your existing workforce IdP (Okta, Entra ID, Google Workspace) via an IAM SAML provider | At the IdP (use phishing-resistant MFA) | `sts:SourceIdentity` present **and equal to the inherited `aws:SourceIdentity`** (so it can't be self-asserted). Configure the IdP to send `https://aws.amazon.com/SAML/Attributes/SourceIdentity` (e.g. your email). It cannot be changed afterwards and it persists through role chaining. |
| `iam_user` (no IdP available) | One IAM user with a console password, a **passkey/security-key MFA**, and **no access keys** | IAM (MFA device) | `aws:MultiFactorAuthPresent = true` and `sts:RoleSessionName == ${aws:username}` (the shared config file cannot set SourceIdentity, so session-name pinning gives the CloudTrail attribution instead) |

References: SourceIdentity and role chaining,
https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_temp_control-access_monitor.html ;
`sts:RoleSessionName` / `sts:SourceIdentity` condition keys,
https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html ;
SAML federation into IAM roles,
https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_saml.html

Options considered and rejected:

- **IAM user access keys + `aws configure mfa-login`**: still needs a
  long-lived access key on disk.
- **IAM Roles Anywhere**: designed for workloads with X.509 certificates. For a
  human it means running a PKI and keeping a private key on a laptop. That is
  more moving parts than SAML or `aws login`, for no gain.
- **Identity Center account instance**: cannot grant account access (see above).

> **Verify on first use (`iam_user` mode only):** AWS does not explicitly
> document that `aws login` sessions for an IAM user carry
> `aws:MultiFactorAuthPresent` and `aws:username` into a subsequent
> `AssumeRole`. If `aws sts get-caller-identity --profile swamp-audit-ro`
> returns AccessDenied while `--profile swamp-admin` works, this is why. Switch
> to `saml_federated`, or as a stop-gap remove the offending condition in
> `infra/modules/workload-roles/trust.tf`. Do not "fix" it with an access key.

## 2. The model

1. **Humans** get only short-lived credentials (section 1). The day-to-day
   human policy (`tofu output human_policy_arn`) only allows assuming the four
   `swamp-*` roles plus `aws login`.
2. **Workloads** use per-purpose, least-privilege roles, each with the
   `swamp-workload-boundary` permissions boundary and `max_session_duration = 3600`:

   | Role | Allows | Notably not allowed |
   |---|---|---|
   | `swamp-audit-ro` | `ec2:Describe*`, `route53:List*`/`Get*`, and listing APIs, function URLs, AgentCore gateways and runtimes, and load balancers | Any write |
   | `swamp-rotation` | `secretsmanager:{Describe,GetSecretValue,PutSecretValue,UpdateSecretVersionStage}` on `secret:swamp/*`, `GetRandomPassword`, `rds:DescribeDBInstances`, optional `kms:Decrypt/GenerateDataKey` via Secrets Manager | `rds:ModifyDBInstance`. The Postgres password is changed with `ALTER ROLE` over SQL. |
   | `swamp-health-ro` | `logs:StartQuery` on `var.log_group_arns` only, `logs:GetQueryResults/StopQuery`, `cloudwatch:GetMetricData`, `rds:DescribeDBInstances` | Logs Insights on any other log group |
   | `swamp-finops-ro` | `ce:GetCostAndUsage/GetCostForecast/GetAnomalies(+Monitors/Subscriptions)`, `budgets:ViewBudget`, `cost-optimization-hub:List/GetRecommendation(s)`, `compute-optimizer:Get*`, `finops-agent:Get*/List*` (from `var.finops_agent_read_actions`) | Any budget/CE write |

3. **The boundary** (`infra/modules/iam-boundary`) allows only the service
   surface above, then explicitly denies the following. Explicit denies still
   apply if someone later widens an identity policy.
   - all IAM writes (`iam:Create*`, `Attach*`, `Put*`, `PassRole`, ...)
   - `organizations:*`, `account:*`
   - billing, budget, Cost Explorer, CUR, payments, tax, and Savings Plans modifications
   - `sts:AssumeRole*` into any role not named `swamp-*`
   - creating EC2/RDS/Secrets Manager/Logs/SNS/Lambda/DynamoDB resources
     without `swamp-managed=true`, and removing that tag
4. **CI** uses GitHub OIDC (`infra/modules/github-oidc`). Trust requires
   `aud = sts.amazonaws.com` and
   `sub = repo:<owner>/<repo>:ref:refs/heads/main`. Pull requests, other
   branches, tags, and forks cannot assume roles. Rotation is excluded from CI by default (any workflow or action on `main` could otherwise read every `swamp/*` secret). Narrow `ci_trusted_roles`
   (for example drop `rotation`) to keep a workflow human-only.
5. **No IAM users with access keys and no root keys.** Root has MFA. Access
   Analyzer's unused-access analyzer flags any stale credentials or roles.
6. **Secrets live only in AWS Secrets Manager** under `swamp/*`. Swamp
   workflows reference them by name. They are never copied into Swamp vaults,
   workflow arguments, tfvars, or state.
7. **Kill switch without SCPs.** `infra/modules/cost-controls` creates monthly
   and daily budgets (80% forecast and 100% actual alerts to a KMS-encrypted SNS
   topic + email), an `aws_budgets_budget_action` and, once Cost Explorer is
   on, two Cost Anomaly Detection monitors (per-service and `swamp-managed`
   tag) with an IMMEDIATE SNS subscription. At **100% actual monthly spend** the
   budget action automatically (`APPLY_IAM_POLICY`, `AUTOMATIC`) attaches the
   deny-all policy `swamp-cost-killswitch` to all four workload roles. The Budgets
   execution role can only attach or detach that one policy on those four roles.
   - Limits: Budgets evaluates spend a few times a day, so the action can lag
     real spend by hours. It stops Swamp from making calls, but it does not stop
     resources that are already running.
     If an RDS instance or EC2 fleet is the cost driver, stop it manually.
   - Reset: fix the cause, then in Billing > Budgets > `swamp-monthly` >
     Actions choose "Reverse action" (or detach `swamp-cost-killswitch` from the
     roles).
8. **Detective controls** (`infra/modules/detective`): a multi-region CloudTrail
   trail with log file validation, writing to an SSE-KMS, versioned,
   public-access-blocked, ACL-disabled, TLS-only S3 bucket with a lifecycle
   policy. IAM Access Analyzer runs as `ACCOUNT` (external access) and
   `ACCOUNT_UNUSED_ACCESS`.

## 3. Bootstrap a fresh standalone account

The first `tofu apply` needs IAM-write power, and nothing in the stack exists
yet. The sequence below keeps the root user's role to minutes and removes all
bootstrap power at the end.

### 3.1 As root (console only, once)

1. Sign in as root. Register **two** MFA devices (passkey/security key
   preferred). Confirm in Security credentials that there are **no root access
   keys**.
2. Account settings: enable **IAM user and role access to Billing
   information**, so that your own user can open the billing and Cost Explorer
   pages. The APIs don't depend on it.
3. Set alternate contacts (billing, security, operations). Optional: open Cost
   Explorer once, which switches it on. Otherwise AWS does that when `bootstrap`
   creates the first budget (§3.2).
4. Create the human principal, either:
   - **A (`saml_federated`)**: IAM > Identity providers > add SAML provider
     (upload your IdP metadata). Create role `swamp-human` whose trust allows
     `sts:AssumeRoleWithSAML`, `sts:SetSourceIdentity` and `sts:TagSession`
     from that provider, with `SAML:aud` set to the sign-in endpoint. In the
     IdP, map the role and send the `SourceIdentity` attribute. Then attach
     `AdministratorAccess` (temporary) and `SignInLocalDevelopmentAccess`.
   - **B (`iam_user`)**: IAM > Users > create user with **console access
     only** (no access keys) and register a passkey MFA. Attach
     `AdministratorAccess` (temporary), `SignInLocalDevelopmentAccess`, and an
     MFA-required policy (deny all except MFA self-management when
     `aws:MultiFactorAuthPresent` is false).
5. Sign out of root. Store the root password and MFA devices offline. Root is
   now break-glass only.

### 3.2 As the human, with temporary admin

**Scripted** (`scripts/aws-login.sh`; tested offline by `bash scripts/aws-login_test.sh`):

```sh
brew install awscli opentofu                     # aws >= 2.32.0 for `aws login`
scripts/aws-login.sh configure --account-id <12-digit-id> --mode saml        # or: --mode iam_user --user <iam-user>
scripts/aws-login.sh login              # browser + MFA; refuses root, wrong account, env/static keys, IAM users with access keys
cp infra/terraform.tfvars.example infra/terraform.tfvars   # fill in (git-ignored)
scripts/aws-login.sh bootstrap          # tofu init + plan, then asks you to type "apply"
# confirm the SNS email, create the FinOps agent space (§3.4), make the real runs (§3.5), then:
scripts/aws-login.sh finish-bootstrap   # attaches the least-privilege policy, asks you to type "detach", removes AdministratorAccess, verifies roles
scripts/aws-login.sh verify             # day to day: checks every swamp-* role can be assumed
scripts/aws-login.sh logout
```

`configure` writes only a marked, idempotent block into `~/.aws/config` (backed up first, mode 600) and never writes a credentials file.

Manual equivalent:

```sh
aws --version                     # must be >= 2.32.0
aws login --profile swamp-admin   # browser + MFA; no keys written anywhere
export AWS_PROFILE=swamp-admin
cd infra
cp terraform.tfvars.example terraform.tfvars   # fill in; file is git-ignored
tofu init                        # local state for the first apply
tofu plan -out bootstrap.tfplan
tofu apply bootstrap.tfplan
```

Afterwards:

- Confirm the SNS email subscription from your inbox, or nothing is delivered.
- Optional: move this stack's state to S3. `infra/backend.tf` has the steps.
- After roughly 24 h, once `swamp-managed` shows in Billing > Cost allocation tags,
  set `activate_cost_allocation_tag = true` and apply again. Until then the
  tag-scoped anomaly monitor sees no spend.
- **Cost Anomaly Detection** needs Cost Explorer, which AWS switches on when the
  account's first budget is created. That can take 24 hours, so the first
  `bootstrap` of a new account leaves it out and says so. Run `bootstrap` again
  later, and before `finish-bootstrap`, because it needs `AdministratorAccess`.
  - Before that, AWS answers `User not enabled for cost explorer access`, even to
    an administrator. No IAM policy changes it.
  - An account can have only one per-service monitor, and AWS makes one itself
    when Cost Explorer comes on. `bootstrap` finds it and adds our alert to it.
  - `bootstrap` writes what it found to the git-ignored
    `infra/cost-explorer.auto.tfvars`. When you run tofu by hand, set
    `enable_cost_anomaly_detection`, `create_service_anomaly_monitor` and
    `existing_service_anomaly_monitor_arn` yourself.

### 3.3 Remove bootstrap access

1. Attach the policy from `tofu output human_policy_arn` to the human principal.
2. **Detach `AdministratorAccess`** from the human principal.
3. Check: `aws iam list-attached-role-policies` (or `-user-policies`) shows
   only `swamp-human-assume-workload-roles` and `SignInLocalDevelopmentAccess`.
4. Check: `AWS_PROFILE=swamp-audit-ro aws sts get-caller-identity` returns an
   `assumed-role/swamp-audit-ro/...` ARN.

Later infrastructure changes need IAM writes again. Either re-attach
`AdministratorAccess` to the human principal for the duration of the apply (the
attach and detach are in CloudTrail, and Access Analyzer flags it if it is left
unused), or add a dedicated, OIDC-only infra deploy role for CI. The second
option is out of scope here. Never create an access key to work around this.

### 3.4 FinOps agent (manual)

AWS Ops Agent for FinOps (preview; also called "AWS FinOps Agent") **has no
OpenTofu/Terraform resource** in `hashicorp/aws` 6.75.0. The provider's
`aws_devopsagent_*` resources are for the separate AWS Ops Agent / DevOps Agent
service. The stack manages the prerequisites: the Compute Optimizer and Cost
Optimization Hub enrollments, anomaly monitors, and two service roles
(`/service-role/swamp-finops-agent` with AWS managed `FinOpsAgentAgentPolicy`,
and `/service-role/swamp-finops-agent-operator`).

1. While you still hold temporary admin, open the AWS Ops Agent for FinOps
   console in **us-east-1** and create an agent space.
2. When the wizard asks for roles, choose the existing
   `swamp-finops-agent` (agent) and `swamp-finops-agent-operator` (operator)
   from `tofu output finops_agent_service_role_arns`.
3. Optional: narrow the roles' trust `aws:SourceArn` from `agentspace/*` to the
   new agent space ARN.
4. `swamp-finops-ro` reads the agent through the `finops-agent:Get*/List*`
   actions in `var.finops_agent_read_actions`. Set that variable to `[]` to
   disable this.

IAM reference (action prefix `finops-agent`, roles, policies):
https://docs.aws.amazon.com/finops-agent/latest/userguide/setting-up.html ·
announcement: https://aws.amazon.com/about-aws/whats-new/2026/06/aws-finops-agent-preview/ ·
user guide: https://docs.aws.amazon.com/finops-agent/latest/userguide/what-is.html

### 3.5 Real runs with throwaway targets

`credential-rotation` and `health-check-and-alert` need something to act on.
`scripts/aws-demo.sh` creates it, runs the workflows for real and deletes it
again. Use it between `bootstrap` and `finish-bootstrap`: `up` and `down` need
`AdministratorAccess`. Stop `swamp serve` first, because it holds the write lock.

```sh
scripts/aws-demo.sh run audit      # read-only, needs no `up`
scripts/aws-demo.sh run finops     # read-only, needs no `up`; Cost Explorer costs $0.01 per call
scripts/aws-demo.sh up             # shows the plan and asks before creating anything
scripts/aws-demo.sh run health
scripts/aws-demo.sh run rotation
scripts/aws-demo.sh down           # shows what it deletes and asks
```

`up` applies `infra/demo/`, a separate stack with its own local state:

| Resource | Why |
|---|---|
| RDS PostgreSQL `swamp-demo` (`db.t4g.micro`, 20 GB) | Rotation changes a password on it, health checks it. Public, but only your current IP address may connect, and only with TLS. |
| Secret `swamp/staging/app-db` | The login that rotates. |
| Log group `/aws/rds/instance/swamp-demo/postgresql` | What the log check queries. A small extra policy on `swamp-health-ro` allows that. |
| Daily budget `swamp-demo-left-running` | Alerts on any day the database costs more than $0.30, which means it was left on. |

- **Cost:** about $0.60 a day at us-east-1 list prices (instance $0.016/h, public
  IPv4 $0.005/h, storage $0.115 per GB-month, two secrets at $0.40/month).
- **Free plan:** RDS allows only the micro classes and refuses longer backup
  retention, so backups are off.
- **Passwords** are never printed, passed as arguments or written to the tofu
  state. RDS keeps the admin password in Secrets Manager. `up` copies it to the
  swamp vault as `RDS_ADMIN_PASSWORD` and stores a read-only monitoring login as
  `HEALTH_DB_PRIMARY_URL`.
- **After a week,** RDS replaces the admin password. Run `up` again to refresh the
  vault. Also run it again when your IP address changes.
- **TLS:** rotation verifies the server certificate. The health probe encrypts but
  does not verify it, because its driver cannot take the RDS certificates from a
  URL. Its role can only read statistics.

### 3.6 Scheduled runs in Fargate (proof of concept)

`scripts/aws-fargate.sh up` lets the audit and the check-in run in AWS on a
schedule, with no server. [operations.md](operations.md) describes how to use it. Run it between
`bootstrap` and `finish-bootstrap`: it changes IAM, so it needs
`AdministratorAccess`. It works in two steps, and asks before each one.

**This stack** gets three additions, which stay after `down` and cost nothing:

- The encrypted bucket `swamp-tofu-state-<account_id>` (`create_tofu_state_bucket`).
  It holds the state of `infra/fargate/`, and can hold the state of this stack too.
- ECS tasks in this account may use `swamp-audit-ro` (`ecs_trusted_roles`). Starting
  a task with that role also takes `iam:PassRole`, which only an administrator and
  the scheduler have.
- The permissions boundary allows S3, for the bucket `swamp-data-<account_id>` only.

`up` writes these settings to the git-ignored `infra/fargate.auto.tfvars`, so that a
later `bootstrap` keeps them.

**`infra/fargate/`** is a separate stack:

| Resource | Why |
|---|---|
| Bucket `swamp-data-<account_id>` and its KMS key | Swamp's run history and results and the page for agents (read and write), and the code to run (read only). |
| Secret `swamp-fargate/api-key` | The swamp-club.com API key. The script stores it, so it is never printed, passed as an argument or written to the tofu state. |
| Extra policy on `swamp-audit-ro` | Access to that bucket and key, for as long as the stack exists. |
| Two task definitions and a cluster | Two public images: the AWS CLI fetches the code, then swamp runs the workflow. |
| Role `swamp-fargate-execution` | Lets ECS read the secret and write the log. |
| Role `swamp-fargate-scheduler` and two schedules | May start these two tasks and nothing else. |
| Security group | No inbound traffic, HTTPS out. |

`finish-bootstrap` warns you if the stack is still there, because deleting it needs
`AdministratorAccess` again.

## 4. How Swamp behaviors pick credentials

- Extensions build AWS SDK clients **with no explicit credentials**, so the
  SDK default provider chain applies. Behaviors never accept access keys as
  arguments, and keys are never stored in a Swamp vault.
- Pick the role per run (or per behavior instance) with `AWS_PROFILE`:

  ```sh
  aws login --profile swamp-admin                 # once per ~12 h
  AWS_PROFILE=swamp-audit-ro  swamp workflow run audit
  AWS_PROFILE=swamp-rotation  swamp workflow run rotation
  AWS_PROFILE=swamp-health-ro swamp workflow run health
  AWS_PROFILE=swamp-finops-ro swamp workflow run cost-guard
  ```

  Each profile in `docs/aws-config.example` uses `role_arn` +
  `source_profile = swamp-admin`, so the SDK calls `sts:AssumeRole` and caches
  the 1-hour session. If a tool cannot use a `login_session` profile as a
  `source_profile`, use the `credential_process` bridge profile in the example.
- In CI, `aws-actions/configure-aws-credentials` with `role-to-assume` and
  `permissions: id-token: write` exports short-lived env credentials, which the
  same default chain picks up. Do not set `AWS_PROFILE` in CI.
- Use one profile per workflow. A workflow that needs two roles has the wrong
  boundaries: split it.
- Secrets (DB passwords, the Slack webhook URL) are read at run time from
  Secrets Manager `swamp/*` by the role that needs them. They are never passed
  as arguments.

## 5. Files

- `infra/` - OpenTofu root (`versions.tf` pins `hashicorp/aws = 6.75.0`,
  `required_version >= 1.8`). Modules: `iam-boundary`, `workload-roles`,
  `github-oidc`, `cost-controls`, `detective`, `finops-agent`, `private-bucket`.
- `infra/demo/` - separate root for the throwaway targets (§3.5).
- `infra/fargate/` - separate root for the scheduled runs (§3.6), with its state in S3.
- `infra/terraform.tfvars.example` - inputs. The real `terraform.tfvars` is git-ignored.
- `docs/aws-config.example` - `~/.aws/config` template. There is no credentials file.

Small fixed costs: two KMS keys (about $1/month each), Access Analyzer unused
access (billed per analyzed role/user per month; the account has fewer than 10),
and S3 storage for CloudTrail. The first management-event trail is free.
