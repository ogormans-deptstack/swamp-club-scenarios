# Handoff: status and next steps

Read this first if you are an agent (Claude Code, OpenCode, Rex) picking up this repo.
Approved plan: `~/.claude/plans/use-the-files-in-snappy-pizza.md`. Specs: `specs/` (copied from the /tmp handoff package).

## Goal
Three Swamp demo workflows (audit, rotation, health), plus a cost-control agent ("cost-guard") so they can't spike AWS costs, plus a secure AWS auth design for a single standalone account.

## Decisions (from the user)
- **Public showcase:** https://github.com/ogormans-deptstack/swamp-club-scenarios (scrubbed, squashed history; the full local history is on the unpushed `private-history` branch). Overview page: docs/index.html (GitHub Pages). Schedules are Swamp-native (`trigger.schedule`, run with `swamp serve`); see docs/operations.md. Lab #5644 follow-up text: docs/lab-5644-followup.md.
- **Target (confirmed 2026-12-22):** personal trial (**Free plan**) account <ACCOUNT_ID> (standalone, $100 credits until 2027-06-20). Auth is `iam_user` + `aws login`. Budgets: account scope, gross of credits, $15/month. KMS and the unused-access analyzer are off to save credits. Set up on 2026-12-23. Scripts start the real runs, and everything else stays in mock mode. See docs/aws-auth.md §0.
- Backends are AWS-native: Secrets Manager, RDS PostgreSQL, CloudWatch Logs Insights, and Slack. PagerDuty is mocked.
- Cost control has two layers: an in-workflow `cost-guard` preflight and meter, plus AWS Budgets, Cost Anomaly Detection and AWS Ops Agent for FinOps.
- Target: a single standalone AWS account with no Organizations.
- Runtime is Deno, via swamp. Bun is the fallback.
- The repo of record is `~/workspace/swamp-club-scenarios`. `~/swamp-club-demo`, made by Rex, has spec copies only and no implementation.

## Conventions
- Behaviors live in `extensions/behaviors/<scenario>/*.ts` (`export const behavior`) with `*_test.ts` beside them.
- Shared helpers in `extensions/behaviors/_shared/`:
  - `mock.ts`: real calls only when `SWAMP_MOCK=false`.
  - `redact.ts`: SHA-256 hashing and secret scrubbing.
  - `usage.ts`: every resource carries `usage {apiCalls, bytesScanned, mocked}` for cost-guard.
  - `slack.ts`: webhook poster that redacts and mocks.
- Every workflow has a first job `cost-guard`, which runs method `preflight` with input `workflow: <name>`. Later steps set `guard: ${{ data.latest("cost-guard","decision").attributes.decision == "block" }}`.
- AWS credentials come only from the SDK default chain (AWS_PROFILE). Never put keys in args or vaults.
- Run tests with `deno task test`. Agents working in parallel used `--no-lock`.
- Pin npm/jsr versions published at least two weeks ago.
- Swamp CLI: `~/.local/bin/swamp`. Auth: `SWAMP_API_KEY="$(cat /tmp/swamp_api_key.temp)"` per command. Never print the key. Move it to the keychain and delete the file when done.
- Pulled extensions: `@webframp/aws/cost-explorer` (used for top cost drivers in the daily report) and `@bixu/slack` (installed, unused).

## Status (2026-12-20, end of Claude session 1)
| Part | State |
|---|---|
| Scaffold + shared helpers | ✅ |
| Audit, health, rotation, cost-guard behaviors | ✅ 187 tests pass (`deno task test`, with lockfile), check and lint clean, about 98% line coverage per scenario |
| Infra (OpenTofu) + `docs/aws-auth.md` | ✅ `tofu validate` passes |
| Behavior instances (`models/`) | ✅ default set created. The `development`/`production` rotation sets and the mock-scenario health sets come from `scripts/create-instances.sh`. Real targets for health and staging rotation come from `scripts/aws-demo.sh up`; the other rotation sets use **placeholders** |
| Workflows (`workflows/workflow-<name>.yaml`; swamp only loads that name pattern) | ✅ all 4 validate and run in mock mode |
| Mock-mode verification | ✅ audit summary correct · health = LOW, route skipped · rotation staging OK · forced test-connection failure → rollback ran, run failed, notify ran · admin password absent from run output and datastore · cost-guard run-rate block skipped all audit steps |
| Lockfile | ✅ `minimumDependencyAge: P14D` in deno.json; AWS SDK 3.1185.0, postgres 3.4.10 |
| Code review + security review | ✅ done, fixes committed |
| Scripted AWS login/bootstrap (`scripts/aws-login.sh`, 41 offline tests) | ✅ applied 2026-12-23. Cost Anomaly Detection comes with a second `bootstrap` (below) |
| Throwaway AWS targets and real runs (`scripts/aws-demo.sh`, `infra/demo/`, 29 offline tests) | ✅ `up` and all four real runs worked on 2026-12-23. Not yet checked with `tofu validate` |
| Scheduled runs without a server (`scripts/aws-fargate.sh`, `infra/fargate/`, 77 offline tests) | ✅ `up` and a real audit run worked on 2026-12-23, and the scheduled audits since then succeeded. The second job, `checkin`, works since 2026-12-26 |
| Cloud check-in, a spike (`extensions/behaviors/checkin/`, `scripts/create-checkin.sh`, `docs/check-in.md`) | ✅ Works in a real account since 2026-12-26: it found both example APIs and published the page. Its first run failed because `publish` refused a global argument, which swamp passes along with a method's own; a test now checks this for every behavior. AppSync works there too since 2026-12-27. AgentCore runtimes were added that day. The call works there, but the account has no runtimes to find |

