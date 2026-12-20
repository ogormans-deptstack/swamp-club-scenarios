# Operations: running the workflows continually

The workflows run on Swamp's own scheduler, with no external agent or cron:
`swamp serve` registers every workflow that has a `trigger.schedule`.

| Workflow | Schedule | Why |
| --- | --- | --- |
| `health-check-and-alert` | every 15 min | 4 runs/h; the cost-guard limit is 12/h and Logs Insights is capped at 1 GiB/day |
| `cloud-resource-audit` | 06:00 Mon–Fri (Europe/London) | read-only inventory; limit 4 runs/h |
| `cost-guard-daily` | 07:00 UTC, one catch-up within 6h | FinOps summary; limit 2 runs/day |
| `credential-rotation` | **manual only** | destructive; prod needs a `manual_approval` gate |

## Start the scheduler

```sh
swamp serve                      # mock mode: SWAMP_MOCK is unset, so no AWS or Slack calls
swamp workflow schedule list     # each schedule's cron, next fire and pause state
```

Real AWS is opt-in only. Start serve with `SWAMP_MOCK=false` and with an `AWS_PROFILE` from `scripts/aws-login.sh`, and only after the bootstrap in [aws-auth.md](aws-auth.md). Swamp-native schedules need serve running on a host that stays up: your laptop while you're demoing, or a small always-on host later.

## Pause during incidents or maintenance

```sh
swamp workflow schedule pause health-check-and-alert --reason "maintenance" --until 2h
swamp workflow schedule resume health-check-and-alert
```

Pausing leaves the definition alone, and manual runs still work.

## Why a schedule can't run away with the bill

Every run starts with the cost-guard `preflight`. A schedule that fires too often, or a retry loop in an outside agent, hits several limits:
- the per-workflow `maxRunsPerHour`/`maxRunsPerDay` in `config/cost-limits.yaml`;
- the metered monthly budget;
- the `not-blocked` assert, which fails the run before any billable step.

The `meter` job always runs last and records what the run cost. AWS Budgets and the IAM-deny kill-switch are the outer layer (see [cost-guard.md](cost-guard.md)).

## Driving swamp from another agent or scheduler

If something else triggers runs (CI, an AI agent, cron):
- Call `swamp workflow run <name> --json` and read `status`. A cost-guard block is a **failed** run with only `preflight` executed. Treat it as "stop", not "retry".
- **Retries must be idempotent.** Re-running is safe here because the guards and data are keyed per workflow. Rotation is never retried blindly: it has its own retry-and-rollback logic.
- Keep mock as the default, and set `SWAMP_MOCK=false` explicitly per environment.
- Before running anything, check with `swamp workflow validate <name>`. Workflow files must be named `workflows/workflow-<name>.yaml`. `dependsOn` conditions are `always|succeeded|failed|completed|skipped` plus `and|or|not`.
