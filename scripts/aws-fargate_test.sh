#!/usr/bin/env bash
# Tests for scripts/aws-fargate.sh and scripts/create-checkin.sh with stub commands on PATH (no AWS, tofu or swamp needed).
# Run: bash scripts/aws-fargate_test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
REPO="$WORK/repo" CACHE="$WORK/cache/swamp-fargate" STATE_BUCKET="swamp-tofu-state-111122223333"
export WORK
mkdir -p "$WORK/bin" "$WORK/tmp" "$REPO"/{scripts,infra/fargate,config,docs,models,workflows}
cp "$ROOT"/scripts/{aws-fargate,aws-login,create-checkin}.sh "$REPO/scripts/" # a copy, so nothing is written to the repo
pass=0; fail=0

# A small repo: some files a run needs, some it must never upload.
printf '*.tfvars\nsource.tgz\n' > "$REPO/.gitignore"
for file in .swamp.yaml config/limits.yaml models/audit.yaml "workflows/with space.yaml" workflows/deleted.yaml docs/guide.md; do
  echo "$file" > "$REPO/$file"
done
git -C "$REPO" init -q && git -C "$REPO" add -A
echo "not committed yet" > "$REPO/workflows/new.yaml"
echo "IGNORED" > "$REPO/config/private.tfvars"
rm "$REPO/workflows/deleted.yaml"

stub() { # stub <command>: the body comes from stdin, and every call is logged
  { echo "#!/usr/bin/env bash"; echo "echo \"$1 \$*\" >> \"$WORK/calls\""; cat; } > "$WORK/bin/$1"
  chmod +x "$WORK/bin/$1"
}

stub aws <<'EOS'
case "$*" in
  --version) echo "aws-cli/2.33.1 Python/3.12 Darwin/27 source/arm64" ;;
  "configure get role_arn --profile swamp-audit-ro") echo "arn:aws:iam::111122223333:role/swamp-audit-ro" ;;
  "configure get source_profile --profile swamp-audit-ro") echo "swamp-admin" ;;
  *get-caller-identity*Account*) echo "${STUB_ACCOUNT:-111122223333}" ;;
  *get-caller-identity*swamp-admin*Arn*) echo "arn:aws:iam::111122223333:user/alice" ;;
  *get-caller-identity*Arn*) p="$(sed -nE 's/.*--profile ([^ ]+).*/\1/p' <<<"$*")"; echo "arn:aws:sts::111122223333:assumed-role/${p}/alice" ;;
  "iam get-role"*) [[ "${STUB_ADMIN:-yes}" == yes ]] || { echo "An error occurred ($STUB_ADMIN)" >&2; exit 254; } ;;
  "ecs describe-clusters"*) [[ -e "$WORK/up" ]] && echo ACTIVE || echo None ;;
  "s3api head-bucket --bucket swamp-tofu-state-111122223333") [[ -e "$WORK/state-bucket" ]] ;;
  "secretsmanager describe-secret --secret-id swamp-fargate/api-key"*)
    if [[ -e "$WORK/api-key" ]]; then echo '{ "id": [ "AWSCURRENT" ] }'; else echo null; fi ;;
  "secretsmanager put-secret-value --secret-id swamp-fargate/api-key --secret-string file:///dev/stdin") cat > "$WORK/api-key" ;;
  "ecs run-task --cli-input-json {\"cluster\":\"swamp-fargate\"} --task-definition swamp-"*) printf '%b\n' "${STUB_TASK:-arn:aws:ecs:task/1\tNone}" ;;
  "logs tail /swamp/fargate --log-stream-name-prefix "*"/ --since 1m --follow"*) echo "a log line of $5"; exec sleep 60 ;;
  "logs tail /swamp/fargate --since "*) echo "logs since $5" ;;
  "ecs describe-tasks"*lastStatus*) # running at first, then stopped
    if [[ -e "$WORK/polled" ]]; then rm "$WORK/polled"; echo STOPPED; else touch "$WORK/polled"; echo RUNNING; fi ;;
  "ecs describe-tasks"*exitCode*) printf '%b\n' "${STUB_RESULT:-0\tEssential container in task exited}" ;;
  "s3 cp --only-show-errors s3://swamp-data-111122223333/context/apis-and-mcp-servers.md - --region us-east-1 --profile swamp-audit-ro")
    [[ -e "$WORK/page" ]] && cat "$WORK/page" ;;
  *) echo "unexpected aws call: $*" >&2; exit 9 ;;