Mock vault secrets in the local `default` vault: `HEALTH_DB_PRIMARY_URL` and `RDS_ADMIN_PASSWORD` (dummy values). `scripts/create-instances.sh` adds `RDS_ADMIN_PASSWORD_DEVELOPMENT` and `RDS_ADMIN_PASSWORD_PRODUCTION`, also dummies.

## Key findings
- An IAM Identity Center **account instance cannot grant AWS account access** (no permission sets). Humans therefore use SAML federation (preferred) or one IAM user with a passkey and no access keys, plus `aws login` (CLI 2.32 or later). They then assume the `swamp-*` roles, which have a 1h session limit and a permissions boundary. Details are in `docs/aws-auth.md`.
- The AWS Ops Agent for FinOps IAM prefix is `finops-agent:`. There is no Terraform resource for it yet, so the agent space is created in the console, in us-east-1.
- The `@swamp/aws/*` registry models only wrap CloudFormation CRUD, so they lack query APIs. That's why custom behaviors use pinned `npm:@aws-sdk/*` clients.

## Remaining work
- [x] Code and security review findings fixed (no CRITICAL; 1 HIGH, all MEDIUM, most LOW). 207 tests. Remaining LOW: previousHash is unsalted SHA-256 of the pre-rotation password (`rotation/generate_secret.ts`); consider HMAC.
- [x] 2026-12-23: the staging rotation instances take `dbHost` and `sslRootCertPath` from the environment, which `scripts/aws-demo.sh` sets.
- [x] A cost-guard block now fails the run (not-blocked assert in all 4 workflows).
- [ ] Optional: route MEDIUM health alerts to Slack (add MEDIUM to the route-alert guard).
- [x] 2026-12-23: free account: IAM user, `configure`, `login` and `bootstrap` done.
- [x] 2026-12-23: first real runs: `audit`, `finops`, `health` (LOW) and `rotation` (staging) all succeeded. Slack was mocked, and `finops` had no cost data yet.
- [x] 2026-12-23: Cost Anomaly Detection is on. The second `bootstrap` added the tag monitor and the alert, and reused the monitor AWS had made.
- [x] 2026-12-23: `scripts/serve-auth.sh` ran, so `swamp serve` asks for a token (docs/operations.md).
- [x] 2026-12-23: mock runs have their own cost-guard ledger. A scheduled mock report had used up one of the day's two real `cost-guard-daily` runs. 231 tests.
- [x] Cost-guard judges swamp's own metered spend (`budget.source: metered`, $25/month); mock runs never count. 224 tests.
- [x] 2026-12-22: the meter no longer counts swamp's own method reports as Cost Explorer calls (it booked $0.03 per `cost-guard-daily` run, even mocked), and that workflow skips Cost Explorer in mock mode. 228 tests.
- [ ] Run `scripts/create-instances.sh` once, with `swamp serve` stopped. Until then only `environment=staging` and `mockScenario=healthy` have instances.
- [ ] Cost alerts: `alert_email` for the trial account is set since 2026-12-26 (git-ignored `infra/terraform.tfvars`). Run `up`, then click the link in the email AWS sends. Until then no alert arrives through SNS.
- [ ] `scripts/aws-demo.sh down`, then `scripts/aws-login.sh finish-bootstrap` (docs/aws-auth.md §3.3 and §3.5). Only with the user's explicit go-ahead.
- [x] 2026-12-23: real *scheduled* runs: one `swamp serve` has one `AWS_PROFILE`, and each role covers one workflow, so serve stays in mock mode. Instead EventBridge Scheduler starts a Fargate task per run, with the data in S3. Built for the audit (docs/operations.md, docs/aws-auth.md §3.6), and its first real run worked.
- [x] 2026-12-23: `aws-fargate.sh swamp` found no data after a real run. Swamp's reading commands only look at the local copy, never in S3, so the script now runs `swamp datastore sync --pull` first.
- [x] 2026-12-26: `aws-fargate.sh status` says whether the scheduled runs worked, without a sign-in to the AWS console. Not yet run against the real data.
- [x] 2026-12-26: every apply replaced the anomaly monitor for swamp's tag, because AWS stores the tag key as `user:<key>`. Tofu now ignores that.
- [ ] Fargate: an alert for failed runs, and the other workflows.
- [x] 2026-12-26: check-in: `up examples`, `run checkin` and `context` worked. The next steps are in docs/check-in.md.
- [x] 2026-12-27: the user published the check-in as `@ogormans/environment-check-in` 2026.12.26.1 (docs/check-in.md). The store gives it 100 of 100. Extensions are not vetted: a finished push shows up at once.
- [x] 2026-12-27: the user published 2026.12.27.1, which adds AppSync, and 2026.12.27.2, which adds AgentCore runtimes. The store gives the latest 100 of 100.
- [x] 2026-12-27: 2026.12.27.2 in the trial account: `up examples`, `run checkin` and `context` worked, with no gap for runtimes in any of the three regions. The account has no runtimes, so finding a real one is still untested.
- [x] 2026-12-27: committed, so the GitHub repo that the store links to has the extension's source.
- [x] 2026-12-27: `deno task check` added the check-in's AWS clients to `deno.lock`, so Fargate runs the locked versions.
- [x] 2026-12-27: AppSync in the trial account: `up examples`, `run checkin` and `context` worked. The page showed `example-prices` and `example-order-events` with address, owner and purpose, warned about the key of `example-prices`, and called neither of them new.
- [x] 2026-12-28: the check-in extension got the name `@ogormans/cloud-check-in`, starting with version 2026.12.28.1, so that other clouds fit in (the user's decision). `swamp extension deprecate @ogormans/environment-check-in --reason "Renamed" --superseded-by @ogormans/cloud-check-in` points people from the old name to the new one. Its behaviors have new names too, because Swamp refuses an instance name that belongs to another type. This repo's own workflow and behaviors keep their names: the job in Fargate and its cost records go by them.
- [x] 2026-12-28: a check makes at most 5 calls a second to each AWS service in a region (`extensions/behaviors/checkin/pace.ts`, version 2026.12.28.2). Before, it could use up the 15 calls a second that AWS allows an account to Lambda, and the account's own deployments share those. The numbers are in docs/check-in.md.
- [x] 2026-12-28: AWS stays first. Azure and Google Cloud come later (the user's decision). There are test accounts for both.
- [ ] Move the Swamp API key out of /tmp/swamp_api_key.temp into the keychain.

## Original Phase 2 list (mostly done)
1. Finish and commit rotation, health and cost-guard.
2. Move the inline `npm:@aws-sdk/*` imports into the `deno.json` import map, then regenerate `deno.lock` without `--no-lock` so transitive `@aws-sdk/*` packages are pinned at least two weeks old. The audit agent saw 3.1194.0 pulled in, which is too new.
3. ~~Fix the audit login hint~~ done (`806fa52`).
3b. **Unify the cost-guard guard convention. CANONICAL = cost-guard's:** a job `cost-preflight` holds step `preflight` (cost-guard.preflight, `workflow: <wf>`) and an assert `data.latest("cost-guard", "decision-<wf>").attributes.decision != "block"`. Every real job dependsOn cost-preflight succeeded. The final job `cost-meter` calls meter with condition `completed`. Throttle-skippable steps use `guard: ${{ data.latest("cost-guard","decision-<wf>").attributes.decision == "throttle" }}`. The full snippet is in `docs/cost-guard.md`. Rewrite the audit, health and rotation workflows to match. Previously: Audit uses `data.latest("cost-guard","decision").attributes.decision`, while health uses `steps.preflight.outputs.decision`. Pick whichever `swamp workflow validate` accepts and apply it to all 4 workflows. Health's throttle path skips check-logs; correlate ignores data older than `maxAgeMs`.
3d. Cost-guard instances: `cost-guard` (configPath, region, accountId?, slackWebhookUrl?), `finops-report` (+ finopsAgentSpaceArn?, costExplorerBehavior=cost-explorer), and `cost-explorer` of type `@webframp/aws/cost-explorer` with `{region: us-east-1}` and no profile. That extension has NO mock mode, so its step is allowFailure and finops-report falls back to fixtures. The FinOps agent has no SDK yet, so its live client returns "unavailable" (`TODO(finops-agent-sdk)`).
3c. Health instance args: `health-http` needs `services`, `health-db` needs `databases` (connectionString via `vault.get`), `health-logs` needs `logGroups`. Methods are `check`/`check`/`check`/`evaluate`/`route`. `mockScenario` can be healthy, lagging, degraded or outage (giving LOW, MEDIUM, HIGH or CRITICAL). MEDIUM is currently not routed; add it to the route-alert guard if you want it posted to Slack.
4. Create the behavior instances with `swamp behavior create`. Each agent's report lists names, types and global args. Audit's are `audit-ec2`, `audit-dns`, `audit-tags` (requiredTags, ec2Behavior), `audit-compare`, `audit-report`.
5. Run `swamp workflow validate` on all 4 workflows. Check whether a step skipped by its guard leaves its job "succeeded". Drop the top-level `tags:` if it's rejected.
6. `SWAMP_MOCK=true swamp workflow run` each workflow. Forcing the mock spend over budget must make cost-guard return `block` and skip downstream steps.
7. Run the code-reviewer and security-reviewer agents in parallel, then fix CRITICAL and HIGH findings.
8. Real AWS only after the user explicitly approves, and read-only first (audit and the FinOps report).
