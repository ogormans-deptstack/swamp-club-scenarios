#!/usr/bin/env bash
# Tests for scripts/aws-demo.sh with stub commands on PATH (no AWS, database or swamp needed).
# Run: bash scripts/aws-demo_test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export WORK
mkdir -p "$WORK/bin" "$WORK/repo/scripts" "$WORK/repo/infra/demo"
cp "$ROOT/scripts/aws-demo.sh" "$ROOT/scripts/aws-login.sh" "$WORK/repo/scripts/" # a copy, so nothing is written to the repo
pass=0; fail=0

stub() { # stub <command>: the body comes from stdin, and every call is logged
  { echo "#!/usr/bin/env bash"; echo "echo \"$1 \$*\" >> \"$WORK/calls\""; cat; } > "$WORK/bin/$1"
  chmod +x "$WORK/bin/$1"
}

stub aws <<'EOS'
case "$*" in
  --version) echo "aws-cli/2.33.1 Python/3.12 Darwin/27 source/arm64" ;;
  "configure get role_arn --profile swamp-health-ro") echo "arn:aws:iam::111122223333:role/swamp-health-ro" ;;
  "configure get source_profile --profile swamp-health-ro") echo "swamp-admin" ;;
  *get-caller-identity*Account*) echo "${STUB_ACCOUNT:-111122223333}" ;;
  *get-caller-identity*swamp-admin*Arn*) echo "arn:aws:iam::111122223333:user/alice" ;;
  *get-caller-identity*Arn*) p="$(sed -nE 's/.*--profile ([^ ]+).*/\1/p' <<<"$*")"; echo "arn:aws:sts::111122223333:assumed-role/${p}/alice" ;;
  "iam get-role"*) [[ "${STUB_ADMIN:-yes}" == yes ]] || { echo "An error occurred ($STUB_ADMIN)" >&2; exit 254; } ;;
  *"get-secret-value --secret-id arn:admin-secret "*) echo '{"username":"swamp_rotator","password":"ADMIN-SECRET"}' ;;
  *"get-secret-value --secret-id swamp/staging/app-db "*) cat "$WORK/app-secret" 2>/dev/null || { echo "ResourceNotFoundException" >&2; exit 254; } ;;
  *"put-secret-value --secret-id swamp/staging/app-db --secret-string file:///dev/stdin") cat > "$WORK/app-secret" ;;
  *) echo "unexpected aws call: $*" >&2; exit 9 ;;
esac
EOS
stub tofu <<'EOS'
printf 'tofu-env %s %s %s\n' "${AWS_PROFILE:-}" "${TF_VAR_account_id:-}" "${TF_VAR_client_cidr:-}" >> "$WORK/calls"
shift # -chdir=...
case "$*" in
  "init -input=false") ;;
  apply) [[ "${STUB_APPLY:-ok}" == ok ]] || exit 1; touch "$WORK/up" ;;
  destroy) rm -f "$WORK/up" ;;
  "state list") [[ -e "$WORK/up" ]] && echo aws_db_instance.demo ;;
  "output -raw db_host") [[ -e "$WORK/up" ]] && printf 'db.test' ;;
  "output -raw db_admin_secret_arn") printf 'arn:admin-secret' ;;
  *) echo "unexpected tofu call: $*" >&2; exit 9 ;;
esac
EOS
stub deno <<'EOS'
case "$1" in
  eval) grep -q ADMIN-SECRET && echo ADMIN-SECRET ;;
  run) cat > "$WORK/db-input"; exit "${STUB_DB:-0}" ;;
esac
EOS
stub swamp <<'EOS'
case "$*" in
  "vault put default "*" --force") cat > "$WORK/vault-$4" ;;
  "workflow run "*) echo "mock=${SWAMP_MOCK:-} profile=${AWS_PROFILE:-} host=${SWAMP_DEMO_DB_HOST:-none} ca=${SWAMP_RDS_CA_BUNDLE:-none} server=${SWAMP_SERVE_URL:-none} | $*" ;;
  *) echo "unexpected swamp call: $*" >&2; exit 9 ;;
esac
EOS
stub curl <<'EOS'
case "$*" in
  *127.0.0.1:9090/health) exit "${STUB_SERVE:-7}" ;;
  *checkip.amazonaws.com) echo "${STUB_IP:-203.0.113.7}" ;;
  *global-bundle.pem) while [[ "$1" != -o ]]; do shift; done; echo CERTS > "$2" ;;
  *) echo "unexpected curl call: $*" >&2; exit 9 ;;
esac
EOS

