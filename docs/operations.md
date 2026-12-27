# Operations: running the workflows continually

The workflows run on Swamp's own scheduler, with no external agent or cron:
`swamp serve` registers every workflow that has a `trigger.schedule`.

| Workflow | Schedule | Why |
| --- | --- | --- |
| `health-check-and-alert` | every 15 min | 4 runs/h; the cost-guard limit is 12/h and Logs Insights is capped at 1 GiB/day |
| `cloud-resource-audit` | 06:00 Mon–Fri (Europe/London) | read-only inventory; limit 4 runs/h |
| `cost-guard-daily` | 07:00 UTC, one catch-up within 6h | FinOps summary; limit 2 runs/day |
| `environment-check-in` | 06:30 every day (Europe/London), only in Fargate | read-only list of APIs and MCP servers ([check-in.md](check-in.md)); limit 4 runs/h |
| `credential-rotation` | **manual only** | destructive; prod needs a `manual_approval` gate |

## Start the scheduler

```sh
scripts/serve-auth.sh            # once, before the first start: serve then asks for a token, and this machine has one
swamp serve                      # mock mode: SWAMP_MOCK is unset, so no AWS or Slack calls
swamp workflow schedule list     # each schedule's cron, next fire and pause state
```

`swamp serve` without token sign-in answers any program on this machine, and Swamp is removing that mode. Your swamp-club sign-in doesn't cover it: that one only tells swamp-club.com that you may use swamp. `serve-auth.sh` sets token sign-in in the git-ignored `.swamp/serve.yaml` and stores a token for this machine, valid for 30 days. Run it again, with serve stopped, to get a new one. Schedules don't need the token.

Leave serve in mock mode. It has one `AWS_PROFILE` for everything it schedules, and each `swamp-*` role covers only one workflow, so real scheduled runs would fail for the others. Start real runs by hand with `scripts/aws-demo.sh run audit|finops|health|rotation`, which picks the right role ([aws-auth.md §3.5](aws-auth.md)). Swamp-native schedules need serve running on a host that stays up. For real scheduled runs with no such host, see the next section.

While it runs, `swamp serve` holds the datastore's write lock, so other commands that write are refused. Send manual runs through it:

```sh
swamp workflow run health-check-and-alert --server http://127.0.0.1:9090
```

## Real scheduled runs without a server (proof of concept)

`scripts/aws-fargate.sh` runs two read-only jobs in AWS, on the schedules from the table above: `audit` (`cloud-resource-audit`) and `checkin` (`environment-check-in`).

```
EventBridge Scheduler ─▶ a Fargate task starts ─▶ swamp workflow run … ─▶ the task ends
```

```sh
scripts/aws-fargate.sh up             # shows two plans and asks for each. The first time it also asks for a swamp-club.com API key
scripts/aws-fargate.sh run            # one audit now: follows the log and reports the result
scripts/aws-fargate.sh run checkin    # the same for the check-in
scripts/aws-fargate.sh status         # did the scheduled runs work, and what did they find? Exits 1 if the last one is missing
scripts/aws-fargate.sh context        # the page the last check-in wrote for agents
scripts/aws-fargate.sh logs           # the logs of past runs, kept for 14 days
scripts/aws-fargate.sh swamp data query 'model("audit-report") && name == "summary"' --select content --single --json
scripts/aws-fargate.sh down           # deletes it, run history included
```

`up`, `run`, `logs` and `down` need `AdministratorAccess`, so use them between `bootstrap` and `finish-bootstrap` ([aws-auth.md §3.6](aws-auth.md)). The schedules keep running after that, and `status`, `swamp` and `context` keep working.

- **Swamp's data** (run history, results, cost-guard ledgers) is in the bucket `swamp-data-<account_id>`, encrypted with a KMS key of its own. Every run sees the ones before it, so the cost-guard limits hold. It is separate from the data of your local runs in `.swamp/`. Swamp's reading commands only look at a local copy, so `aws-fargate.sh swamp` brings that copy up to date first.
- **A rehearsal first:** `up` runs both jobs on your machine with made-up data before it changes anything in AWS, and stops if one fails.
- **Code:** `up` uploads the behaviors, models and workflows as they are on your machine, committed or not, and nothing git-ignored. Run `up` again after a change.
- **Access:** the task runs as `swamp-audit-ro`, with the same permissions boundary and kill-switch as your own runs. It accepts no inbound traffic.
- **Cost:** about $1.50 a month, of which $1 is the KMS key and $0.40 the stored API key. A run takes a few minutes and costs less than a cent.
- **Usage reports to swamp-club.com** are off, which is right for a client's account. `report_usage = true` in a git-ignored `infra/fargate/*.auto.tfvars` turns them on. They don't help with the quest: Swamp files reports sent with a collective's API key under the collective, and in a test on 2026-12-26 a run didn't move the user's own count.
- **A clean log:** each run first pulls all of Swamp's data. A new container has no index of it, and without one every step logs `Index merge failed, fast path stays unarmed` (harmless, tracked as swamp-club#3280).
- **What is missing:** nobody is told when a scheduled run fails, so check `status`. Every run asks swamp-club.com to confirm the API key, so a run fails while that site is down (a sign-in token in `SWAMP_SIGNIN_TOKEN` would avoid that). The other workflows don't run this way yet.

## Pause during incidents or maintenance

```sh
swamp workflow schedule pause health-check-and-alert --reason "maintenance" --until 2h
swamp workflow schedule resume health-check-and-alert
```

Pausing leaves the definition alone, and manual runs still work. This covers the schedules in `swamp serve`, not the one in AWS.

## Why a schedule can't run away with the bill

Every run starts with the cost-guard `preflight`. A schedule that fires too often, or a retry loop in an outside agent, hits several limits:
- the per-workflow `maxRunsPerHour`/`maxRunsPerDay` in `config/cost-limits.yaml`;
- the metered monthly budget;
- the `not-blocked` assert, which fails the run before any billable step.

The `meter` job always runs last and records what the run cost. AWS Budgets and the IAM-deny kill-switch are the outer layer (see [cost-guard.md](cost-guard.md)).

## Driving swamp from another agent or scheduler

If something else triggers runs (CI, an AI agent, cron):
- **Share the data first.** Without serve, each run is a separate process, so point every environment at its own S3 datastore (`SWAMP_DATASTORE`, or `swamp datastore setup`). On a throwaway machine with no shared data the cost guard sees no earlier runs and $0 spent, so its limits never trigger.
- Call `swamp workflow run <name> --json` and read `status`. A cost-guard block is a **failed** run with only `preflight` executed. Treat it as "stop", not "retry".
- **Retries must be idempotent.** Re-running is safe here because the guards and data are keyed per workflow. Rotation is never retried blindly: it has its own retry-and-rollback logic.
- Keep mock as the default, and set `SWAMP_MOCK=false` explicitly per environment.
- Before running anything, check with `swamp workflow validate <name>`. Workflow files must be named `workflows/workflow-<name>.yaml`. `dependsOn` conditions are `always|succeeded|failed|completed|skipped` plus `and|or|not`.