esac
EOS
stub tofu <<'EOS'
printf 'tofu-env %s %s %s %s\n' "${AWS_PROFILE:-}" "${TF_VAR_account_id:-}" "${TF_VAR_swamp_version:-}" "${TF_VAR_s3_datastore_version:-}" >> "$WORK/calls"
cat "$AWS_CONFIG_FILE" > "$WORK/aws-config" && cmp -s "$AWS_CONFIG_FILE" "$AWS_SHARED_CONFIG_FILE" || exit 9
where="${1##*/}"; shift
case "$where $*" in
  "infra init -input=false" | "fargate init -backend=false -input=false") ;;
  "fargate validate") [[ "${STUB_VALID:-yes}" == yes ]] || { echo "Error: Unsupported argument" >&2; exit 1; } ;;
  "infra apply -var-file="*) [[ "${STUB_MAIN:-ok}" == ok ]] || exit 1; cat "${2#-var-file=}" > "$WORK/main-settings"; touch "$WORK/state-bucket" ;;
  "fargate init -input=false -reconfigure -backend-config=bucket=swamp-tofu-state-111122223333") ;;
  "fargate apply") [[ "${STUB_APPLY:-ok}" == ok ]] || exit 1; touch "$WORK/up"; echo "$TF_VAR_source_hash" >> "$WORK/hashes"; echo "examples=$TF_VAR_examples" >> "$WORK/calls" ;;
  "fargate destroy") rm -f "$WORK/up" "$WORK/api-key" ;;
  "fargate state list") echo aws_kms_key.data ;;
  "fargate output -raw run_task") printf '{"cluster":"swamp-fargate"}' ;;
  *) echo "unexpected tofu call: $where $*" >&2; exit 9 ;;
esac
EOS
stub swamp <<'EOS'
case "$*" in
  "version --json") echo '{ "version": "20261219.212937.0-sha.7743952a" }' ;;
  "behavior create @swamp-club-scenarios/checkin/"*) echo "$3" > "models/$4.yaml" ;;
  "data query model(\"audit-report\") && name == \"summary\" && version"*) printf '%b\n' "${STUB_AUDITS:-No matching data found.}" ;;
  "workflow run "*) if [[ "$2 $3" == "run ${STUB_BROKEN:-none}" ]]; then echo "${STUB_REASON:-Unrecognized key}"; exit 1; fi ;;
  "data query model(\"checkin-publish\") && name == \"published\" && version"*) printf '%b\n' "${STUB_CHECKINS:-No matching data found.}" ;;
  "workflow create environment-check-in") printf 'id: from-swamp\nname: environment-check-in\njobs: an example\n' > workflows/workflow-environment-check-in.yaml ;;
  *) echo "in ${PWD##*/}: $* | datastore=${SWAMP_DATASTORE:-none} mock=${SWAMP_MOCK:-unset} profile=${AWS_PROFILE:-none} server=${SWAMP_SERVE_URL:-none}" | tee -a "$WORK/swamp-runs" ;;
esac
EOS

stub curl <<'EOS'
exit "${STUB_SERVE:-7}" # 7: nothing listens, so no swamp serve
EOS
stub date <<'EOS'
if [[ "$*" == +%s && -n "${STUB_NOW:-}" ]]; then echo "$STUB_NOW"; else exec /bin/date "$@"; fi
EOS

