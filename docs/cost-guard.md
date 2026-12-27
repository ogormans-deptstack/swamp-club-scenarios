# cost-guard: keeping swamp workflows from spiking the AWS bill

cost-guard protects the AWS bill from four workflows: `cloud-resource-audit`,
`credential-rotation`, `health-check-and-alert` and `environment-check-in`. It
has two layers:

| Layer | What | Where |
| ----- | ---- | ----- |
| 1. In-workflow guard | `preflight` (job 0) decides **allow / throttle / block**; `meter` (last job) prices the run and alerts on spikes | `@swamp-club-scenarios/cost-guard/cost-guard` (instance `cost-guard`) |
| 2. Continuous monitoring | Daily FinOps summary from AWS Ops Agent for FinOps, Cost Anomaly Detection, Cost Optimization Hub, Compute Optimizer and Cost Explorer top drivers | `@swamp-club-scenarios/cost-guard/finops-report` (instance `finops-report`) + workflow `cost-guard-daily` |

Code: `extensions/behaviors/cost-guard/`. Config: `config/cost-limits.yaml`.

## Behavior instances

| Name | Type | globalArguments |
| ---- | ---- | --------------- |
| `cost-guard` | `@swamp-club-scenarios/cost-guard/cost-guard` | `configPath` (default `config/cost-limits.yaml`), `region` (default `us-east-1`), `accountId` (12 digits, optional: needed for AWS Budgets `DescribeBudget`), `slackWebhookUrl` (optional, vault expression) |
| `finops-report` | `@swamp-club-scenarios/cost-guard/finops-report` | `configPath`, `region`, `slackWebhookUrl`, `finopsAgentSpaceArn` (optional), `costExplorerBehavior` (default `cost-explorer`), `costDriversMaxAgeHours` (default 26) |
| `cost-explorer` | `@webframp/aws/cost-explorer` (registry) | `region: us-east-1` (omit `profile` to use the default credential chain) |

Never pass AWS keys. Live calls use only the SDK default credential chain.
`SWAMP_MOCK` decides the mode (see `_shared/mock.ts`): every value except
`false` means mock mode, which uses fixtures and makes no network calls.
`@webframp/aws/cost-explorer` has no mock mode, so `cost-guard-daily` skips its
step unless `SWAMP_MOCK=false`. In mock mode `finops-report` uses fixture cost
drivers instead.

## Layer 1: preflight

`preflight(workflow)` writes these resources on the `cost-guard` instance:

| Resource (spec / instance) | Contents |
| -------------------------- | -------- |
| `decision` / `decision-<workflow>` | `{ workflow, decision, reasons[], monthToDateUsd, forecastUsd, budgetUsd, runsInLastHour, runsToday, bytesToday, checkedAt, spendSource: metered\|account, costDataSource: cache\|live\|unavailable, costDataError, usage, slack }` |
| `costCache` / `cost-snapshot` | Spend snapshot shared by all workflows, tagged `source: metered\|account` (account: Cost Explorer + Budgets) |
| `runLedger` / `runs-<workflow>` | Timestamps of admitted (non-blocked) runs from the last 25 h. Mock runs go to `mock-runs-<workflow>`, so they never use up a real run's limits |

The decision instance is named per workflow (`decision-<workflow>`) so that
concurrent workflows cannot read each other's decision between job 0 and the
assert.

### Budget sources (`budget.source`)

`budget.source` decides which spend the budget is compared with. It is
validated with zod and defaults to `account`, so older configs keep working
unchanged.

| Source | Month-to-date | Forecast | Budget | AWS calls |
| ------ | ------------- | -------- | ------ | --------- |
| `metered` (this repo) | Sum of the run costs that `meter` recorded this UTC month across **every workflow listed in `workflows:`** (instances `meter-<workflow>`) | Linear: MTD ÷ elapsed days × days in month. Today counts as elapsed, so on the 1st it is MTD × days in month | `budget.monthlyUsd` | none |
| `account` | Account-wide Cost Explorer `GetCostAndUsage` | Cost Explorer `GetCostForecast` | AWS Budgets `budget.name`, else `budget.monthlyUsd` | 3 (≈ $0.02) |

**Why metered is used here.** The target is a trial account with a fixed pot of
credits. `metered` judges swamp's own estimated spend (`budget.monthlyUsd: 15`,
hard cap $14.25, throttle/block at 80%/100% of forecast) and makes no Cost
Explorer calls, which saves $0.01 per call. It also suits an account shared with
other teams. In `account` mode, their spend would count against swamp's budget
and block workflows for costs swamp did not cause.

