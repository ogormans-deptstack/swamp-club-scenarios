#!/usr/bin/env bash
# Proof of concept: read-only jobs run in AWS on a schedule, with no server. Fargate runs them, and Swamp's data
# and the tofu state live in encrypted S3 buckets. There are two jobs: audit, and checkin (docs/check-in.md).
#
#   scripts/aws-fargate.sh up [examples]  # create or update it (shows two plans and asks for each). With examples it
#                                         # adds four empty APIs, which are free, so that checkin has something to find
#   scripts/aws-fargate.sh run [JOB]      # start audit (or the job you name) now, and follow its log
#   scripts/aws-fargate.sh status         # did the scheduled runs work, and what did they find?
#   scripts/aws-fargate.sh context        # the page checkin last wrote for agents
#   scripts/aws-fargate.sh logs [1d]      # the logs of past runs
#   scripts/aws-fargate.sh swamp ARGS     # a local swamp command on the data in S3, for example: swamp workflow history search
#   scripts/aws-fargate.sh key            # store a new swamp-club.com API key
#   scripts/aws-fargate.sh down           # delete it, run history included (asks first)
#
# Order: aws-login.sh bootstrap, then this, then aws-login.sh finish-bootstrap. All but `status`, `swamp` and `context`
# need AdministratorAccess, which finish-bootstrap removes. The schedules keep running after that.
# Costs about $1.50 a month: $1 for the encryption key, $0.40 for the stored API key, the rest for the runs.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT_DIR
readonly INFRA_DIR="${ROOT_DIR}/infra"
readonly STACK_DIR="${INFRA_DIR}/fargate"
readonly COPY_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/swamp-fargate"
readonly REGION="us-east-1" CLUSTER="swamp-fargate" LOG_GROUP="/swamp/fargate" API_KEY_SECRET="swamp-fargate/api-key"
readonly CONTEXT_KEY="context/apis-and-mcp-servers.md" # the same as local.context_key in infra/fargate
readonly S3_DATASTORE_VERSION="2026.12.08.4" # released 2026-12-08, so two weeks old when this was written
# What a run needs. git picks the files, so nothing git-ignored is uploaded: no tofu state, tfvars or vault secrets.
readonly SOURCE_PATHS=(.swamp.yaml config deno.json deno.lock extensions models vaults workflows)
readonly READ_SUMMARY="scripts/aws-fargate.sh swamp data query 'model(\"audit-report\") && name == \"summary\"' --select content --single --json"

# Only the swamp-* profiles decide which credentials are used, and nothing here may go to a running `swamp serve`.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN SWAMP_SERVE_URL SWAMP_SERVER_URL

FOLLOW_PID="" SOURCE_HASH=""
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; [[ -z "$FOLLOW_PID" ]] || kill "$FOLLOW_PID" 2>/dev/null' EXIT

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }
need() { command -v "$1" >/dev/null || die "$1 not found. Install it: $2"; }

account_id() {
  local role_arn
  role_arn="$(aws configure get role_arn --profile swamp-audit-ro)" \
    || die "no swamp-* profiles in ~/.aws/config. Run scripts/aws-login.sh configure first"
  cut -d: -f5 <<<"$role_arn"
}

use_admin() {
  need aws "brew install awscli"
  TF_VAR_account_id="$(account_id)"
  AWS_PROFILE="$(aws configure get source_profile --profile swamp-audit-ro)"
  export AWS_PROFILE TF_VAR_account_id AWS_REGION="$REGION"
  local error
  if ! error="$(aws iam get-role --role-name swamp-audit-ro 2>&1 >/dev/null)"; then
    [[ "$error" != *NoSuchEntity* ]] || die "the swamp-* roles do not exist yet. Run scripts/aws-login.sh bootstrap first"
    printf '%s\n' "$error" >&2
    die "$AWS_PROFILE cannot act as administrator. Sign in again (scripts/aws-login.sh login). If finish-bootstrap has already run, see docs/aws-auth.md §3.3"
  fi
}

require_up() {
  aws ecs describe-clusters --clusters "$CLUSTER" --query 'clusters[0].status' --output text 2>/dev/null | grep -qx ACTIVE \
    || die "nothing is set up yet. Create it first: scripts/aws-fargate.sh up"
}

