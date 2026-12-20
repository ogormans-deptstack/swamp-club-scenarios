#!/usr/bin/env bash
# Scripted AWS login + one-time bootstrap for the Swamp scenarios account.
# Implements docs/aws-auth.md §3. Never creates, reads or stores access keys.
#
#   scripts/aws-login.sh configure --account-id 123456789012 --mode sso --sso-profile NAME   (Identity Center)
#   scripts/aws-login.sh configure --account-id 123456789012 --mode saml|iam_user [--user NAME]
#   scripts/aws-login.sh login            # aws sso login / aws login (browser + MFA), then identity checks
#   scripts/aws-login.sh verify           # assume every swamp-* workload role
#   scripts/aws-login.sh bootstrap        # first tofu apply (temporary admin), with typed confirmation
#   scripts/aws-login.sh finish-bootstrap # attach least-privilege policy, detach AdministratorAccess
#   scripts/aws-login.sh logout
#
# Env: AWS_CONFIG_FILE (default ~/.aws/config), SWAMP_ASSUME_YES=1 skips prompts (CI/tests only).
set -euo pipefail

readonly MIN_AWS_CLI="2.32.0"
DEFAULT_ADMIN_PROFILE="swamp-admin"
readonly WORKLOAD_PROFILES=(swamp-audit-ro swamp-rotation swamp-health-ro swamp-finops-ro)
readonly REGION="us-east-1"
readonly BEGIN_MARK="# >>> swamp-club-scenarios (managed by scripts/aws-login.sh) >>>"
readonly END_MARK="# <<< swamp-club-scenarios <<<"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT_DIR
readonly INFRA_DIR="${ROOT_DIR}/infra"
CONFIG_FILE="${AWS_CONFIG_FILE:-$HOME/.aws/config}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }
warn() { printf 'warning: %s\n' "$*" >&2; }

confirm() { # confirm "<prompt>" "<exact word to type>"
  [[ "${SWAMP_ASSUME_YES:-}" == "1" ]] && return 0
  local reply
  read -r -p "$1 Type '$2' to continue: " reply
  [[ "$reply" == "$2" ]] || die "aborted"
}

version_ge() { # version_ge 2.32.1 2.32.0
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]
}

require_aws_cli() {
  command -v aws >/dev/null || die "AWS CLI not found. Install it: brew install awscli"
  local v
  v="$(aws --version 2>&1 | sed -nE 's#^aws-cli/([0-9.]+).*#\1#p')"
  [[ -n "$v" ]] || die "could not parse 'aws --version'"
  version_ge "$v" "$MIN_AWS_CLI" || die "AWS CLI $v is too old; 'aws login' needs >= $MIN_AWS_CLI (brew upgrade awscli)"
}

managed_value() { # managed_value <key>  -> value from our managed header comment
  [[ -f "$CONFIG_FILE" ]] || return 1
  sed -n "/^${BEGIN_MARK//\//\\/}\$/,/^${END_MARK//\//\\/}\$/p" "$CONFIG_FILE" \
    | sed -nE "s/^# swamp-$1: (.+)$/\1/p" | head -n1
}

admin_profile() { local p; p="$(managed_value admin-profile 2>/dev/null || true)"; printf '%s' "${p:-$DEFAULT_ADMIN_PROFILE}"; }
login_mode() { managed_value mode 2>/dev/null || true; }

expected_account() {
  local a
  a="$(managed_value account-id)" || true
  [[ -n "$a" ]] || die "no managed profiles in $CONFIG_FILE; run: $0 configure --account-id <id> --mode saml|iam_user"
  printf '%s' "$a"
}

