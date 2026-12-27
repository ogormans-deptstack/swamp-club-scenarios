# Runbook: Health Check & Alert (Scenario 3)

Checks the HTTP services, PostgreSQL (RDS) replication and CloudWatch Logs
error rates, works out one severity with `specs/health/correlation-rules.json`,
and pages or posts to Slack for CRITICAL and HIGH. A dedupe window stops a
5-minute schedule from causing an alert storm.

- Workflow: `workflows/health-check-and-alert.yaml`
- Behaviors: `extensions/behaviors/health/`
- Mock mode is the default. Real calls happen only when `SWAMP_MOCK=false`.
- PagerDuty is always mocked: there is an interface and an in-memory client, but
  no real Events API client.

## Flow

```
cost-guard.preflight ─> ┌ health-http.check  (guard: block)          ┐
                        ├ health-db.check    (guard: block)          ├─> health-correlate.evaluate ─> health-route.route
                        └ health-logs.check  (guard: not allow)      ┘    (guard: block)              (guard: not CRITICAL/HIGH)
```

| cost-guard decision | HTTP + DB | Logs (costly) | Correlate | Route |
| ------------------- | --------- | ------------- | --------- | ----- |
| `allow` | run | run | run with logs | if CRITICAL/HIGH |
| `throttle` | run | **skipped** | run, `includeLogs: false` | if CRITICAL/HIGH |
| `block` | skipped | skipped | skipped | skipped |

Guards read `steps.preflight.outputs.decision`. `check-logs` has
`allowFailure: true`, so a failed Logs Insights query does not stop the HTTP/DB
verdict. Correlate marks the logs input as `stale` or `missing` and evaluates
without it.

## One-time setup

```bash
swamp behavior create @swamp-club-scenarios/health/check-http     health-http
swamp behavior create @swamp-club-scenarios/health/check-database health-db
swamp behavior create @swamp-club-scenarios/health/check-logs     health-logs
swamp behavior create @swamp-club-scenarios/health/correlate      health-correlate
swamp behavior create @swamp-club-scenarios/health/route-alert    health-route
scripts/create-instances.sh   # adds the health-*-<scenario> sets for the demos below
```

Global arguments (fields with defaults can be left out):

| Instance | Required | Notable optional (default) |
| -------- | -------- | -------------------------- |
| `health-http` | `services: [{service_name, url}]` (1-100) | `timeoutMs` (5000, max 5000), `expectedStatus` ([200, 204]), `mockScenario` (healthy) |
| `health-db` | `databases: [{db_name, connectionString, role}]` (1-20) | `timeoutMs` (5000), `mockScenario` |
| `health-logs` | `logGroups: [..]` | `region` (us-east-1), `maxLogGroups` (5, max 10), `lookbackMinutes` (5, max 5), `queryLimit` (100), `errorPattern` (ERROR), `maxPolls` (30), `pollIntervalMs` (1000), `mockScenario` |
| `health-correlate` | none | `httpBehavior`/`dbBehavior`/`logsBehavior` (health-http/-db/-logs), `maxAgeMs` (900000) |
| `health-route` | none | `slackWebhookUrl` (absent = Slack mocked), `pagerdutyRoutingKey`, `source` |

Secrets come only from a vault:

```yaml
databases:
  - db_name: primary
    role: primary
    connectionString: ${{ vault.get(health, rds-primary-url) }}
slackWebhookUrl: ${{ vault.get(health, slack-webhook) }}
```

`connectionString`, `slackWebhookUrl` and `pagerdutyRoutingKey` are marked
`sensitive`. Connection errors are redacted before they are stored.

On a 5-minute schedule, set `maxAgeMs: 240000` on `health-correlate` so a
skipped or failed check can never reuse the previous run's data.

Use a read-only database role. The probe runs only `pg_is_in_recovery()`,
`pg_last_xact_replay_timestamp()` and a read of `pg_stat_replication`. Reading
`pg_stat_replication` needs `pg_monitor` (or `rds_superuser`) on the primary.
CloudWatch needs `logs:StartQuery`, `logs:GetQueryResults` and `logs:StopQuery`.

## Running

```bash
swamp workflow run health-check-and-alert                 # mock (default)
scripts/aws-demo.sh run health                            # real, against the demo database (aws-auth.md §3.5)
SWAMP_MOCK=false AWS_PROFILE=swamp-health-ro swamp workflow run health-check-and-alert # real, your own targets
```

