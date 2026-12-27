# Swamp Club scenarios

[![ci](https://github.com/ogormans-deptstack/swamp-club-scenarios/actions/workflows/ci.yml/badge.svg)](https://github.com/ogormans-deptstack/swamp-club-scenarios/actions/workflows/ci.yml)

AWS automation demos built on [Swamp](https://swamp-club.com). There are three operational scenarios, plus a **cost guard** that runs before and after every workflow so that none of them can spike the bill.

**Overview page:** <https://ogormans-deptstack.github.io/swamp-club-scenarios/>

| Scenario | Workflow | What it does |
| --- | --- | --- |
| Audit | `cloud-resource-audit` | Inventories EC2 and Route53 in parallel, checks required tags, finds dangling DNS and instances without DNS, then writes a summary. Read-only. |
| Rotation | `credential-rotation` | Rotates a Postgres password through Secrets Manager (SCRAM verifier, TLS `verify-full`), tests the login, rolls back on failure and posts a redacted Slack status. Prod has an approval gate. |
| Health | `health-check-and-alert` | Runs HTTP, DB and CloudWatch Logs checks, correlates them into a severity, and routes deduplicated alerts to Slack and PagerDuty (mocked). |
| Check-in (spike) | `environment-check-in` | Lists the APIs and MCP servers in an account, sees which ones name an owner and a purpose in their tags, and writes a page that AI agents read before they start. Read-only. See [docs/check-in.md](docs/check-in.md). |
| Cost guard | every workflow, plus `cost-guard-daily` | `preflight` decides `allow`, `throttle` or `block`. `meter` prices each run and flags spikes. The daily FinOps report draws on the AWS Ops Agent for FinOps, Anomaly Detection and the Optimization Hub. |

```
cost-guard:preflight ─▶ not-blocked (assert) ─▶ scenario jobs … ─▶ meter (always)
```

## Design highlights

- **Two cost layers.**
  - In the workflows: rate limits, a metered monthly budget that judges swamp's *own* spend (no Cost Explorer calls), fail-closed, and spike alerts.
  - In AWS (OpenTofu): Budgets with gross-of-credits tracking, an IAM-deny kill-switch, Anomaly Detection and the FinOps agent.
- **No long-lived keys.** Humans sign in with SSO or `aws login` (passkey MFA) and assume least-privilege `swamp-*` roles under a permissions boundary. CI uses GitHub OIDC, pinned to `main`. See [docs/aws-auth.md](docs/aws-auth.md).
- **Secrets never leave redaction.** Secrets are only hashed when logged. Redaction covers text and data, and tests assert that no secret appears in output or the datastore.
- **Mock by default.** Real calls happen only when `SWAMP_MOCK=false`.
- **Runs continually** on Swamp's native scheduler, or for real in AWS with no server: a Fargate task per run, with Swamp's data in an encrypted S3 bucket (proof of concept). See [docs/operations.md](docs/operations.md).

## Quickstart (mock mode, no AWS needed)

On a Mac, add `setopt interactivecomments` to `~/.zshrc`. Without it, zsh passes the notes after these commands on as arguments when you paste a line.

```sh
deno task test                                   # 265 tests
swamp workflow run cloud-resource-audit --json
swamp workflow run health-check-and-alert --json
scripts/serve-auth.sh                            # once: make serve ask for a token, and sign this machine in
swamp serve                                      # run the schedules
```

To run against a real account: [docs/aws-auth.md](docs/aws-auth.md) (bootstrap with `scripts/aws-login.sh`, then make real runs against a throwaway database with `scripts/aws-demo.sh`, or on a schedule with `scripts/aws-fargate.sh`), `infra/` (OpenTofu), and [docs/runbooks/](docs/runbooks/).

## Layout

```
extensions/behaviors/{audit,checkin,rotation,health,cost-guard,_shared}/   Deno TypeScript behaviors + tests
models/            behavior instances      workflows/   workflow DAGs (cron triggers)
config/            cost limits & pricing   infra/       OpenTofu: roles, boundary, OIDC, budgets, kill-switch
specs/             original scenario specs scripts/     aws-login.sh, aws-demo.sh, aws-fargate.sh, serve-auth.sh, publish.sh (+ offline tests), create-instances.sh, create-checkin.sh
publish/           the check-in as an extension for others; publish.sh builds it in dist/
```

MIT licensed.
