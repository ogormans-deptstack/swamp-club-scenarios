#!/usr/bin/env bash
# Tests for scripts/publish.sh with stub commands on PATH (nothing is published, no swamp needed).
# Run: bash scripts/publish_test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export WORK
REPO="$WORK/repo" # a copy, so nothing is written to the repo
SOURCE="$REPO/publish/cloud-check-in" OUT="$REPO/dist/cloud-check-in"
mkdir -p "$WORK/bin" "$REPO/scripts" "$REPO/extensions" "$REPO/publish"
cp "$ROOT/scripts/publish.sh" "$REPO/scripts/"
cp "$ROOT"/{LICENSE,deno.json} "$REPO/"
cp -R "$ROOT/extensions/behaviors" "$REPO/extensions/"
cp -R "$ROOT/publish/cloud-check-in" "$REPO/publish/"
NAME="$(sed -n 's/^name: "\(.*\)"$/\1/p' "$SOURCE/manifest.yaml")"
grep -v '^id: ' "$ROOT/publish/cloud-check-in/check-in.yaml" > "$SOURCE/check-in.yaml" # as before the first run
pass=0; fail=0

cat > "$WORK/bin/swamp" <<'EOS'
#!/usr/bin/env bash
echo "swamp $*" >> "$WORK/calls"
case "$*" in
  "workflow create @"*" --json") printf '{\n  "id": "00000000-0000-4000-8000-000000000001",\n  "name": "%s",\n  "path": "/x.yaml",\n  "jobs": [\n    {\n      "name": "main"\n    }\n  ]\n}\n' "$3" ;;
  "workflow delete @"*" --yes" | "extension fmt dist/cloud-check-in/manifest.yaml") ;;
  "extension push dist/cloud-check-in/manifest.yaml"*) exit "${STUB_PUSH:-0}" ;;
  *) echo "unexpected swamp call: $*" >&2; exit 9 ;;
esac
EOS
cat > "$WORK/bin/curl" <<'EOS'
#!/usr/bin/env bash
exit "${STUB_SERVE:-7}"
EOS
chmod +x "$WORK/bin/swamp" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH"

run() { bash "$REPO/scripts/publish.sh" "$@" 2>&1; }
with() { env "$1" bash "$REPO/scripts/publish.sh" 2>&1; }
check() { # check "<name>" <expected-exit> "<substring>" -- cmd...
  local name="$1" want="$2" needle="$3"; shift 4
  local out code; out="$("$@")"; code=$?
  if [[ $code -eq $want && "$out" == *"$needle"* ]]; then pass=$((pass+1)); printf 'ok   %s\n' "$name"
  else fail=$((fail+1)); printf 'FAIL %s (exit %s, want %s)\n%s\n' "$name" "$code" "$want" "$out"; fi
}

check "refuses an unknown argument" 1 "It got: now" -- run now
check "refuses while serve runs, as the workflow has no id yet" 1 "swamp serve is running" -- with STUB_SERVE=0
check "and leaves the workflow alone" 1 "" -- grep '^id: ' "$SOURCE/check-in.yaml"
check "builds and checks, and publishes nothing" 0 "nothing is published yet" -- run
check "the push was a dry run" 0 "manifest.yaml --dry-run" -- grep "extension push" "$WORK/calls"
check "the workflow has the id swamp gave" 0 "id: 00000000-0000-4000-8000-000000000001" -- head -1 "$SOURCE/check-in.yaml"
check "and is otherwise unchanged" 0 "" -- diff <(grep -v '^id: ' "$ROOT/publish/cloud-check-in/check-in.yaml") <(tail -n +2 "$SOURCE/check-in.yaml")
check "the example workflow is gone again" 0 "$NAME --yes" -- grep "workflow delete" "$WORK/calls"

own_names() { grep -rnE "@swamp-club-scenarios/checkin" "$OUT"; }
check "the copy has none of this repo's names" 1 "" -- own_names
for behavior in find_endpoints:find-endpoints report:report publish:publish; do
  check "${behavior%%:*} is named after its owner" 0 "" -- grep -q "  type: \"$NAME/${behavior##*:}\"," "$OUT/checkin/${behavior%%:*}.ts"
done
REPLACED="@ogormans/environment-check-in" # what this extension was called before
other_names() { grep -rhoE '@[a-z0-9-]+/[a-z0-9/-]+' "$SOURCE" | grep -vE "^($REPLACED|$NAME(/(find-endpoints|report|publish))?)$"; }
check "the manifest, the workflow and the README use one name" 1 "" -- other_names
check "only the release notes mention the old one" 0 "" -- test "$(grep -rl "$REPLACED" "$SOURCE")" = "$SOURCE/manifest.yaml"
# Swamp refuses an instance name that belongs to another type, so these must differ from the old extension's.
old_instances() { grep -nE '(behaviorName|endpointsBehavior|reportBehavior): checkin-' "$SOURCE/check-in.yaml"; }
check "it can run where the extension it replaces has run" 1 "" -- old_instances
instances() { sed -n "s/^ *$1: //p" "$SOURCE/check-in.yaml"; }
check "the report reads what the first step found" 0 "" -- test "$(instances endpointsBehavior)" = "$(instances behaviorName | sed -n 1p)"
check "and the upload reads that report" 0 "" -- test "$(instances reportBehavior)" = "$(instances behaviorName | sed -n 2p)"
missing_files() {
  local file import
  for file in "$OUT"/{checkin,audit,_shared}/*.ts; do
    while read -r import; do
      [[ -f "$(dirname "$file")/$import" ]] || echo "${file#"$OUT"/} needs $import"
    done < <(sed -nE 's/.*from "(\.[^"]+)".*/\1/p' "$file")
  done
  sed -n '/^behaviors:/,$p' "$OUT/manifest.yaml" | sed -n 's/^  - //p' | while read -r file; do
    [[ -f "$OUT/$file" ]] || echo "the manifest lists $file"
  done
}
check "the copy has every file it needs" 0 "" -- test -z "$(missing_files)"

check "push publishes" 0 "" -- run push
check "and not as a dry run" 0 "" -- grep -qx "swamp extension push dist/cloud-check-in/manifest.yaml" "$WORK/calls"
check "a second run asks for no new id" 0 "1" -- grep -c "workflow create" "$WORK/calls"
check "a pasted note is ignored" 0 "nothing is published yet" -- run "#" builds it
check "stops when a check fails" 1 "" -- with STUB_PUSH=1

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