warn_on_static_keys() {
  local creds="${AWS_SHARED_CREDENTIALS_FILE:-$HOME/.aws/credentials}"
  if [[ -f "$creds" ]] && grep -qE '^\s*aws_access_key_id\s*=' "$creds"; then
    warn "$creds contains static access keys. This setup never needs them; delete them and deactivate the keys in IAM."
  fi
  if [[ -n "${AWS_ACCESS_KEY_ID:-}" ]]; then
    die "AWS_ACCESS_KEY_ID is set in the environment; unset it so profiles are used (it would override every profile)."
  fi
}

render_profiles() { # render_profiles <account> <mode> <session_name> <admin_profile>
  local acct="$1" mode="$2" session="$3" admin="$4" principal p
  printf '%s\n# swamp-account-id: %s\n# swamp-mode: %s\n# swamp-admin-profile: %s\n' "$BEGIN_MARK" "$acct" "$mode" "$admin"
  if [[ "$mode" != "sso" ]]; then # sso mode reuses the existing Identity Center profile as the base
    if [[ "$mode" == "saml" ]]; then principal="role/swamp-human"; else principal="user/${session}"; fi
    printf '[profile %s]\nlogin_session = arn:aws:iam::%s:%s\nregion = %s\n\n' "$admin" "$acct" "$principal" "$REGION"
  fi
  for p in "${WORKLOAD_PROFILES[@]}"; do
    printf '[profile %s]\nrole_arn = arn:aws:iam::%s:role/%s\nsource_profile = %s\nrole_session_name = %s\nduration_seconds = 3600\nregion = %s\n\n' \
      "$p" "$acct" "$p" "$admin" "$session" "$REGION"
  done
  printf '%s\n' "$END_MARK"
}

cmd_configure() {
  local acct="" mode="" user="" sso_profile=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --account-id) acct="${2:-}"; shift 2 ;;
      --mode) mode="${2:-}"; shift 2 ;;
      --user) user="${2:-}"; shift 2 ;;
      --sso-profile) sso_profile="${2:-}"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [[ "$acct" =~ ^[0-9]{12}$ ]] || die "--account-id must be 12 digits"
  [[ "$mode" == "saml" || "$mode" == "iam_user" || "$mode" == "sso" ]] || die "--mode must be sso, saml or iam_user"
  local admin="$DEFAULT_ADMIN_PROFILE"
  if [[ "$mode" == "sso" ]]; then
    [[ "$sso_profile" =~ ^[A-Za-z0-9_.-]+$ ]] || die "--sso-profile <existing Identity Center profile> is required for sso mode"
    grep -qE "^\[profile ${sso_profile}\]" "$CONFIG_FILE" 2>/dev/null \
      || die "profile $sso_profile not found in $CONFIG_FILE; create it first with: aws configure sso --profile $sso_profile (in a real terminal)"
    admin="$sso_profile"
  fi
  if [[ "$mode" == "iam_user" ]]; then
    [[ "$user" =~ ^[A-Za-z0-9+=,.@_-]{1,64}$ ]] || die "--user <iam-user-name> is required for iam_user mode (trust policy pins the session name to it)"
  else
    user="${user:-${USER:-swamp}}"
    [[ "$user" =~ ^[A-Za-z0-9+=,.@_-]{2,64}$ ]] || die "invalid session name: $user"
  fi
  awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0==b{skip=1} !skip{print} $0==e{skip=0}' "$CONFIG_FILE" 2>/dev/null | grep -qE '^\[profile (swamp-admin|swamp-audit-ro|swamp-rotation|swamp-health-ro|swamp-finops-ro)\]'  2>/dev/null \
    && die "$CONFIG_FILE already defines swamp-* profiles outside the managed block; remove them first"

  mkdir -p "$(dirname "$CONFIG_FILE")"
  touch "$CONFIG_FILE"; chmod 600 "$CONFIG_FILE"
  local backup tmp
  backup="${CONFIG_FILE}.bak.$(date +%Y%m%d%H%M%S)"
  cp -p "$CONFIG_FILE" "$backup"
  tmp="$(mktemp)"
  # Drop any previous managed block, then append a fresh one (idempotent).
  awk -v b="$BEGIN_MARK" -v e="$END_MARK" '$0==b{skip=1} !skip{print} $0==e{skip=0}' "$CONFIG_FILE" > "$tmp"
  { cat "$tmp"; [[ -s "$tmp" ]] && printf '\n'; render_profiles "$acct" "$mode" "$user" "$admin"; } > "$CONFIG_FILE"
  rm -f "$tmp"
  info "wrote swamp profiles to $CONFIG_FILE (backup: $backup). No credentials file is used."
  case "$mode" in
    sso) info "set human_identity_mode = \"sso\" and sso_permission_set_names in infra/terraform.tfvars" ;;
    iam_user) info "set human_identity_mode = \"iam_user\" in infra/terraform.tfvars" ;;
  esac
}

