#!/usr/bin/env bash
# Creates the behavior instances that two workflows pick by input:
#   credential-rotation     --input environment=development|production
#   health-check-and-alert  --input mockScenario=lagging|degraded|outage
# Safe to re-run: instances and vault keys that already exist are left alone.
#
# Stop `swamp serve` first. While it runs it holds the datastore's write lock.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

readonly TYPES="@swamp-club-scenarios"
readonly SERVICES='[{"service_name":"api-gateway","url":"https://api.example.com/health"},{"service_name":"auth-service","url":"https://auth.example.com/health"},{"service_name":"data-service","url":"https://data.example.com/health"}]'
readonly DB_URL="\${{ vault.get(default, HEALTH_DB_PRIMARY_URL) }}"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }

create() { # create <type> <name> [--global-arg key=value]...
  local type="$1" name="$2"
  shift 2
  if [[ -n "$(find models -type f -name "${name}.yaml")" ]]; then
    info "${name} already exists"
    return
  fi
  swamp behavior create "${TYPES}/${type}" "$name" "$@"
}

put_placeholder() { # put_placeholder <key>: a dummy that is enough for mock mode
  local keys
  keys="$(swamp vault list-keys default --json)"
  if [[ "$keys" == *"\"$1\""* ]]; then
    info "vault key $1 already exists"
    return
  fi
  swamp vault put default "$1=mock-only-placeholder"
}

create_rotation() { # create_rotation <environment> <admin password key>
  local target="$1" admin_key="$2"
  local secret=(
    --global-arg "secretId=swamp/${target}/app-db"
    --global-arg "environment=${target}"
    --global-arg "dbUser=app_user"
    --global-arg "region=us-east-1"
  )
  local db=(
    "${secret[@]}"
    --global-arg "dbHost=app-db.${target}.internal"
    --global-arg "dbName=app"
    --global-arg "dbPort:json=5432"
    --global-arg "sslMode=verify-full"
  )
  local admin=(
    "${db[@]}"
    --global-arg "adminUser=swamp_rotator"
    --global-arg "adminPassword=\${{ vault.get(default, ${admin_key}) }}"
  )
  put_placeholder "$admin_key"
  create rotation/generate-secret "rotation-secret-${target}" "${secret[@]}"
  create rotation/rotate-db-password "rotation-db-${target}" "${admin[@]}"
  create rotation/update-app-config "rotation-config-${target}" "${secret[@]}"
  create rotation/test-connection "rotation-test-${target}" "${db[@]}"
  create rotation/rollback "rotation-rollback-${target}" "${admin[@]}"
  create rotation/notify-slack "rotation-notify-${target}" \
    --global-arg "environment=${target}" --global-arg "appName=app"
}

create_health() { # create_health <mock scenario>
  local scenario="$1"
  # The lagging fixture only delays replicas, so the set needs one.
  local databases="[{\"db_name\":\"primary\",\"role\":\"primary\",\"connectionString\":\"${DB_URL}\"},{\"db_name\":\"replica\",\"role\":\"replica\",\"connectionString\":\"${DB_URL}\"}]"
  create health/check-http "health-http-${scenario}" \
    --global-arg "services:json=${SERVICES}" --global-arg "mockScenario=${scenario}"
  create health/check-database "health-db-${scenario}" \
    --global-arg "databases:json=${databases}" --global-arg "mockScenario=${scenario}"
  create health/check-logs "health-logs-${scenario}" \
    --global-arg "logGroups:json=[\"/swamp/demo/app\"]" --global-arg "mockScenario=${scenario}"
  create health/correlate "health-correlate-${scenario}" \
    --global-arg "httpBehavior=health-http-${scenario}" \
    --global-arg "dbBehavior=health-db-${scenario}" \
    --global-arg "logsBehavior=health-logs-${scenario}"
}

command -v swamp >/dev/null || die "swamp is not on PATH"
if curl -fs -m 2 -o /dev/null http://127.0.0.1:9090/health; then
  die "swamp serve is running and holds the write lock. Stop it (Ctrl-C), run this again, then restart it."
fi

create_rotation development RDS_ADMIN_PASSWORD_DEVELOPMENT
create_rotation production RDS_ADMIN_PASSWORD_PRODUCTION
create_health lagging
create_health degraded
create_health outage

info "Checking every instance and workflow"
swamp behavior validate
swamp workflow validate