export AWS_CONFIG_FILE="$WORK/config" AWS_SHARED_CREDENTIALS_FILE="$WORK/creds" XDG_CACHE_HOME="$WORK/cache" TMPDIR="$WORK/tmp"
export PATH="$WORK/bin:$PATH" POLL_SECONDS=0.1
KEY="swamp_org_TEST-KEY"
run() { bash "$REPO/scripts/aws-fargate.sh" "$@" 2>&1 <<<"${INPUT-$KEY}"; }
with() { local kv="$1"; shift; env "$kv" bash "$REPO/scripts/aws-fargate.sh" "$@" 2>&1 <<<"${INPUT-$KEY}"; }
check() { # check "<name>" <expected-exit> "<substring>" -- cmd...
  local name="$1" want="$2" needle="$3"; shift 4
  local out code; out="$("$@")"; code=$?
  if [[ $code -eq $want && "$out" == *"$needle"* ]]; then pass=$((pass+1)); printf 'ok   %s\n' "$name"
  else fail=$((fail+1)); printf 'FAIL %s (exit %s, want %s)\n%s\n' "$name" "$code" "$want" "$out"; fi
}
calls() { grep -E "$1" "$WORK/calls"; }
packed() { tar -tzf "$REPO/infra/fargate/source.tgz" | LC_ALL=C sort | tr '\n' '|'; }
WORKFLOW="$REPO/workflows/workflow-environment-check-in.yaml"

bash "$REPO/scripts/aws-login.sh" configure --account-id 111122223333 --mode iam_user --user alice 2>/dev/null

# --- nothing is created unless everything is in place
check "no command prints usage" 2 "aws-fargate.sh up" -- run
check "and nothing but the usage" 1 "0" -- bash -c "bash '$REPO/scripts/aws-fargate.sh' | grep -cv '^#'"
check "up takes only one option, and says what it got" 1 "or: examples. It got: example" -- run up example
check "a pasted note is not an option" 1 "roles do not exist yet" -- with STUB_ADMIN=NoSuchEntity up "#" shows two plans
rm -f "$WORKFLOW" # made by the line above
check "up refuses the wrong account" 1 "expected 111122223333" -- with STUB_ACCOUNT=999988887777 up
check "up needs administrator access" 1 "cannot act as administrator" -- with STUB_ADMIN=AccessDenied up
rm -f "$WORKFLOW" # made by the line above
check "up with swamp serve running says what to do" 1 "swamp serve is running" -- with STUB_SERVE=0 up
check "up before bootstrap says so" 1 "roles do not exist yet" -- with STUB_ADMIN=NoSuchEntity up
check "up checks the second stack first" 1 "Unsupported argument" -- with STUB_VALID=no up
INPUT="AKIAEXAMPLE" check "up refuses what is not a swamp key" 1 "They start with swamp_" -- run up
INPUT="" check "up needs a key" 1 "They start with swamp_" -- run up
check "none of these changed anything" 1 "" -- calls 'apply|put-secret'
check "run needs up first" 1 "nothing is set up yet" -- run run
check "down before up says so" 1 "nothing to delete" -- run down
check "declined first plan stops there" 1 "1 of 2" -- with STUB_MAIN=no up
check "and leaves no settings behind" 1 "" -- test -e "$REPO/infra/fargate.auto.tfvars"
check "and never reaches the Fargate stack" 1 "" -- calls 'infra/fargate apply'
check "second plan failing halfway mentions the cost" 1 "5 cents a day" -- with STUB_APPLY=no up
check "and stores no key" 1 "" -- test -e "$WORK/api-key"

check "a job that fails on made-up data stops up" 1 "environment-check-in fails on made-up data too" -- with STUB_BROKEN=environment-check-in up
check "and shows why" 1 "Unrecognized key" -- with STUB_BROKEN=environment-check-in up
mv "$WORK/calls" "$WORK/earlier-calls"; with STUB_BROKEN=environment-check-in up >/dev/null
check "and never reaches tofu" 1 "" -- calls '^tofu '
cat "$WORK/calls" >> "$WORK/earlier-calls"; mv "$WORK/earlier-calls" "$WORK/calls"

