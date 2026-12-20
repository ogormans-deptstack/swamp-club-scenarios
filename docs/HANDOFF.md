# Handoff: status and next steps

Read this first if you are an agent (Claude Code, OpenCode, Rex) picking up this repo.
Approved plan: `~/.claude/plans/use-the-files-in-snappy-pizza.md`. Specs: `specs/` (copied from the /tmp handoff package).

## Goal
Three Swamp demo workflows (audit, rotation, health), plus a cost-control agent ("cost-guard") so they can't spike AWS costs, plus a secure AWS auth design for a single standalone account.

## Decisions (from the user)
- **Public showcase:** https://github.com/ogormans-deptstack/swamp-club-scenarios (scrubbed, squashed history; the full local history is on the unpushed `private-history` branch). Overview page: docs/index.html (GitHub Pages). Schedules are Swamp-native (`trigger.schedule`, run with `swamp serve`); see docs/operations.md. Lab #5644 follow-up text: docs/lab-5644-followup.md.
- **UPDATE 2026-12-20 (latest):** the target is a personal **Free plan** account <ACCOUNT_ID> (standalone, $100 credits until 2027-06-20). Auth is `iam_user` + `aws login`. Budgets: account scope, gross of credits, $15/month. KMS and the unused-access analyzer are off to save credits. The user will test later this week. See docs/aws-auth.md §0.
- An account shared with other teams works too: **SSO** for humans, and **swamp-only** budgets (`budget_scope=swamp_tag`, cost-guard `budget.source: metered`). See docs/aws-auth.md §0b.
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
| Behavior instances (`models/`) | ✅ all created. Health and rotation use **placeholder targets**; replace them before running with `SWAMP_MOCK=false` |
| Workflows (`workflows/workflow-<name>.yaml`; swamp only loads that name pattern) | ✅ all 4 validate and run in mock mode |
| Mock-mode verification | ✅ audit summary correct · health = LOW, route skipped · rotation staging OK · forced test-connection failure → rollback ran, run failed, notify ran · admin password absent from run output and datastore · cost-guard run-rate block skipped all audit steps |
| Lockfile | ✅ `minimumDependencyAge: P14D` in deno.json; AWS SDK 3.1185.0, postgres 3.4.10 |
| Code review + security review | ✅ done, fixes committed |
| Scripted AWS login/bootstrap (`scripts/aws-login.sh`, 16 offline tests) | ✅ |

Mock vault secrets in the local `default` vault: `HEALTH_DB_PRIMARY_URL` and `RDS_ADMIN_PASSWORD` (dummy values).

## Key findings
- An IAM Identity Center **account instance cannot grant AWS account access** (no permission sets). Humans therefore use SAML federation (preferred) or one IAM user with a passkey and no access keys, plus `aws login` (CLI 2.32 or later). They then assume the `swamp-*` roles, which have a 1h session limit and a permissions boundary. Details are in `docs/aws-auth.md`.
- The AWS Ops Agent for FinOps IAM prefix is `finops-agent:`. There is no Terraform resource for it yet, so the agent space is created in the console, in us-east-1.
- The `@swamp/aws/*` registry models only wrap CloudFormation CRUD, so they lack query APIs. That's why custom behaviors use pinned `npm:@aws-sdk/*` clients.

## Remaining work
- [x] Code and security review findings fixed (no CRITICAL; 1 HIGH, all MEDIUM, most LOW). 207 tests. Remaining LOW: previousHash is unsalted SHA-256 of the pre-rotation password (`rotation/generate_secret.ts`); consider HMAC.
- [ ] Before real rotation: set `sslRootCertPath` to the RDS global bundle in the rotation-db/rollback/test models.
- [x] A cost-guard block now fails the run (not-blocked assert in all 4 workflows).
- [ ] Optional: route MEDIUM health alerts to Slack (add MEDIUM to the route-alert guard).
- [ ] (shared account only) Ask an org admin to activate the `swamp-managed` cost allocation tag.
- [ ] Free account: create the IAM user (passkey, no keys), fill in the TODOs in infra/terraform.tfvars, then `scripts/aws-login.sh configure --mode iam_user`, `login`, `bootstrap`, `finish-bootstrap`.
- [x] Cost-guard judges swamp's own metered spend (`budget.source: metered`, $25/month); mock runs never count. 224 tests.
- [ ] Confirm `github_repo` and `alert_email` in the git-ignored `infra/terraform.tfvars`.
- [ ] Real AWS: `scripts/aws-login.sh configure|login|bootstrap|finish-bootstrap` (docs/aws-auth.md §3.2), then a read-only audit and finops report with `SWAMP_MOCK=false AWS_PROFILE=swamp-audit-ro` / `swamp-finops-ro`. Only with the user's explicit go-ahead.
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