To demo each severity in mock mode, pass `mockScenario`. It picks the
`health-*-<scenario>` instances, so nothing needs editing:

```bash
swamp workflow run health-check-and-alert --input mockScenario=outage
```

| mockScenario | Result |
| ------------ | ------ |
| `healthy` (default) | LOW (no route) |
| `lagging` | MEDIUM: replica lag 45000 ms (no route) |
| `degraded` | HIGH: 1 service down + DB down + 12.5% errors |
| `outage` | CRITICAL: every service down |

## Outputs

| Instance | Spec / data name | Key attributes |
| -------- | ---------------- | -------------- |
| health-http | `result` / `http` | `services[].status`, `latency_ms`, `downCount`, `usage` |
| health-db | `result` / `database` | `databases[].status`, `replicationLag_ms`, `maxReplicationLag_ms`, `usage` |
| health-logs | `result` / `logs` | `sources[].errorCount`, `errorRate`, `maxErrorRate`, `usage.bytesScanned` |
| health-correlate | `correlation` / `correlation` | `severity`, `reason`, `ruleId`, `metrics`, `inputs`, `details` |
| health-route | `alert` / `last-alert` | `channels`, `message`, `suppressed`, `suppressionReason`, `lastSentAt` |

Every resource has a `usage` field (`apiCalls`, `bytesScanned`, `mocked`) for
cost-guard's meter.

## Cost controls (check-logs)

Logs Insights bills per byte scanned, so this step is the main cost:

- The window is the last `lookbackMinutes` (5 at most).
- Only the first `maxLogGroups` groups are queried. The rest are listed in
  `skippedLogGroups`.
- The whole run makes one `StartQuery` call, with
  `stats ... by @log | limit <queryLimit>`.
- Polling stops after `maxPolls`, and the query is then stopped with
  `StopQuery`.
- `statistics.bytesScanned` is recorded in `usage.bytesScanned`.
- On `throttle`, the step does not run at all.

## Alert routing and dedupe

| Severity | Channels (from rules) | Dedupe window |
| -------- | --------------------- | ------------- |
| CRITICAL | pagerduty, slack, email, sms | 5 min |
| HIGH | pagerduty, slack, email | 10 min |
| MEDIUM | slack, email | 30 min |
| LOW | email | 60 min |

- `email` and `sms` are not implemented. They are recorded as deliveries with
  `error: "channel not implemented"` and do not fail the step.
- The fingerprint is `<severity>:<ruleId>`. The same fingerprint inside its
  window is suppressed: no channel is called, and `lastSentAt` keeps the
  original send time, so the window does not slide.
- A new fingerprint always sends. That covers escalation (HIGH to CRITICAL) and
  a different rule.
- If a real Slack post fails, the step throws before it writes `last-alert`, so
  the next run tries again.

## Troubleshooting

| Symptom | Cause / fix |
| ------- | ----------- |
| correlate: `No fresh HTTP or database check data` | Both checks were skipped, failed, or are older than `maxAgeMs`. Check the cost-guard decision and the check steps. |
| `inputs.logs: "excluded"` | The run was throttled. This is expected. |
| `inputs.logs: "stale"` / `"missing"` | check-logs failed (it has allowFailure) or hasn't run yet. Check the step error. |
| check-logs: `not complete after N polls; stopped to cap cost` | The query was too slow. Reduce `maxLogGroups`, or raise `maxPolls`. |
| check-logs: `Loki is fixture-only` | Loki has no real client. Use CloudWatch, or mock mode. |
| DB `DOWN` with `Unsupported connection scheme` | Only `postgres://` / `postgresql://` URLs are probed. |
| Replica lag high while everything looks fine | On an idle primary, `pg_last_xact_replay_timestamp()` stops advancing. Use a heartbeat write, or add `role: primary` instances. |
| No alert arrived | Look at `last-alert`: `suppressed: true` means a duplicate fell inside the window, and `channels` lists what was delivered. |

## Tests

```bash
deno test --no-lock --allow-env --allow-read extensions/behaviors/health/
```

`correlate_engine_test.ts` checks that `rules.ts` matches the JSON contract. It
covers all four rules, the boundary values (httpDown 2/3, errorRate 10/10.01,
lag 30000/30001) and first-match precedence.