Every `reasons` string names the source that was judged: `swamp metered spend
forecast …` or `account spend month-to-date …`. The decision record also has
`spendSource: metered|account`.

Metered details:

* `meter` stores a running `month: { month: "YYYY-MM", costUsd }` total in each
  `meter-<workflow>` record, so trimming the run history (`meter.historyLimit`)
  never loses month-to-date spend. Records written before this field existed
  fall back to summing the stored runs from the current month.
* A workflow that has never been metered counts as $0. This is not an error.
* If a `meter-<workflow>` record cannot be read or fails schema validation,
  there is no snapshot and `failMode` applies (`closed`: block, or throttle for
  essential workflows). A corrupt ledger is never read as $0.
* Metered snapshots are never reused from the cache. Reading them is free, and a
  cached one would hide spend that `meter` recorded since. They are still
  written to `cost-snapshot` with `source: metered`. Cache hits require the same
  mock mode **and** the same source, so a cached account snapshot never stands
  in for metered data, or the other way round. A cached snapshot with no
  `source` is treated as an account snapshot.
* The figures are estimates from `pricing` in `cost-limits.yaml`. Calls that a
  behavior did not report in `usage`, and ops with no listed price (shown in
  `unpricedOps`), are not counted.

**Relation to the AWS-side kill switch.** The Terraform in `infra/` creates an
AWS Budget with a kill-switch action. In a shared account
(`budget_scope = "swamp_tag"`), that budget is
scoped by cost-allocation tag to `swamp-managed` resources. AWS cannot tag API
request charges (Cost Explorer $0.01 requests, Secrets Manager/KMS API calls,
CloudWatch `GetMetricData`, Logs Insights scans), so the tag-scoped budget
undercounts what swamp actually costs. It is also delayed by billing latency
(hours) and by cost-allocation-tag activation (up to 24 h). The metered
preflight guard is therefore the primary control, and the tag-scoped budget is
the backstop. The account-wide budget in `infra/` only sends alerts.

### Inputs and caching (account mode)

* Cost Explorer `GetCostAndUsage`: month-to-date `UnblendedCost` from the 1st of
  the month up to today (end date exclusive). On the 1st of the month this call
  is skipped and month-to-date is 0.
* Cost Explorer `GetCostForecast`: forecast from today to the end of the month.
  The month forecast is month-to-date plus this remainder. If Cost Explorer
  returns `DataUnavailableException` (not enough history), preflight projects
  month-to-date linearly instead.
* AWS Budgets `DescribeBudget`: reads the limit of `budget.name`. If the budget
  is missing, unreadable, or not in USD, preflight uses `budget.monthlyUsd`.
* Each Cost Explorer request costs $0.01, so the snapshot is cached for
  `cache.ttlMinutes` (60). Inside that window, preflight reads the
  `cost-snapshot` resource and makes no AWS calls. A stale cache is never used
  for a decision.

SDK packages are pinned to one version: `npm:@aws-sdk/client-cost-explorer@3.1185.0`,
`client-budgets`, `client-cost-optimization-hub` and `client-compute-optimizer`,
all `@3.1185.0`, published 2026-12-04. The registry `cost-explorer` behavior
pins its own `3.1179.0`.

### Rules (`config/cost-limits.yaml`)

| Condition | Result |
| --------- | ------ |
| forecast ≥ `blockForecastPct` (100%) of budget | block |
| month-to-date ≥ `hardCapMtdUsd` | block |
| admitted runs in the last hour ≥ `maxRunsPerHour` | block |
| admitted runs today (UTC) ≥ `maxRunsPerDay` | block |
| forecast ≥ `throttleForecastPct` (80%) | throttle |
| runs in the last hour ≥ `softRunsPerHour` | throttle |
| Logs Insights bytes scanned today ≥ `maxLogsBytesPerDay` | throttle |
| otherwise | allow |

The most severe result wins, and every triggered rule is listed in `reasons`.
All comparisons are `>=`, and tests cover the boundaries (for example, 79.99%
allows and 80% throttles).

Per-workflow limits:

