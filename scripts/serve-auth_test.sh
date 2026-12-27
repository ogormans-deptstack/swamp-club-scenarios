#!/usr/bin/env bash
# Tests for scripts/serve-auth.sh with stub commands on PATH (no swamp or running serve needed).
# Run: bash scripts/serve-auth_test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export WORK USER=alice
mkdir -p "$WORK/bin" "$WORK/repo/scripts" "$WORK/repo/.swamp"
cp "$ROOT/scripts/serve-auth.sh" "$WORK/repo/scripts/" # a copy, so nothing is written to the repo
CONFIG="$WORK/repo/.swamp/serve.yaml"
pass=0; fail=0

cat > "$WORK/bin/swamp" <<'EOS'
#!/usr/bin/env bash
echo "swamp $* server=${SWAMP_SERVE_URL:-none}" >> "$WORK/calls"
case "$*" in
  "serve check-config") echo "config ok"; exit "${STUB_CONFIG:-0}" ;;
  "access token list --json") cat "$WORK/tokens" 2>/dev/null || echo "[]" ;;
  "access token mint laptop --principal user:alice") printf '[\n  {\n    "name": "laptop",\n    "effectiveState": "active"\n  }\n]\n' > "$WORK/tokens"; echo FIRST > "$WORK/secret" ;;
  "access token rotate laptop") echo SECOND > "$WORK/secret" ;;
  "access token reveal laptop --yes --json") printf '{\n  "name": "laptop",\n  "token": "laptop.%s",\n  "expired": false\n}\n' "$(cat "$WORK/secret")" ;;
  "auth server-login --server http://127.0.0.1:9090 --token "*) echo "${!#}" > "$WORK/signed-in" ;;
  *) echo "unexpected swamp call: $*" >&2; exit 9 ;;
esac
EOS
cat > "$WORK/bin/curl" <<'EOS'
#!/usr/bin/env bash
exit "${STUB_SERVE:-7}"
EOS
chmod +x "$WORK/bin/swamp" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH"

run() { bash "$WORK/repo/scripts/serve-auth.sh" 2>&1; }
with() { env "$1" bash "$WORK/repo/scripts/serve-auth.sh" 2>&1; }
check() { # check "<name>" <expected-exit> "<substring>" -- cmd...
  local name="$1" want="$2" needle="$3"; shift 4
  local out code; out="$("$@")"; code=$?
  if [[ $code -eq $want && "$out" == *"$needle"* ]]; then pass=$((pass+1)); printf 'ok   %s\n' "$name"
  else fail=$((fail+1)); printf 'FAIL %s (exit %s, want %s)\n%s\n' "$name" "$code" "$want" "$out"; fi
}

check "refuses while serve runs" 1 "swamp serve is running" -- with STUB_SERVE=0
check "and changes nothing" 1 "" -- test -e "$CONFIG"
check "first run turns token sign-in on" 0 "creating the token laptop" -- run
check "config asks for a token" 0 "mode: token" -- cat "$CONFIG"
check "config names the admin" 0 "- user:alice" -- cat "$CONFIG"
check "this machine is signed in" 0 "laptop.FIRST" -- cat "$WORK/signed-in"
second() { run | tee "$WORK/output"; }
check "a second run replaces the token" 0 "replacing the token laptop" -- second
check "and signs in with the new one" 0 "laptop.SECOND" -- cat "$WORK/signed-in"
check "the token is never printed" 1 "" -- grep SECOND "$WORK/output"
check "a serve elsewhere is ignored" 0 "done" -- with SWAMP_SERVE_URL=https://other.example
check "for every command" 1 "" -- grep other.example "$WORK/calls"
check "stops when swamp rejects the config" 1 "config ok" -- with STUB_CONFIG=1
printf 'auth:\n  mode: none\n' > "$CONFIG"
check "leaves an existing config alone" 1 "without token sign-in" -- run
check "and says what to change, without editing it" 0 "mode: none" -- cat "$CONFIG"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[[ $fail -eq 0 ]]
