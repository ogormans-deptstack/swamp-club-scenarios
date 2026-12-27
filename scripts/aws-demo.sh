#!/usr/bin/env bash
# Runs the workflows against real AWS, with a throwaway database for the two that need one.
#
#   scripts/aws-demo.sh up                                 # create the database, secret and log group (shows the plan, asks first)
#   scripts/aws-demo.sh run audit|finops|health|rotation   # one real run (SWAMP_MOCK=false) with the matching swamp-* role
#   scripts/aws-demo.sh down                               # delete everything `up` created (asks first)
#
# Order: aws-login.sh bootstrap, then this, then aws-login.sh finish-bootstrap. `up` and `down` need
# AdministratorAccess, which finish-bootstrap removes. audit and finops work without `up`.
# While it is up it costs about $0.60 a day. Safe to re-run `up`, for example when your IP address changes.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT_DIR
readonly DEMO_DIR="${ROOT_DIR}/infra/demo"
readonly CA_BUNDLE="${DEMO_DIR}/rds-ca-bundle.pem"
readonly CA_URL="https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem"
readonly APP_SECRET="swamp/staging/app-db"

# Only the swamp-* profiles decide which credentials are used, and runs must stay in this process:
# a run sent to `swamp serve` would silently use its mock mode.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN SWAMP_SERVE_URL SWAMP_SERVER_URL

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }
need() { command -v "$1" >/dev/null || die "$1 not found. Install it: $2"; }
demo() { tofu -chdir="$DEMO_DIR" "$@"; }
secret_value() { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text; }

require_serve_stopped() {
  if curl -fs -m 2 -o /dev/null http://127.0.0.1:9090/health; then
    die "swamp serve is running and holds the write lock. Stop it (Ctrl-C), run this again, then restart it"
  fi
}

# Checks the account, refuses root and proves that every swamp-* role can be assumed.
require_sign_in() { "${ROOT_DIR}/scripts/aws-login.sh" verify >&2; }

use_admin() {
  need aws "brew install awscli"
  local role_arn error
  role_arn="$(aws configure get role_arn --profile swamp-health-ro)" \
    || die "no swamp-* profiles in ~/.aws/config. Run scripts/aws-login.sh configure first"
  AWS_PROFILE="$(aws configure get source_profile --profile swamp-health-ro)"
  TF_VAR_account_id="$(cut -d: -f5 <<<"$role_arn")"
  export AWS_PROFILE TF_VAR_account_id AWS_REGION="us-east-1"
  if ! error="$(aws iam get-role --role-name swamp-health-ro 2>&1 >/dev/null)"; then
    [[ "$error" != *NoSuchEntity* ]] || die "the swamp-* roles do not exist yet, so there is nothing to use or delete. Run scripts/aws-login.sh bootstrap first"
    printf '%s\n' "$error" >&2
    die "$AWS_PROFILE cannot act as administrator. Sign in again (scripts/aws-login.sh login). If finish-bootstrap has already run, see docs/aws-auth.md §3.3"
  fi
}

public_ip() {
  local ip
  ip="$(curl -fsS -m 10 https://checkip.amazonaws.com)" || die "could not look up this machine's public IP address"
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "expected an IPv4 address from checkip.amazonaws.com, got: $ip"
  printf '%s' "$ip"
}

create_roles_and_store_passwords() {
  local host admin app monitor_password
  host="$(demo output -raw db_host)"
  admin="$(secret_value "$(demo output -raw db_admin_secret_arn)")"
  # The secret starts without a value. Later runs keep the one the last rotation left.
  if ! app="$(secret_value "$APP_SECRET" 2>/dev/null)"; then
    app="{\"username\":\"app_user\",\"password\":\"$(openssl rand -hex 24)\"}"
    printf '%s' "$app" \
      | aws secretsmanager put-secret-value --secret-id "$APP_SECRET" --secret-string file:///dev/stdin >/dev/null
  fi
  monitor_password="$(openssl rand -hex 24)"

  # Passwords travel on stdin, never as arguments, so they don't show up in the process list.
  info "creating the database roles"
  printf '{"host":"%s","caPath":"%s","admin":%s,"app":%s,"monitor":{"username":"health_monitor","password":"%s"}}' \
    "$host" "$CA_BUNDLE" "$admin" "$app" "$monitor_password" \
    | deno run --allow-net --allow-read --allow-env scripts/demo-db.ts

  info "storing the admin and monitoring logins in the swamp vault"
  printf '%s' "$admin" \
    | deno eval 'console.log(JSON.parse(await new Response(Deno.stdin.readable).text()).password)' \
    | swamp vault put default RDS_ADMIN_PASSWORD --force
  printf 'postgres://health_monitor:%s@%s:5432/app?sslmode=require' "$monitor_password" "$host" \
    | swamp vault put default HEALTH_DB_PRIMARY_URL --force
}

cmd_up() {
  need tofu "brew install opentofu"
  need deno "brew install deno"
  need swamp "https://swamp-club.com"
  require_serve_stopped
  require_sign_in
  use_admin
  local ip
  ip="$(public_ip)"
  export TF_VAR_client_cidr="${ip}/32"
  curl -fsS -m 60 -o "$CA_BUNDLE" "$CA_URL" || die "could not download the RDS certificate bundle from $CA_URL"

  info "the database will accept connections from $ip only"
  demo init -input=false
  trap '[[ $? -eq 0 || -z "$(demo state list 2>/dev/null)" ]] || info "stopped early, and what exists so far costs money. Fix the problem and run up again, or run down"' EXIT
  demo apply
  create_roles_and_store_passwords

  info "ready. Read-only runs first: scripts/aws-demo.sh run audit, then finops, health and rotation"
  info "this costs about \$0.60 a day until you run: scripts/aws-demo.sh down"
}

real_run() { # real_run <aws profile> <workflow> [option]...
  local profile="$1"
  shift
  info "real AWS run of $1 as $profile"
  SWAMP_MOCK=false AWS_PROFILE="$profile" swamp workflow run "$@"
}

use_database() {
  SWAMP_DEMO_DB_HOST="$(demo output -raw db_host 2>/dev/null)" \
    || die "there is no demo database. Create it first: scripts/aws-demo.sh up"
  export SWAMP_DEMO_DB_HOST SWAMP_RDS_CA_BUNDLE="$CA_BUNDLE"
}

cmd_run() {
  local what="${1:-}"
  [[ "$what" =~ ^(audit|finops|health|rotation)$ ]] || die "say what to run: audit, finops, health or rotation"
  need swamp "https://swamp-club.com"
  require_serve_stopped
  require_sign_in
  case "$what" in
    audit) real_run swamp-audit-ro cloud-resource-audit ;;
    finops) real_run swamp-finops-ro cost-guard-daily ;;
    health) use_database; real_run swamp-health-ro health-check-and-alert ;;
    rotation) use_database; real_run swamp-rotation credential-rotation --input environment=staging ;;
  esac
}

cmd_down() {
  need tofu "brew install opentofu"
  use_admin
  export TF_VAR_client_cidr="127.0.0.1/32" # required by tofu, unused when deleting
  demo init -input=false
  demo destroy
  info "deleted. The vault still holds the old passwords. They open nothing now, and mock runs need the keys to exist"
}

main() {
  local cmd="${1:-}"
  shift || true
  cd "$ROOT_DIR"
  case "$cmd" in
    up) cmd_up ;;
    run) cmd_run "$@" ;;
    down) cmd_down ;;
    *) sed -n '2,10p' scripts/aws-demo.sh; exit 2 ;;
  esac
}

main "$@"