# --- up
limit_used_up() { STUB_BROKEN=cloud-resource-audit STUB_REASON="cost-guard blocked cloud-resource-audit; see" with STUB_MAIN=no up; }
check "a used-up hourly limit does not stop up" 1 "1 of 2" -- limit_used_up
check "up succeeds" 0 "ready" -- run up
check "both jobs were tried first, every step of the check-in too" 0 "" -- calls '^swamp workflow run environment-check-in --input publishTo=s3://'
check "main stack gets the bucket and the ECS trust" 0 'create_tofu_state_bucket = true
ecs_trusted_roles        = ["audit"]' -- cat "$WORK/main-settings"
check "and keeps them for the next bootstrap" 0 "" -- cmp "$WORK/main-settings" "$REPO/infra/fargate.auto.tfvars"
check "tofu state goes to the encrypted bucket" 0 "" -- calls "infra/fargate init .*bucket=$STATE_BUCKET\$"
check "same swamp version as this machine, pinned extension" 0 "" -- calls '^tofu-env swamp-admin 111122223333 20261219.212937.0-sha.7743952a 2026\.[0-9.]+$'
check "tofu signs in through the AWS CLI" 0 "credential_process = env AWS_CONFIG_FILE=\"$WORK/config\" aws configure export-credentials --profile swamp-admin --format process" -- cat "$WORK/aws-config"
check "no temporary files are left behind" 0 "0" -- bash -c "ls '$WORK/tmp' | wc -l"
check "the key is stored" 0 "$KEY" -- cat "$WORK/api-key"
check "the key is never an argument" 1 "" -- calls "$KEY"
check "uploads what a run needs, and nothing git-ignored" 0 ".swamp.yaml|config/limits.yaml|models/audit.yaml|models/checkin-endpoints.yaml|models/checkin-publish.yaml|models/checkin-report.yaml|workflows/new.yaml|workflows/with space.yaml|workflows/workflow-environment-check-in.yaml|" -- packed
check "the check-in workflow keeps the id swamp gave it" 0 "id: from-swamp
name: environment-check-in
description:" -- cat "$WORKFLOW"
check "and is complete, with nothing left of the example" 1 "" -- grep "an example" "$WORKFLOW"
check "its instances are created once" 0 "3" -- bash -c "grep -c 'swamp behavior create' '$WORK/calls'"
check "no examples unless you ask" 0 "examples=false" -- calls '^examples='
INPUT="" check "up again does not ask for a key" 0 "ready" -- run up
INPUT="" check "up examples works too" 0 "ready" -- run up examples "# the real thing"
check "and asks tofu for them" 0 "examples=true" -- calls '^examples=true'
check "and changes nothing when the files are the same" 0 "1" -- bash -c "sort -u '$WORK/hashes' | wc -l"
echo changed >> "$REPO/models/audit.yaml"; INPUT="" run up >/dev/null
check "a changed file makes a new version" 0 "2" -- bash -c "sort -u '$WORK/hashes' | wc -l"

# --- run and logs
check "run follows the log of its own job" 0 "a log line of audit/" -- run run
check "run reports success" 0 "audit succeeded" -- run run
check "run starts the check-in too" 0 "checkin succeeded" -- run run checkin
check "run with a pasted note starts the audit" 0 "audit succeeded" -- run run "#" one audit now
check "from its own task definition" 0 "" -- calls '^aws ecs run-task .* --task-definition swamp-checkin '
check "run refuses an unknown job" 1 "Use audit or checkin" -- run run rotation
check "context without a page says how to get one" 1 "run checkin" -- run context
echo "# APIs and MCP servers" > "$WORK/page"
check "context prints the page" 0 "# APIs and MCP servers" -- run context
check "run reports a failed run" 1 "exit code 1). ECS says: Essential container" -- with 'STUB_RESULT=1\tEssential container in task exited' run
check "run says why nothing started" 1 "did not start the task: RESOURCE:ENI" -- with 'STUB_TASK=None\tRESOURCE:ENI' run
check "logs default to a day" 0 "logs since 1d" -- run logs
check "logs take a period" 0 "logs since 2h" -- run logs 2h
check "logs with a pasted note default to a day" 0 "logs since 1d" -- run logs "#" the logs of past runs