caller_arn() { aws sts get-caller-identity --profile "$1" --query Arn --output text; }
caller_account() { aws sts get-caller-identity --profile "$1" --query Account --output text; }

check_admin_identity() {
  local acct arn want
  want="$(expected_account)"
  acct="$(caller_account "$(admin_profile)")" || die "could not call sts:GetCallerIdentity as $(admin_profile); run: $0 login"
  arn="$(caller_arn "$(admin_profile)")"
  [[ "$acct" == "$want" ]] || die "signed in to account $acct but expected $want; run 'aws logout --profile $(admin_profile)' and sign in to the right account"
  [[ "$arn" != *":root" ]] || die "signed in as ROOT. Root is break-glass only (docs/aws-auth.md §3.1); sign in as the human principal"
  if [[ "$(login_mode)" == "sso" && "$arn" != *":assumed-role/AWSReservedSSO_"* ]]; then
    die "profile $(admin_profile) is not an IAM Identity Center session ($arn)"
  fi
  info "signed in as $arn"
}

check_no_access_keys() { # only meaningful for iam_user mode
  [[ "$(managed_value mode)" == "iam_user" ]] || return 0
  local user count
  user="$(caller_arn "$(admin_profile)" | sed -nE 's#^arn:aws:iam::[0-9]+:user/(.+)$#\1#p')"
  [[ -n "$user" ]] || return 0
  count="$(aws iam list-access-keys --profile "$(admin_profile)" --user-name "$user" --query 'length(AccessKeyMetadata)' --output text 2>/dev/null || echo unknown)"
  case "$count" in
    0) info "IAM user $user has no access keys (good)" ;;
    unknown) warn "could not list access keys for $user; check manually that it has none" ;;
    *) die "IAM user $user has $count access key(s). Delete them before continuing; this setup must not depend on static keys" ;;
  esac
}

cmd_login() {
  require_aws_cli; warn_on_static_keys; expected_account >/dev/null
  if [[ "$(login_mode)" == "sso" ]]; then
    info "opening the browser for IAM Identity Center sign-in (aws sso login)"
    aws sso login --profile "$(admin_profile)"
  else
    info "opening the browser for console sign-in + MFA (aws login)"
    aws login --profile "$(admin_profile)"
  fi
  check_admin_identity
  check_no_access_keys
  info "next: $0 verify   (or $0 bootstrap on a fresh account)"
}

cmd_verify() {
  require_aws_cli; check_admin_identity
  local p arn failed=0
  for p in "${WORKLOAD_PROFILES[@]}"; do
    if arn="$(caller_arn "$p" 2>/dev/null)" && [[ "$arn" == *":assumed-role/${p}/"* ]]; then
      printf '  ok    %-16s %s\n' "$p" "$arn"
    else
      printf '  FAIL  %-16s (role missing, trust mismatch, or kill-switch applied)\n' "$p"; failed=1
    fi
  done
  [[ $failed -eq 0 ]] || die "some workload roles could not be assumed (expected before the first bootstrap apply)"
}

