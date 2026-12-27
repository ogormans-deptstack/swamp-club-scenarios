#!/usr/bin/env bash
# Makes the local `swamp serve` ask for a token, and signs this machine in to it.
#
#   scripts/serve-auth.sh      # stop serve first. Run it again when the token expires (after 30 days)
#
# Your swamp-club sign-in is another token: it tells swamp-club.com that you may use swamp. This one is what
# serve checks before it shows or runs anything for a caller. Schedules keep running without it.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

readonly URL="http://127.0.0.1:9090" TOKEN="laptop" CONFIG=".swamp/serve.yaml"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }

unset SWAMP_SERVE_URL SWAMP_SERVER_URL # these commands must reach this repo, not a serve that is running elsewhere
command -v swamp >/dev/null || die "swamp is not on PATH"
if curl -fs -m 2 -o /dev/null "$URL/health"; then
  die "swamp serve is running and holds the write lock. Stop it (Ctrl-C), run this again, then restart it"
fi

if [[ ! -e "$CONFIG" ]]; then
  info "writing $CONFIG: callers need a token, and user:$USER is the admin"
  printf 'version: 2\nauth:\n  mode: token\n  admins:\n    - user:%s\n' "$USER" > "$CONFIG"
elif ! grep -qE '^ +mode: *token *$' "$CONFIG"; then
  die "$CONFIG already exists without token sign-in. Set auth.mode to token and list yourself under auth.admins, then run this again"
fi
swamp serve check-config >&2

existing="$(swamp access token list --json)"
if [[ "$existing" == *"\"name\": \"$TOKEN\""* ]]; then
  info "replacing the token $TOKEN"
  swamp access token rotate "$TOKEN" >/dev/null
else
  info "creating the token $TOKEN"
  swamp access token mint "$TOKEN" --principal "user:$USER" >/dev/null
fi

secret="$(swamp access token reveal "$TOKEN" --yes --json | sed -nE 's/^ *"token": "([^"]+)",?$/\1/p')"
[[ -n "$secret" ]] || die "could not read the token back. Try: swamp access token list"
swamp auth server-login --server "$URL" --token "$secret" >&2

info "done. Start serve the way you did before, and send manual runs to it with --server $URL"
