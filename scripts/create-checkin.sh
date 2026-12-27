#!/usr/bin/env bash
# Creates the environment-check-in workflow and its three behavior instances. Swamp gives them their ids.
# Safe to re-run: what already exists is left alone. scripts/aws-fargate.sh up runs this for you.
#
# To try it with made-up data: swamp workflow run environment-check-in
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

readonly TYPES="@swamp-club-scenarios/checkin" WORKFLOW="environment-check-in"
readonly FILE="workflows/workflow-${WORKFLOW}.yaml"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
info() { printf '==> %s\n' "$*" >&2; }

has_instance() { [[ -n "$(find models -type f -name "$1.yaml")" ]]; }
has_workflow() { grep -qs "behavior: checkin-endpoints" "$FILE"; } # a run that stopped halfway leaves an example in it

create_instance() { # create_instance <type> <name>
  has_instance "$2" || swamp behavior create "${TYPES}/$1" "$2"
}

# Everything after the id. `swamp workflow create` assigns that one.
workflow_body() {
  cat <<'YAML'
name: environment-check-in
description: >-
  Lists the APIs and MCP servers in an AWS account, sees which ones have an
  owner and a purpose, compares that with the previous check, and writes the
  page agents read before they work there. Read-only; mock data unless
  SWAMP_MOCK=false.
version: 1
tags:
  scenario: check-in
inputs:
  properties:
    regions:
      type: array
      items:
        type: string
      default: ["us-east-1", "us-west-2", "eu-west-1"]
      description: AWS regions to look in
    publishTo:
      type: string
      default: ""
      description: S3 address for the page, such as s3://bucket/context/page.md. Without one it stays in Swamp's data.
jobs:
  - name: cost-guard
    description: Budget preflight; decides allow, throttle or block for this run
    steps:
      - name: preflight
        description: Ask cost-guard whether this workflow may run now
        task:
          type: behavior
          behavior: cost-guard
          methodName: preflight
          inputs:
            workflow: environment-check-in

      - name: not-blocked
        description: Fail the run visibly when cost-guard says block
        dependsOn:
          - step: preflight
            condition:
              type: succeeded
        task:
          type: assert
          expr: >-
            data.latest("cost-guard", "decision-environment-check-in").attributes.decision != "block"
          message: cost-guard blocked environment-check-in; see data.latest("cost-guard", "decision-environment-check-in").attributes.reasons

  - name: check-in
    description: Find what exists, compare it with the previous check, and write the page
    dependsOn:
      - job: cost-guard
        condition:
          type: succeeded
    steps:
      - name: find-endpoints
        description: List and describe calls only, for every region in one method
        # A truthy guard skips: skip when cost-guard blocked the run.
        guard: ${{ data.latest("cost-guard", "decision-environment-check-in").attributes.decision == "block" }}
        task:
          type: behavior
          behavior: checkin-endpoints
          methodName: find
          inputs:
            regions: ${{ inputs.regions }}

      - name: compare
        description: Who has checked in, what is new and what is gone
        dependsOn:
          - step: find-endpoints
            condition:
              type: succeeded
        guard: ${{ data.latest("cost-guard", "decision-environment-check-in").attributes.decision == "block" }}
        task:
          type: behavior
          behavior: checkin-report
          methodName: check

      - name: publish
        description: Put the page in S3, always at the same address
        dependsOn:
          - step: compare
            condition:
              type: succeeded
        guard: ${{ inputs.publishTo == "" }}
        task:
          type: behavior
          behavior: checkin-publish
          methodName: publish
          inputs:
            to: ${{ inputs.publishTo }}

  - name: meter
    description: Price this run from usage data and alert on spikes; runs even after failures so partial spend is counted
    dependsOn:
      - job: check-in
        condition:
          type: always
    steps:
      - name: meter
        description: Meter environment-check-in API spend
        task:
          type: behavior
          behavior: cost-guard
          methodName: meter
          inputs:
            workflow: environment-check-in
YAML
}

if has_instance checkin-endpoints && has_instance checkin-report && has_instance checkin-publish && has_workflow; then
  info "the check-in workflow is already set up"
  exit 0
fi

command -v swamp >/dev/null || die "swamp is not on PATH"
if curl -fs -m 2 -o /dev/null http://127.0.0.1:9090/health; then
  die "swamp serve is running and holds the write lock. Stop it (Ctrl-C), run this again, then restart it."
fi

create_instance find-endpoints checkin-endpoints
create_instance report checkin-report
create_instance publish checkin-publish

if ! has_workflow; then
  [[ -f "$FILE" ]] || swamp workflow create "$WORKFLOW" >/dev/null
  id="$(grep -m1 '^id: ' "$FILE")" || die "swamp workflow create did not write $FILE"
  { echo "$id"; workflow_body; } > "$FILE.new"
  mv "$FILE.new" "$FILE"
fi

swamp workflow validate "$WORKFLOW"