cmd_bootstrap() {
  require_aws_cli; warn_on_static_keys
  command -v tofu >/dev/null || die "OpenTofu not found: brew install opentofu"
  check_admin_identity; check_no_access_keys
  [[ -f "$INFRA_DIR/terraform.tfvars" ]] || die "create infra/terraform.tfvars from terraform.tfvars.example first (git-ignored)"
  grep -qE "^\s*account_id\s*=\s*\"$(expected_account)\"" "$INFRA_DIR/terraform.tfvars" \
    || die "infra/terraform.tfvars account_id does not match $(expected_account)"
  AWS_PROFILE="$(admin_profile)"; export AWS_PROFILE
  (cd "$INFRA_DIR" && tofu init -input=false && tofu plan -input=false -out bootstrap.tfplan)
  confirm "Review the plan above. This applies IAM roles, budgets (with an automatic IAM-deny kill-switch), CloudTrail and anomaly monitors to account $(expected_account)." "apply"
  (cd "$INFRA_DIR" && tofu apply -input=false bootstrap.tfplan && rm -f bootstrap.tfplan)
  info "applied. Now: confirm the SNS email subscription, create the FinOps agent space (docs/aws-auth.md §3.4), then run: $0 finish-bootstrap"
}

principal_kind_and_name() { # -> "role swamp-human" | "user <name>"
  caller_arn "$(admin_profile)" | sed -nE \
    -e 's#^arn:aws:sts::[0-9]+:assumed-role/([^/]+)/.*$#role \1#p' \
    -e 's#^arn:aws:iam::[0-9]+:user/(.+)$#user \1#p'
}

cmd_finish_bootstrap() {
  require_aws_cli; check_admin_identity
  if [[ "$(login_mode)" == "sso" ]]; then
    info "sso mode: access is governed by Identity Center permission sets; nothing to detach here."
    info "least privilege: create a narrow permission set (e.g. SwampOperator) that only allows sts:AssumeRole on role/swamp-*,"
    info "assign it to yourself, then set sso_permission_set_names = [\"SwampOperator\"] and re-apply."
    cmd_verify; return
  fi
  local policy kind name admin="arn:aws:iam::aws:policy/AdministratorAccess"
  policy="$(cd "$INFRA_DIR" && AWS_PROFILE="$(admin_profile)" tofu output -raw human_policy_arn)" || die "no human_policy_arn output; run bootstrap first"
  read -r kind name <<<"$(principal_kind_and_name)"
  [[ -n "${kind:-}" && -n "${name:-}" ]] || die "could not determine the human principal from the caller ARN"
  confirm "Attach $policy to $kind $name, then DETACH AdministratorAccess (you keep only workload-role access)." "detach"
  aws iam "attach-${kind}-policy" --profile "$(admin_profile)" "--${kind}-name" "$name" --policy-arn "$policy"
  aws iam "detach-${kind}-policy" --profile "$(admin_profile)" "--${kind}-name" "$name" --policy-arn "$admin" \
    || warn "AdministratorAccess was not attached (already removed?)"
  info "remaining policies on $kind $name:"
  aws iam "list-attached-${kind}-policies" --profile "$(admin_profile)" "--${kind}-name" "$name" --query 'AttachedPolicies[].PolicyName' --output text
  cmd_verify
}

cmd_logout() {
  require_aws_cli
  if [[ "$(login_mode)" == "sso" ]]; then aws sso logout && info "logged out of Identity Center"; return; fi
  aws logout --profile "$(admin_profile)" && info "logged out; cached workload-role sessions expire within 1h"
}

main() {
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    configure) cmd_configure "$@" ;;
    login) cmd_login ;;
    verify) cmd_verify ;;
    bootstrap) cmd_bootstrap ;;
    finish-bootstrap) cmd_finish_bootstrap ;;
    logout) cmd_logout ;;
    *) sed -n '2,13p' "$0"; exit 2 ;;
  esac
}

main "$@"