# --- local swamp on the data in S3
check "swamp needs a command" 1 "say what to run" -- run swamp
check "swamp reads the bucket with the audit role, never with mock data" 0 'in swamp-fargate: data query x | datastore=@swamp/s3-datastore:{"bucket":"swamp-data-111122223333","prefix":"data","region":"us-east-1"} mock=false profile=swamp-audit-ro server=none' -- with SWAMP_SERVE_URL=http://127.0.0.1:9090 swamp data query x
s3_runs() { grep "in swamp-fargate:" "$WORK/swamp-runs" | cut -d'|' -f1; }
check "the pinned extension comes before the datastore is set" 0 "@swamp/s3-datastore@2026.12.08.4 --yes --quiet | datastore=none" -- grep "extension pull" "$WORK/swamp-runs"
run swamp data query y >/dev/null
check "and only once" 0 "1" -- grep -c "extension pull" "$WORK/swamp-runs"
check "every command first brings the local copy up to date" 0 "in swamp-fargate: datastore sync --pull 
in swamp-fargate: data query x 
in swamp-fargate: datastore sync --pull 
in swamp-fargate: data query y " -- s3_runs

# --- status: Friday 25 December 2026 is the last weekday before the weekend, and Monday the 28th the next
at() { # at <seconds since 1970, in UTC> <last audit> [last check-in]
  env STUB_NOW="$1" STUB_AUDITS="| $2T06:02 | 100 | 0 |\n| 2026-01-01T06:02 | 90 | 1 |" STUB_CHECKINS="| ${3:-2099-01-01}T06:32 | 2 |" \
    bash "$REPO/scripts/aws-fargate.sh" status 2>&1
}
check "status: Friday's audit is fine on Friday evening" 0 "audit: OK. The run due on 2026-12-25 has finished" -- at 1798236000 2026-12-25
check "and on Saturday" 0 "audit: OK. The run due on 2026-12-25" -- at 1798286400 2026-12-25
check "and early on Monday, before the next one is due" 0 "audit: OK. The run due on 2026-12-25" -- at 1798437900 2026-12-25
check "but not once Monday's should be done" 1 "audit: MISSING. Nothing has finished since the run due on 2026-12-28" -- at 1798438800 2026-12-25
check "London time counts in summer too" 1 "audit: MISSING. Nothing has finished since the run due on 2026-07-06" -- at 1783315200 2026-07-03
check "the check-in is due at weekends as well" 1 "checkin: MISSING. Nothing has finished since the run due on 2026-12-27" -- at 1798354200 2026-12-25 2026-12-26
check "both results are shown when one is missing" 1 "| 2026-12-26T06:32 | 2 |" -- at 1798354200 2026-12-25 2026-12-26
check "no results at all is not fine either" 1 "audit: MISSING" -- run status
mv "$REPO/models/checkin-report.yaml" "$WORK/"
check "nothing about the check-in before it exists" 1 "" -- bash -c "STUB_NOW=1798236000 STUB_AUDITS='2026-12-25T06:02' bash '$REPO/scripts/aws-fargate.sh' status 2>&1 | grep checkin"
mv "$WORK/checkin-report.yaml" "$REPO/models/"
check "it asks for the past week only, newest first" 0 "" -- calls '^swamp data query model\("audit-report"\) && name == "summary" && version >= 0 && createdAt >= "2026-12-18" --sort createdAt:desc --select '
check "and shows what the cost guard said" 0 "" -- calls '^swamp data query model\("cost-guard"\) && name.startsWith\("decision-"\)'

# --- down
check "down needs administrator access" 1 "cannot act as administrator" -- with STUB_ADMIN=AccessDenied down
check "down deletes" 0 "deleted" -- run down
check "and the local copy" 1 "" -- test -e "$CACHE"
check "but never the main stack" 1 "" -- calls 'infra destroy'
check "run after down asks for up" 1 "nothing is set up yet" -- run run

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