export AWS_CONFIG_FILE="$WORK/config" AWS_SHARED_CREDENTIALS_FILE="$WORK/creds" PATH="$WORK/bin:$PATH"
run() { bash "$WORK/repo/scripts/aws-demo.sh" "$@" 2>&1; }
with() { local kv="$1"; shift; env "$kv" bash "$WORK/repo/scripts/aws-demo.sh" "$@" 2>&1; }
check() { # check "<name>" <expected-exit> "<substring>" -- cmd...
  local name="$1" want="$2" needle="$3"; shift 4
  local out code; out="$("$@")"; code=$?
  if [[ $code -eq $want && "$out" == *"$needle"* ]]; then pass=$((pass+1)); printf 'ok   %s\n' "$name"
  else fail=$((fail+1)); printf 'FAIL %s (exit %s, want %s)\n%s\n' "$name" "$code" "$want" "$out"; fi
}
declined() { # exit code of an up whose plan was declined, or 5 if it warned about costs
  local out code
  out="$(with STUB_APPLY=no up)"; code=$?
  [[ "$out" != *"costs money"* ]] || code=5
  return $code
}
finish() { bash "$WORK/repo/scripts/aws-login.sh" finish-bootstrap 2>&1; }
password_in() { sed -nE 's/.*"username":"'"$2"'","password":"([^"]+)".*/\1/p' "$1"; }

bash "$WORK/repo/scripts/aws-login.sh" configure --account-id 111122223333 --mode iam_user --user alice 2>/dev/null

# --- nothing is created unless everything is in place
check "no command prints usage" 2 "aws-demo.sh up" -- run
check "up refuses while swamp serve runs" 1 "swamp serve is running" -- with STUB_SERVE=0 up
check "up refuses the wrong account" 1 "expected 111122223333" -- with STUB_ACCOUNT=999988887777 up
check "up needs administrator access" 1 "cannot act as administrator" -- with STUB_ADMIN=AccessDenied up
check "down before bootstrap says so" 1 "roles do not exist yet" -- with STUB_ADMIN=NoSuchEntity down
check "up needs an IPv4 address" 1 "expected an IPv4 address" -- with STUB_IP=2001:db8::1 up
check "none of these reached tofu" 1 "" -- grep -q '^tofu .* apply' "$WORK/calls"
check "declined plan leaves no cost warning" 1 "" -- declined
check "rotation needs up first" 1 "no demo database" -- run run rotation

# --- up
check "up warns when setup stops halfway" 1 "costs money" -- with STUB_DB=1 up
check "up succeeds when run again" 0 "ready" -- run up
check "tofu gets profile, account and one address" 0 "" -- grep -qx 'tofu-env swamp-admin 111122223333 203.0.113.7/32' "$WORK/calls"
check "database setup gets both logins" 0 "" -- grep -q '"host":"db.test".*"admin":{"username":"swamp_rotator".*"app":{"username":"app_user".*"username":"health_monitor"' "$WORK/db-input"
check "vault has the admin password" 0 "ADMIN-SECRET" -- cat "$WORK/vault-RDS_ADMIN_PASSWORD"
check "vault has the monitoring URL" 0 "postgres://health_monitor:$(password_in "$WORK/db-input" health_monitor)@db.test:5432/app?sslmode=require" -- cat "$WORK/vault-HEALTH_DB_PRIMARY_URL"
before="$(password_in "$WORK/app-secret" app_user)"
check "app password is 48 random characters" 0 "48" -- bash -c "printf %s '$before' | wc -c"
run up >/dev/null
check "up again keeps the app password" 0 "$before" -- cat "$WORK/app-secret"
check "no password is ever an argument" 1 "" -- grep -E "ADMIN-SECRET|$before|$(password_in "$WORK/db-input" health_monitor)" "$WORK/calls"

# --- run
check "run needs a name" 1 "say what to run" -- run run
check "run refuses while swamp serve runs" 1 "swamp serve is running" -- with STUB_SERVE=0 run audit
check "audit is real, read-only role, no database" 0 "mock=false profile=swamp-audit-ro host=none ca=none server=none | workflow run cloud-resource-audit" -- run run audit
check "finops uses its own role" 0 "mock=false profile=swamp-finops-ro host=none ca=none server=none | workflow run cost-guard-daily" -- run run finops
check "health uses its own role" 0 "profile=swamp-health-ro host=db.test" -- run run health
check "rotation gets host and certificates" 0 "mock=false profile=swamp-rotation host=db.test ca=$WORK/repo/infra/demo/rds-ca-bundle.pem server=none | workflow run credential-rotation --input environment=staging" -- run run rotation
check "a server URL cannot redirect a real run" 0 "server=none" -- with SWAMP_SERVE_URL=http://127.0.0.1:9090 run audit

# --- down
check "finish-bootstrap refuses while targets exist" 1 "aws-demo.sh down first" -- finish
check "down needs administrator access" 1 "cannot act as administrator" -- with STUB_ADMIN=AccessDenied down
check "down deletes" 0 "deleted" -- run down
check "health after down asks for up" 1 "no demo database" -- run run health

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
