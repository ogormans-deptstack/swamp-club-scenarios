# Runbook: Cloud Resource Audit (Scenario 1)

Read-only audit of EC2 instances and Route53 DNS. It finds instances missing
required tags, DNS records pointing at IPs no instance owns (dangling, a
subdomain-takeover risk in public zones), and running instances with a public
IP but no DNS record. It ends with a summary that has a compliance score and
recommendations.

- Workflow: `workflows/cloud-resource-audit.yaml`
- Behaviors: `extensions/behaviors/audit/`
- Makes no AWS write or mutating calls. The only APIs it calls are
  `ec2:DescribeInstances`, `route53:ListHostedZones` and
  `route53:ListResourceRecordSets`.

## Flow

```
cost-guard.preflight ─┬─> audit-ec2.list ──┬─> audit-tags.validate ──┐
                      │                    └─> audit-compare.compare ┼─> audit-report.generate
                      └─> audit-dns.list ──────┘                     │
```

Every job depends on `cost-guard` succeeding. Each audit step has a guard that
skips it when `data.latest("cost-guard", "decision").attributes.decision` is
`"block"`. Jobs depend on each other with `condition: succeeded`, so the run
stops at the first failure (fail fast).

## One-time setup

```bash
swamp behavior create @swamp-club-scenarios/audit/list-ec2-instances audit-ec2
swamp behavior create @swamp-club-scenarios/audit/list-dns-records   audit-dns
swamp behavior create @swamp-club-scenarios/audit/validate-tags      audit-tags
swamp behavior create @swamp-club-scenarios/audit/compare-dns        audit-compare
swamp behavior create @swamp-club-scenarios/audit/report             audit-report
```

All global arguments have defaults. To use other names or rules, set them on
the instance:

| Instance      | Global argument                                                 | Default                                                |
| ------------- | --------------------------------------------------------------- | ------------------------------------------------------ |
| audit-tags    | `requiredTags`                                                  | `["env","owner","cost-center"]`                        |
| audit-tags    | `ec2Behavior`                                                   | `audit-ec2`                                            |
| audit-compare | `ec2Behavior`, `dnsBehavior`                                    | `audit-ec2`, `audit-dns`                               |
| audit-report  | `ec2Behavior`, `dnsBehavior`, `tagsBehavior`, `compareBehavior` | `audit-ec2`, `audit-dns`, `audit-tags`, `audit-compare` |

The workflow also needs the `cost-guard` behavior instance, which is built in
another scenario.

## Running

Mock mode is the default: any value of `SWAMP_MOCK` other than `false` gives
fixture data and makes no network calls.

```bash
swamp workflow run cloud-resource-audit
swamp workflow run cloud-resource-audit --input 'regions:json=["us-east-1"]'
swamp data query 'model("audit-report") && name == "summary"' --select content --single --json
```

Real AWS:

```bash
export AWS_PROFILE=swamp-audit-ro   # after `aws login --profile swamp-admin` (see docs/aws-auth.md)
SWAMP_MOCK=false swamp workflow run cloud-resource-audit
```

Credentials come only from the AWS SDK default provider chain (profile, SSO, or
an instance or assumed role). No behavior accepts access keys as arguments.
Minimum IAM policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["ec2:DescribeInstances", "route53:ListHostedZones", "route53:ListResourceRecordSets"],
    "Resource": "*"
  }]
}
```

To audit only some hosted zones, run the DNS step on its own:
`swamp behavior run audit-dns list --input 'hostedZoneIds:json=["Z123..."]'`.

## Outputs

| Behavior      | Data name    | Main fields                                                                     |
| ------------- | ------------ | ------------------------------------------------------------------------------- |
| audit-ec2     | `instances`  | `instances[] {id, region, state, type, privateIp, publicIp, tags, launchTime}` |
| audit-dns     | `records`    | `zones[]`, `records[] {zoneId, zoneName, privateZone, name, type, ttl, targets[], alias}` |
| audit-tags    | `tagReport`  | `missingTags {instanceId: {missingTags[], severity}}`                           |
| audit-compare | `comparison` | `orphaned[] {resourceId, kind, details}`                                        |
| audit-report  | `summary`    | `totals`, `complianceScore`, `findings[]`, `recommendations[]`, `sourceUsage`   |

Each resource has a `usage` field (`apiCalls` keyed by `service:Operation`, and
`mocked`) for the cost-guard meter. `summary.sourceUsage` adds up the usage of
the whole run.

## Troubleshooting

| Symptom                                                  | Fix                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ec2:DescribeInstances failed in <region>: ... Hint: ...` | Credentials or permissions. Check `AWS_PROFILE`, run `aws login --profile swamp-admin`, check the swamp-audit-ro role policy. |
| `Hosted zone(s) not found in this account: Z...`          | The zone ID is wrong, or the profile points at the wrong account.        |
| `No "instances" data found for behavior "audit-ec2"`      | Run the fetch steps first, or fix `ec2Behavior` / `dnsBehavior`.         |
| `... pagination did not terminate ...`                    | The API returned a repeated page token. Retry, and report it if it persists. |
| Every audit step shows `skipped (guarded)`                | cost-guard returned `block`. Check the cost-guard decision data.         |

Inspect a failed run with
`swamp report get @swamp/workflow-summary --workflow cloud-resource-audit --json`.

## Interpreting findings

- **high, public dangling DNS**: delete or repoint the record now. Someone who
  claims the IP could serve content under your domain.
- **private dangling DNS** (medium): the IP may belong to RDS, an ELB or an ENI
  rather than EC2. Check before deleting.
- **missing tags** (high when all required tags are missing): add them through
  IaC default tags or an AWS Organizations tag policy.
- **instance without DNS** (low): add a record, or remove the public IP if it is
  not needed.