# OpenTofu before 1.12 cannot use an `aws login` session for state in S3. The AWS CLI can pass the session on,
# so tofu gets a temporary AWS config that asks the CLI for it. Your ~/.aws/config stays as it is.
tofu_in() { # tofu_in <directory> <arguments>
  printf '[profile %s]\nregion = %s\ncredential_process = env AWS_CONFIG_FILE="%s" aws configure export-credentials --profile %s --format process\n' \
    "$AWS_PROFILE" "$REGION" "${AWS_CONFIG_FILE:-$HOME/.aws/config}" "$AWS_PROFILE" > "$TMP/aws-config"
  AWS_CONFIG_FILE="$TMP/aws-config" AWS_SHARED_CONFIG_FILE="$TMP/aws-config" tofu -chdir="$1" "${@:2}"
}
stack() { tofu_in "$STACK_DIR" "$@"; }
stack_init() { stack init -input=false -reconfigure -backend-config="bucket=swamp-tofu-state-${TF_VAR_account_id}"; }

pack_source() { # writes infra/fargate/source.tgz, and sets SOURCE_HASH from the contents
  local list="$TMP/files"
  git ls-files -z --cached --others --exclude-standard -- "${SOURCE_PATHS[@]}" | LC_ALL=C sort -zu \
    | while IFS= read -r -d '' file; do [[ ! -f "$file" ]] || printf '%s\0' "$file"; done > "$list"
  # Without these two settings, tar on a Mac adds a ._ file for each one, and swamp would try to load them.
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "$STACK_DIR/source.tgz" --null -T "$list"
  SOURCE_HASH="$(xargs -0 shasum -a 256 < "$list" | shasum -a 256 | cut -c1-16)"
}

has_api_key() {
  [[ "$(aws secretsmanager describe-secret --secret-id "$API_KEY_SECRET" --query VersionIdsToStages 2>/dev/null)" == *AWSCURRENT* ]]
}

ask_api_key() {
  local key
  info "every swamp command needs a swamp-club.com API key. Create one just for this, so that you can revoke it alone:"
  info "on swamp-club.com/collectives, or with: swamp auth token create --collective NAME --scopes 'datastore:*' --name swamp-fargate"
  read -rs -p "Paste the key (it stays hidden): " key || true
  echo >&2
  [[ "$key" =~ ^swamp_[^[:space:]]+$ ]] || die "that is not a swamp-club.com API key. They start with swamp_"
  printf '%s' "$key"
}

# On stdin, never as an argument, so the key doesn't show up in the process list. tofu never sees it either.
store_api_key() {
  printf '%s' "$1" \
    | aws secretsmanager put-secret-value --secret-id "$API_KEY_SECRET" --secret-string file:///dev/stdin >/dev/null
}

# Swamp's own checks don't run a workflow's steps, so this does, here and on made-up data.
rehearse() { # rehearse <workflow> [option]...
  info "trying $1 on made-up data first"
  if ! SWAMP_MOCK=true swamp workflow run "$@" >"$TMP/rehearsal" 2>&1; then
    if ! grep -q "cost-guard blocked" "$TMP/rehearsal"; then
      cat "$TMP/rehearsal" >&2
      die "$1 fails on made-up data too, so nothing was changed in AWS"
    fi
    info "skipped: the cost guard allows a few runs an hour, and they are used up"
  fi
}

