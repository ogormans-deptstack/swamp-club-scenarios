#!/usr/bin/env bash
# Tests for scripts/aws-login.sh using a stub `aws` on PATH (no AWS access).
# Run: bash scripts/aws-login_test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT/scripts/aws-login.sh"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin"
pass=0; fail=0

# Stub aws: behaviour driven by STUB_* env vars.
cat > "$WORK/bin/aws" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  --version) echo "aws-cli/${STUB_VERSION:-2.33.1} Python/3.12 Darwin/27 source/arm64" ;;
  login*) # like the real CLI: point the profile at whoever the browser is signed in as
    if [[ "${STUB_ARN:-}" == *:root ]]; then
      sed "s#^login_session = .*#login_session = $STUB_ARN#" "$AWS_CONFIG_FILE" > "$AWS_CONFIG_FILE.new" && cat "$AWS_CONFIG_FILE.new" > "$AWS_CONFIG_FILE"
    fi ;;
  "configure get role_session_name"*) sed -nE 's/^role_session_name = (.+)$/\1/p' "$AWS_CONFIG_FILE" | head -n1 ;;
  logout*|"sso login"*|"sso logout"*) exit 0 ;;
  *"get-caller-identity"*"Account"*) echo "${STUB_ACCOUNT:-111122223333}" ;;
  *"get-caller-identity"*"Arn"*)
    prof="$(sed -nE 's/.*--profile ([^ ]+).*/\1/p' <<<"$*")"
    if [[ "$prof" == swamp-admin || "$prof" == corp-sso ]]; then echo "${STUB_ARN:-arn:aws:iam::111122223333:user/alice}"
    else echo "arn:aws:sts::111122223333:assumed-role/${prof}/alice"; fi ;;
  *"list-access-keys"*) echo "${STUB_KEYS:-0}" ;;
  "ce get-cost-and-usage"*) # like the real CLI: a blank line, then the reason
    if [[ -n "${STUB_CE_ERROR:-}" ]]; then printf '\n%s\n' "$STUB_CE_ERROR" >&2; exit 254; fi
    grep -qE 'Start=[0-9]{4}-[0-9]{2}-[0-9]{2},End=[0-9]{4}-[0-9]{2}-[0-9]{2} ' <<<"$*" || { echo "bad dates: $*" >&2; exit 252; } ;;
  "ce get-anomaly-monitors"*) [[ -z "${STUB_NO_MONITORS:-}" ]] || { echo "refused" >&2; exit 254; }; echo "${STUB_MONITOR:-None}" ;;
  "ecs describe-clusters"*) echo "${STUB_CLUSTER:-None}" ;;
  "iam attach-user-policy"*|"iam detach-user-policy"*|"iam list-attached-user-policies"*) ;;
  *) echo "unexpected aws call: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$WORK/bin/aws"
# Stub tofu so tests never depend on (or run) a real OpenTofu install.
printf '#!/usr/bin/env bash\necho "stub tofu must not be invoked: $*" >&2; exit 9\n' > "$WORK/bin/tofu"
chmod +x "$WORK/bin/tofu"

run() { PATH="$WORK/bin:$PATH" AWS_CONFIG_FILE="$WORK/config" AWS_SHARED_CREDENTIALS_FILE="$WORK/creds" \
  env -u AWS_ACCESS_KEY_ID bash "$SCRIPT" "$@" 2>&1; }
env_run() { local kv="$1"; export "${kv?}"; run login; local c=$?; unset "${kv%%=*}"; return $c; }
check() { # check "<name>" <expected-exit> "<substring>" -- cmd...
  local name="$1" want="$2" needle="$3"; shift 4
  local out code; out="$("$@")"; code=$?
  if [[ $code -eq $want && "$out" == *"$needle"* ]]; then pass=$((pass+1)); printf 'ok   %s\n' "$name"
  else fail=$((fail+1)); printf 'FAIL %s (exit %s, want %s)\n%s\n' "$name" "$code" "$want" "$out"; fi
}

printf '[default]\nregion = eu-west-1\n' > "$WORK/config"
check "configure rejects bad account" 1 "12 digits" -- run configure --account-id 12 --mode saml
check "iam_user needs --user" 1 "--user" -- run configure --account-id 111122223333 --mode iam_user
check "configure writes block" 0 "wrote swamp profiles" -- run configure --account-id 111122223333 --mode iam_user --user alice
check "keeps existing profiles" 0 "region = eu-west-1" -- cat "$WORK/config"
check "role_session_name pinned" 0 "role_session_name = alice" -- cat "$WORK/config"
run configure --account-id 111122223333 --mode iam_user --user alice >/dev/null
check "configure is idempotent" 0 "1" -- bash -c "grep -c 'BEGIN\|>>> swamp-club' '$WORK/config'"
check "config is private" 0 "600" -- bash -c "stat -f %Lp '$WORK/config' 2>/dev/null || stat -c %a '$WORK/config'"

check "login happy path" 0 "has no access keys" -- run login
check "old CLI refused" 1 "too old" -- env_run STUB_VERSION=2.31.9
check "wrong account refused" 1 "expected 111122223333" -- env_run STUB_ACCOUNT=999988887777
check "root refused" 1 "sign in as the IAM user alice" -- env_run STUB_ARN=arn:aws:iam::111122223333:root
check "root login is undone" 0 "login_session = arn:aws:iam::111122223333:user/alice" -- grep login_session "$WORK/config"
check "access keys refused" 1 "access key(s)" -- env_run STUB_KEYS=1
printf '[default]\naws_access_key_id = AKIAEXAMPLEEXAMPLE00\n' > "$WORK/creds"
check "static keys warned" 0 "static access keys" -- run login
rm -f "$WORK/creds"
check "env key refused" 1 "AWS_ACCESS_KEY_ID" -- bash -c "PATH='$WORK/bin:$PATH' AWS_CONFIG_FILE='$WORK/config' AWS_ACCESS_KEY_ID=x bash '$SCRIPT' login 2>&1"
check "verify all roles" 0 "ok    swamp-finops-ro" -- run verify

