#!/usr/bin/env bash
# Publishes the environment check-in on swamp-club.com, under the name in publish/environment-check-in/manifest.yaml.
#
#   scripts/publish.sh         # builds the extension in dist/ and checks it; publishes nothing
#   scripts/publish.sh push    # the same, then publishes it for everyone; swamp asks before it does
#
# Everything in an extension must be named after its owner, so the copy in dist/ gets that name. This repo keeps its own.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

readonly SOURCE="publish/environment-check-in" OUT="dist/environment-check-in" BEHAVIORS="extensions/behaviors"
readonly WORKFLOW="$SOURCE/check-in.yaml"
NAME="$(sed -n 's/^name: "\(.*\)"$/\1/p' "$SOURCE/manifest.yaml")"
readonly NAME

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }

# Only swamp may make up a workflow's id, and it does so by creating one. The id is all we keep of that.
give_workflow_an_id() {
  local id
  if grep -q '^id: ' "$WORKFLOW"; then return; fi
  if curl -fs -m 2 -o /dev/null http://127.0.0.1:9090/health; then
    die "swamp serve is running and holds the write lock. Stop it (Ctrl-C), run this again, then restart it."
  fi
  id="$(swamp workflow create "$NAME" --json | sed -n 's/^  "id": "\(.*\)",$/\1/p')"
  [[ -n "$id" ]] || die "swamp workflow create gave no id"
  { echo "id: $id"; cat "$WORKFLOW"; } > "$WORKFLOW.new"
  mv "$WORKFLOW.new" "$WORKFLOW"
  swamp workflow delete "$NAME" --yes >/dev/null
}

build() {
  local file
  rm -rf "$OUT"
  mkdir -p "$OUT"/{checkin,audit,_shared}
  cp "$SOURCE"/* LICENSE deno.json "$OUT/"
  cp "$BEHAVIORS"/audit/{aws,types}.ts "$OUT/audit/"
  cp "$BEHAVIORS"/_shared/{mock,redact,usage}.ts "$OUT/_shared/"
  for file in "$BEHAVIORS"/checkin/*.ts; do
    sed "s|@swamp-club-scenarios/checkin/|$NAME/|" "$file" > "$OUT/checkin/${file##*/}"
  done
}

case "${1:-}" in
  "" | "#"* | push) ;; # zsh passes a pasted note on as arguments
  *) die "publish takes no argument, or: push. It got: $*" ;;
esac
command -v swamp >/dev/null || die "swamp is not on PATH"

give_workflow_an_id
build
swamp extension fmt "$OUT/manifest.yaml"
if [[ "${1:-}" == push ]]; then
  swamp extension push "$OUT/manifest.yaml"
else
  swamp extension push "$OUT/manifest.yaml" --dry-run
  info "nothing is published yet. To publish $NAME for everyone: scripts/publish.sh push"
fi