cmd_up() { # cmd_up [examples]
  [[ $# -eq 0 || "$1" == examples ]] || die "up takes no argument, or: examples. It got: $*"
  export TF_VAR_examples=false
  [[ $# -eq 0 ]] || TF_VAR_examples=true
  need tofu "brew install opentofu"
  need swamp "https://swamp-club.com"
  "${ROOT_DIR}/scripts/aws-login.sh" verify >&2 # right account, not root, every role works
  "${ROOT_DIR}/scripts/create-checkin.sh" >&2   # the checkin job runs this workflow
  rehearse cloud-resource-audit
  rehearse environment-check-in --input publishTo=s3://example-bucket/context/page.md
  use_admin
  # Find mistakes in the second stack before the first one changes anything.
  stack init -backend=false -input=false >/dev/null
  stack validate >&2
  local key="" version
  has_api_key || key="$(ask_api_key)"
  version="$(swamp version --json | grep -oE '[0-9]{8}\.[0-9]{6}\.[0-9]+-sha\.[0-9a-f]+' | head -n1)" \
    || die "could not read the version from: swamp version --json"

  info "1 of 2: your main stack gets an encrypted bucket for tofu state, lets ECS tasks use swamp-audit-ro, and lets"
  info "        that role list APIs, function URLs, AgentCore gateways and runtimes, and load balancers"
  {
    echo "# Written by scripts/aws-fargate.sh up, so that aws-login.sh bootstrap keeps these too."
    echo "create_tofu_state_bucket = true"
    echo 'ecs_trusted_roles        = ["audit"]'
  } > "$TMP/settings.tfvars"
  tofu_in "$INFRA_DIR" init -input=false
  tofu_in "$INFRA_DIR" apply -var-file="$TMP/settings.tfvars"
  cp "$TMP/settings.tfvars" "$INFRA_DIR/fargate.auto.tfvars"

  info "2 of 2: the Fargate stack. Its tasks run swamp $version, the version on this machine"
  pack_source
  export TF_VAR_source_hash="$SOURCE_HASH" TF_VAR_swamp_version="$version" TF_VAR_s3_datastore_version="$S3_DATASTORE_VERSION"
  stack_init
  if ! stack apply; then
    [[ -z "$(stack state list 2>/dev/null)" ]] \
      || info "stopped early, and what exists so far costs about 5 cents a day. Fix the problem and run up again, or run down"
    exit 1
  fi
  [[ -z "$key" ]] || store_api_key "$key"

  info "ready. The audit runs on weekdays at 06:00 London time and the check-in every day at 06:30. Both only read"
  info "try one now: scripts/aws-fargate.sh run checkin"
}

cmd_run() { # cmd_run [audit|checkin]
  local job="${1:-audit}" task code reason
  [[ "$job" == audit || "$job" == checkin ]] || die "there is no job called $job. Use audit or checkin"
  need tofu "brew install opentofu"
  use_admin
  require_up
  stack_init >/dev/null
  read -r task reason < <(aws ecs run-task --cli-input-json "$(stack output -raw run_task)" \
    --task-definition "swamp-$job" --query '[tasks[0].taskArn, failures[0].reason]' --output text)
  [[ "$task" == arn:* ]] || die "ECS did not start the task: $reason"

  info "started. The first lines take a minute or so, while Fargate fetches the images"
  aws logs tail "$LOG_GROUP" --log-stream-name-prefix "$job/" --since 1m --follow --format short &
  FOLLOW_PID=$!
  until [[ "$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" --query 'tasks[0].lastStatus' --output text)" == STOPPED ]]; do
    sleep "${POLL_SECONDS:-5}"
  done
  sleep "${POLL_SECONDS:-5}" # the last log lines arrive late
  read -r code reason < <(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" \
    --query "tasks[0].[containers[?name=='swamp'] | [0].exitCode, stoppedReason]" --output text)
  [[ "$code" == 0 ]] || die "the run failed (exit code $code). ECS says: $reason"
  info "$job succeeded, and its results are in S3. To read them:"
  if [[ "$job" == audit ]]; then info "$READ_SUMMARY"; else info "scripts/aws-fargate.sh context"; fi
}

# The page has one fixed address in S3. This is all an agent needs to read it: the AWS CLI and a role that may.
cmd_context() {
  need aws "brew install awscli"
  local bucket
  bucket="swamp-data-$(account_id)"
  aws s3 cp --only-show-errors "s3://${bucket}/${CONTEXT_KEY}" - --region "$REGION" --profile swamp-audit-ro \
    || die "could not read the page. If no check-in has run yet: scripts/aws-fargate.sh run checkin"
}

cmd_logs() {
  use_admin
  require_up
  aws logs tail "$LOG_GROUP" --since "${1:-1d}" --format short
}

cmd_key() {
  use_admin
  require_up
  local key
  key="$(ask_api_key)"
  store_api_key "$key"
  info "stored. The next run uses it"
}

# Works in its own copy of the repo. Swamp keeps an index of the data beside the code, and in this checkout it
# would mix with the data of your local runs. SWAMP_MOCK=false keeps mock data out of the bucket.
open_cloud_data() {
  need swamp "https://swamp-club.com"
  local bucket
  bucket="swamp-data-$(account_id)"
  pack_source
  if [[ "$(cat "$COPY_DIR/.source-hash" 2>/dev/null)" != "$SOURCE_HASH" ]]; then
    rm -rf "$COPY_DIR"
    mkdir -p "$COPY_DIR"
    tar -xzf "$STACK_DIR/source.tgz" -C "$COPY_DIR"
  fi
  cd "$COPY_DIR"
  # The same order as in the task, and the same place as local.datastore in infra/fargate.
  [[ -f .source-hash ]] || swamp extension pull "@swamp/s3-datastore@$S3_DATASTORE_VERSION" --yes --quiet >&2
  export SWAMP_DATASTORE="@swamp/s3-datastore:{\"bucket\":\"$bucket\",\"prefix\":\"data\",\"region\":\"$REGION\"}"
  export SWAMP_MOCK=false SWAMP_NO_INBOX_NOTICE=1 AWS_PROFILE=swamp-audit-ro
  if [[ ! -f .source-hash ]]; then
    swamp extension install >&2
    printf '%s' "$SOURCE_HASH" > .source-hash
  fi
  swamp datastore sync --pull >&2 # commands that only read never look in S3, just at the local copy
}

cmd_swamp() {
  [[ $# -gt 0 ]] || die "say what to run, for example: $READ_SUMMARY"
  open_cloud_data
  swamp "$@"
}

# The time in London, given seconds since 1970. macOS and Linux spell this differently.
london() { TZ=Europe/London date -r "$1" "+$2" 2>/dev/null || TZ=Europe/London date -d "@$1" "+$2"; }

# The day of the last run that should be finished by now. The times are those of local.jobs in infra/fargate, plus
# 15 minutes for the run itself.
last_due() { # last_due <audit|checkin>
  local at finished_by=06:15
  at="$(date +%s)"
  [[ "$1" != checkin ]] || finished_by=06:45
  [[ "$(london "$at" %H:%M)" > "$finished_by" ]] || at=$((at - 86400))
  if [[ "$1" == audit ]]; then
    while [[ "$(london "$at" %u)" -gt 5 ]]; do at=$((at - 86400)); done # it skips weekends
  fi
  london "$at" %Y-%m-%d
}

# A run writes its result at the end, so a day without one is a run that failed or never started.
show_job() { # show_job <job> <which data> <columns>: the past week's results, newest first. Fails if the last is missing
  local since due table newest=""
  since="$(london $(($(date +%s) - 7 * 86400)) %Y-%m-%d)"
  due="$(last_due "$1")"
  table="$(swamp data query "$2 && version >= 0 && createdAt >= \"$since\"" --sort createdAt:desc \
    --select "{\"finished (UTC)\": createdAt.substring(0, 16), $3}")" || die "could not read the results of $1"
  [[ ! "$table" =~ [0-9]{4}-[0-9]{2}-[0-9]{2} ]] || newest="${BASH_REMATCH[0]}"
  if [[ "$newest" < "$due" ]]; then
    info "$1: MISSING. Nothing has finished since the run due on $due. To see why: scripts/aws-fargate.sh logs 3d"
  else
    info "$1: OK. The run due on $due has finished"
  fi
  printf '%s\n' "$table"
  [[ ! "$newest" < "$due" ]]
}

cmd_status() {
  open_cloud_data
  local code=0
  show_job audit 'model("audit-report") && name == "summary"' \
    '"score": content.complianceScore, "findings": content.findings.size()' || code=1
  if [[ -n "$(find models -name checkin-report.yaml)" ]]; then # there is none until the first `up` with the check-in
    # From publish, the last step: the check itself is there even when publishing its page failed.
    show_job checkin 'model("checkin-publish") && name == "published"' \
      '"found": content.totals.found, "new": content.totals.added, "gone": content.totals.gone, "not checked in": content.totals.notCheckedIn' || code=1
  fi
  info "the cost guard's last answers. A block stops the run"
  swamp data query 'model("cost-guard") && name.startsWith("decision-")' \
    --select '{"workflow": content.workflow, "answer": content.decision, "cost of runs this month ($)": content.monthToDateUsd, "budget ($)": content.budgetUsd}'
  return "$code"
}

cmd_down() {
  need tofu "brew install opentofu"
  use_admin
  # Not require_up: an `up` that stopped halfway leaves things to delete too.
  aws s3api head-bucket --bucket "swamp-tofu-state-${TF_VAR_account_id}" >/dev/null 2>&1 \
    || die "there is nothing to delete, because up has never run in this account"
  # Required by tofu, unused when deleting.
  export TF_VAR_source_hash=000000000000 TF_VAR_swamp_version=00000000.000000.0-sha.0 TF_VAR_s3_datastore_version=none
  stack_init
  stack destroy
  rm -rf "$COPY_DIR" "$STACK_DIR/source.tgz"
  info "deleted. Your main stack keeps the bucket for tofu state and lets ECS use swamp-audit-ro. Neither costs anything"
}

main() {
  # zsh, the default shell on a Mac, passes a pasted "# note" on as arguments. Ignore everything from the # on.
  local arg args=()
  for arg in "$@"; do
    [[ "$arg" != "#"* ]] || break
    args+=("$arg")
  done
  set -- ${args[@]+"${args[@]}"}
  local cmd="${1:-}"
  shift || true
  cd "$ROOT_DIR"
  case "$cmd" in
    up) cmd_up "$@" ;;
    run) cmd_run "$@" ;;
    status) cmd_status ;;
    context) cmd_context ;;
    logs) cmd_logs "$@" ;;
    swamp) cmd_swamp "$@" ;;
    key) cmd_key ;;
    down) cmd_down ;;
    *) sed -n '2,17p' scripts/aws-fargate.sh; exit 2 ;;
  esac
}

main "$@"