# --- bootstrap and finish-bootstrap, in a copy of the repo so nothing is written to the real infra/
INFRA="$WORK/repo/infra"; SETTINGS="$INFRA/cost-explorer.auto.tfvars"
mkdir -p "$WORK/repo/scripts" "$INFRA/demo"; cp "$SCRIPT" "$WORK/repo/scripts/"
in_copy() { SCRIPT="$WORK/repo/scripts/aws-login.sh" SWAMP_ASSUME_YES=1 run "$@"; }
check "bootstrap needs tfvars" 1 "terraform.tfvars" -- in_copy bootstrap
echo 'account_id = "111122223333"' > "$INFRA/terraform.tfvars"
cat > "$WORK/bin/tofu" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  init*|plan*|*"demo state list") ;;
  apply*) echo "stub apply" ;;
  *"infra state list") echo "${STUB_STATE:-module.cost_controls.aws_budgets_budget.monthly}" ;;
  "output -raw human_policy_arn") printf 'arn:aws:iam::111122223333:policy/swamp-human' ;;
  *) echo "unexpected tofu call: $*" >&2; exit 9 ;;
esac
EOF
export STUB_NO_MONITORS=1 STUB_CE_ERROR="An error occurred (AccessDeniedException) when calling the GetCostAndUsage operation: User not enabled for cost explorer access"
check "new account: bootstrap goes on without anomaly detection" 0 "stub apply" -- in_copy bootstrap
check "and says why" 0 "not ready: An error occurred (AccessDeniedException)" -- in_copy bootstrap
check "and leaves it out for tofu" 0 "enable_cost_anomaly_detection = false" -- cat "$SETTINGS"
unset STUB_NO_MONITORS
STUB_CE_ERROR="An error occurred (DataUnavailableException) when calling the GetCostAndUsage operation: Data is not available."
check "Cost Explorer is on but still loading: left out too" 0 "not ready: An error occurred (DataUnavailable" -- in_copy bootstrap
export STUB_MONITOR=$'arn:aws:ce::111122223333:anomalymonitor/made-by-aws\tDefault-Services-Monitor'
check "AWS has made its monitor: bootstrap goes on" 0 "stub apply" -- in_copy bootstrap
check "and adds anomaly detection, even while data loads" 0 "enable_cost_anomaly_detection = true" -- cat "$SETTINGS"
check "and reuses that monitor" 0 'existing_service_anomaly_monitor_arn = "arn:aws:ce::111122223333:anomalymonitor/made-by-aws"' -- cat "$SETTINGS"
STUB_MONITOR=$'arn:aws:ce::111122223333:anomalymonitor/ours\tswamp-services'
check "our own monitor exists: bootstrap goes on" 0 "stub apply" -- in_copy bootstrap
check "and keeps it, whatever Cost Explorer answers" 0 "enable_cost_anomaly_detection = true" -- cat "$SETTINGS"
check "and keeps managing it" 1 "" -- grep service_anomaly_monitor "$SETTINGS"
unset STUB_MONITOR STUB_CE_ERROR
check "Cost Explorer is on and AWS made no monitor" 0 "stub apply" -- in_copy bootstrap
check "adds anomaly detection" 0 "enable_cost_anomaly_detection = true" -- cat "$SETTINGS"
check "and creates that monitor itself" 1 "" -- grep service_anomaly_monitor "$SETTINGS"
finish_warning() { in_copy finish-bootstrap | grep "Cost Anomaly Detection is not set up"; }
check "finish-bootstrap says it is still missing" 0 "aws-login.sh bootstrap" -- finish_warning
export STUB_STATE='module.cost_controls.aws_ce_anomaly_subscription.alerts[0]'
check "and is quiet once it is there" 1 "" -- finish_warning
unset STUB_STATE
fargate_warning() { in_copy finish-bootstrap | grep "Fargate stack stays"; }
check "finish-bootstrap is quiet without a Fargate stack" 1 "" -- fargate_warning
export STUB_CLUSTER=ACTIVE
check "and says what stays when there is one" 0 "aws-fargate.sh down" -- fargate_warning
unset STUB_CLUSTER

# --- sso mode (fresh config with an existing Identity Center profile)
printf '[profile corp-sso]\nsso_session = corp\nsso_account_id = 111122223333\nsso_role_name = AWSAdministratorAccess\n' > "$WORK/config"
check "sso needs existing profile" 1 "not found" -- run configure --account-id 111122223333 --mode sso --sso-profile nope
check "sso configure" 0 "human_identity_mode = \"sso\"" -- run configure --account-id 111122223333 --mode sso --sso-profile corp-sso
check "sso: no swamp-admin profile" 1 "" -- grep -q '^\[profile swamp-admin\]' "$WORK/config"
check "sso: workloads chain from sso profile" 0 "source_profile = corp-sso" -- cat "$WORK/config"
SSO_ARN=arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_AWSAdministratorAccess_abc/alice@example.com
check "sso login happy path" 0 "signed in as $SSO_ARN" -- env_run STUB_ARN=$SSO_ARN
check "sso rejects non-SSO session" 1 "not an IAM Identity Center session" -- run login
export STUB_ARN=$SSO_ARN
check "sso finish-bootstrap is guidance only" 0 "nothing to detach" -- run finish-bootstrap
unset STUB_ARN

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