| Workflow | maxRunsPerHour | soft | other |
| -------- | -------------- | ---- | ----- |
| health-check-and-alert | 12 | 10 | maxLogsBytesPerDay 1 GiB |
| cloud-resource-audit | 4 | 3 | |
| environment-check-in | 4 | 3 | |
| credential-rotation | 2 | | `essential: true` |
| cost-guard-daily | | | maxRunsPerDay 2 |
| any other workflow | 6 (`defaults`) | | a reason notes that it is unlisted |

### Fail closed

* If the cost data (account: Cost Explorer; metered: the `meter-<workflow>`
  ledgers) cannot be read and there is no fresh cache, preflight
  blocks when `failMode: closed` (the default). With `failMode: open` it allows
  the run and records the reason.
* `essential: true` workflows (credential rotation) get **throttle** instead of
  block for budget and missing-data findings, so a bill or an outage at Cost
  Explorer never stops a credential rotation. Run-rate limits still block them.
* If the config is invalid or missing, preflight **throws**. The step fails,
  so the workflow fails. The config is validated with zod and unknown keys are
  rejected.
* Blocked runs are not added to the run ledger, and preflight posts a Slack
  message.

## Layer 1: meter

`meter(workflow)` reads the latest data of every behavior listed under
`workflows.<workflow>.behaviors` in the config, using `context.readModelData`.
It also reads its own `decision-<workflow>` record, so each workflow pays for
the Cost Explorer calls its preflight made. From each record it takes the
`usage` object (`_shared/usage.ts`: `apiCalls` keyed `service:Operation`, plus
`bytesScanned`). Data versions the meter has already seen are skipped, so a
re-run never double-counts.

Some behaviors make billable calls but write no `usage` object, for example the
registry `cost-explorer` behavior. For these, `externalUsage` gives the calls to
charge per new data version. Swamp also stores its own method reports under the
behavior's name, even when a call fails. The meter ignores those.

The run is priced from `pricing` and appended to `meterRun` / `meter-<workflow>`.
That resource keeps the last 200 runs and holds `latest`, `analysis`,
`invalidSources` and `slack`. Slack is alerted when either:

* run cost > `spikeMultiplier` (2) × the average of the last `baselineRuns` (10)
  runs, once at least `minBaselineRuns` (3) exist and cost ≥ `minAlertUsd`; or
* bytes scanned today exceed the workflow's `maxLogsBytesPerDay`.

### Prices used

These are us-east-1 list prices, taken from the AWS pricing pages below. They
were **not re-fetched on 2026-12-20**, so check them before relying on the
dollar figures.

| Key | USD | Source |
| --- | --- | ------ |
| `ce:*` | 0.01 / request | https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/ |
| Logs Insights bytes | 0.005 / GB scanned | https://aws.amazon.com/cloudwatch/pricing/ |
| `secretsmanager:*` | 0.05 / 10,000 calls | https://aws.amazon.com/secrets-manager/pricing/ |
| `kms:*` | 0.03 / 10,000 requests | https://aws.amazon.com/kms/pricing/ |
| `cloudwatch:GetMetricData` | 0.01 / 1,000 metrics | https://aws.amazon.com/cloudwatch/pricing/ |
| `budgets:*` (reads) | 0 | https://aws.amazon.com/aws-cost-management/aws-budgets/pricing/ |
| `cost-optimization-hub:*` | 0 | https://aws.amazon.com/aws-cost-management/cost-optimization-hub/ |
| `compute-optimizer:*` | 0 (basic recommendations) | https://aws.amazon.com/compute-optimizer/pricing/ |
| `ssm:*` | 0 (standard throughput) | https://aws.amazon.com/systems-manager/pricing/ |
| `finops-agent:*` | 0 (preview, standalone) | AWS Cloud Financial Management blog, below |
| `s3:PutObject` | 0.005 / 1,000 requests | https://aws.amazon.com/s3/pricing/ |
| `ec2:*`, `route53:*`, `rds:*`, `tag:*`, `sts:*`, `apigateway:*`, `appsync:*`, `lambda:*`, `elasticloadbalancing:*`, `bedrock-agentcore:*` | 0 (control-plane reads) | |

Operations that have no price are listed in `latest.unpricedOps` and priced at $0.

## Wiring another workflow

Make preflight **job 0** and meter the **last job**. Replace `<wf>` with the
workflow name, which must be a key in `cost-limits.yaml`:

```yaml
jobs:
  - name: cost-preflight
    description: cost-guard gate - fails the run when the decision is block
    steps:
      - name: preflight
        task:
          type: behavior
          behavior: cost-guard
          methodName: preflight
          inputs:
            workflow: <wf>
      - name: not-blocked
        dependsOn:
          - step: preflight
            condition:
              type: succeeded
        task:
          type: assert
          expr: >-
            data.latest("cost-guard", "decision-<wf>").attributes.decision != "block"
          message: cost-guard blocked <wf>; see data.latest("cost-guard", "decision-<wf>")
          severity: high

  # ... every existing job gets this dependency (directly or transitively):
  - name: first-real-job
    dependsOn:
      - job: cost-preflight
        condition:
          type: succeeded
    steps: [...]

  - name: cost-meter
    description: price this run and alert on spikes (always last)
    dependsOn:
      - job: <last-real-job>
        condition:
          type: completed        # meter even when the work failed
    steps:
      - name: meter
        task:
          type: behavior
          behavior: cost-guard
          methodName: meter
          inputs:
            workflow: <wf>
```

A block fails the `not-blocked` assert. Every job that depends on
`cost-preflight` with `succeeded` is then skipped, and so is the meter, because
nothing ran.

**Throttle** lets the run go ahead. To skip expensive steps while throttled,
add a guard. A guard skips the step when it is truthy:

```yaml
      - name: logs-insights-query
        guard: >-
          ${{ data.latest("cost-guard", "decision-<wf>").attributes.decision == "throttle" }}
```

Behaviors must write a `usage` object (`_shared/usage.ts`) for the meter to
price their calls, or have an `externalUsage` entry in the config.

## Layer 2: cost-guard-daily and finops-report

`workflows/cost-guard-daily.yaml` runs daily at 07:00 UTC:

`preflight(workflow=cost-guard-daily)` → assert not blocked →
`cost-explorer.get_top_cost_drivers(days=30, limit=10)` (`allowFailure`, skipped in mock mode) →
`finops-report.summarize` → `cost-guard.meter(workflow=cost-guard-daily)`.

`finops-report.summarize` is read-only. It writes `summary` / `finops-summary`
and posts it to Slack. Its data is **account-wide**, so in a shared account it
includes other teams' spend. It is informational only and never feeds the
preflight decision, which in metered mode judges swamp's own spend. The Slack
text says so: the header reads `(account-wide, informational)` and the drivers
heading reads `Top cost drivers (account-wide)`. Its sources:

1. AWS Ops Agent for FinOps findings, read through the `FinOpsAgentClient`
   interface (see below).
2. Cost Anomaly Detection `GetAnomalies` for the last `report.anomalyLookbackHours`
   (24) hours. This counts as one Cost Explorer request ($0.01).
3. Cost Optimization Hub `ListRecommendations`, ordered by estimated monthly
   savings.
4. Compute Optimizer `GetRecommendationSummaries`.
5. The newest `costDrivers` record from the registry `cost-explorer` behavior,
   reused rather than queried again (CLAUDE.md rule 3). Data older than
   `costDriversMaxAgeHours` is marked `stale`.

Each source fails independently: a failing source shows up as `error`,
`unavailable` or `stale` in `sections`, and the other sources are still
reported. Items are ranked by severity (≥ $100 high, ≥ $10 medium), then
anomalies and findings before savings, then by impact. The top `report.topN`
(10) items go to Slack.

A swamp **report** extension (CLAUDE.md rule 8) would suit the cross-run
aggregation, such as a weekly trend over `finops-summary` and `meter-*`
history. It was not built here because `extensions/reports/` is outside this
component's paths.

## AWS Ops Agent for FinOps (preview)

Research done 2026-12-20.

**Confirmed**

* **Name and family.** The product was announced as *AWS FinOps Agent* in
  public preview on 2026-06-09, then renamed **AWS Ops Agent for FinOps
  (preview)**, a specialist in the **AWS Ops Agent** family. AWS Ops Agent is
  the renamed **AWS DevOps Agent** (renamed 2026-12-02, re:Invent 2026); its
  docs still live under `/devopsagent/`. Existing agent spaces, automations,
  context and memory carried over unchanged.
* **Capabilities.** Event-triggered investigations of Cost Anomaly Detection
  events and AWS Budgets alerts (correlated with CloudTrail, delivered to Jira
  or Slack); natural-language cost questions; recurring HTML, PDF or PPT
  reports; optimization opportunities pulled from Cost Optimization Hub and
  Compute Optimizer; organization-wide coverage through the management or
  delegated-admin account; Data Hub resource-level attribution. An AWS Ops
  Agent Agent Space can connect to one FinOps agent space in the same account.
* **IAM.** Service prefix `finops-agent`; service principal
  `finops-agent.amazonaws.com`; ARN form `arn:aws:finops-agent:*:<acct>:agentspace/*`.
  The service supports identity-based policies, a service-linked role
  (organization-wide agents) and service roles (agent role plus operator role,
  which trust `finops-agent.amazonaws.com` with `sts:AssumeRole` and
  `sts:SetSourceIdentity`). AWS managed policies: `FinOpsAgentAgentPolicy` and
  `FinOpsAgentOperatorPolicy`. The setup guide lists these actions:
  * Admin: `CreateAgentSpace`, `GetAgentSpace`, `ListAgentSpaces`,
    `UpdateAgentSpace`, `DeleteAgentSpace`, `Create/Get/List/Update/DeleteConnection`,
    `Create/Get/List/DeleteIntegration`, `CreateOneTimeLoginSession`
  * Operator: `CreateConversation`, `ListConversations`,
    `CreateTurn`/`GetTurn`/`ListTurns`/`CancelTurn`,
    `Accept/Reject/GetAgentRequest`, `CreateTask`/`GetTask`/`ListTasks`/`CancelTask`,
    `Create/Get/List/Update/DeleteAutomation`, document actions,
    `GetArtifactContent`/`GetArtifactMetadata`/`ListArtifacts`/`DeleteArtifact`,
    `ListRecords`, `SendFeedback`
  * AWS Ops Agent → FinOps specialist: `CreateConversation`, `CreateTurn`,
    `GetTurn`, `CancelTurn` on the FinOps agent-space ARN, plus
    `aidevops:AssociateService` on the Ops Agent side
* **Region.** US East (N. Virginia) only.
* **Pricing.** Not charged during the preview when used standalone. Use through
  AWS Ops Agent is billed at Ops Agent pricing.
* **Dependencies.** For full function you must opt in to Compute Optimizer,
  enable Cost Optimization Hub, and create at least one Cost Anomaly Detection
  monitor.

**Not available or unconfirmed (as of 2026-12-20)**

* **No AWS SDK client.** npm has no `@aws-sdk/client-finops-agent` or similar,
  and I found no public API reference. The docs only point generically to "an
  SDK and CLI to sign requests".
* Request and response shapes for `ListTasks`, `GetTask`, `ListArtifacts`,
  `ListRecords` and the rest are **unconfirmed**. So is whether they can be
  called outside the web app.
* **CloudFormation or Terraform support: not found (unconfirmed).**
* The Service Authorization Reference page `list_awsfinopsagent` exists, but I
  could not retrieve its full action table.

**Integration design**

`finops_agent.ts` defines the `FinOpsAgentClient` interface (`listFindings(since)`)
and two implementations:

* `createMockFinOpsAgentClient`: fixture findings, used in mock mode.
* `createUnconfirmedFinOpsAgentClient`: marked `TODO(finops-agent-sdk)`. It
  always rejects with `FinOpsAgentUnavailableError`, so live summaries show
  `finops-agent: unavailable` instead of calling an API name that was
  invented. When AWS publishes a client, implement it there, map tasks or
  artifacts to `FinOpsFinding`, and pin the package like the other SDKs.

Until then, the agent's own Slack and Jira delivery (configured in the FinOps
web app) complements this summary. The same raw signals (anomalies, Cost
Optimization Hub, Compute Optimizer) are read directly here.

Sources:

* https://aws.amazon.com/blogs/aws/aws-ops-agent-for-finops-preview-analyze-costs-across-your-organization-in-aws-organizations-and-ask-cost-questions-from-aws-ops-agent/
* https://aws.amazon.com/blogs/aws-cloud-financial-management/aws-finops-agent-is-now-public-preview
* https://aws.amazon.com/about-aws/whats-new/2026/06/aws-finops-agent-preview/
* https://docs.aws.amazon.com/finops-agent/latest/userguide/what-is.md
* https://docs.aws.amazon.com/finops-agent/latest/userguide/setting-up.md
* https://docs.aws.amazon.com/finops-agent/latest/userguide/security_iam_service-with-iam.md
* https://docs.aws.amazon.com/devopsagent/latest/userguide/whats-new.html
* https://docs.aws.amazon.com/devopsagent/latest/userguide/specialists-finops-specialist.html
* https://aws.amazon.com/ops-agent/
