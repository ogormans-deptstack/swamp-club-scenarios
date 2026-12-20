# Cloud Resource Audit Scenario - Implementation Plan
**Swamp Club Demo - Scenario 1**

## Executive Summary

This document defines the end-to-end architecture, behaviors, and workflow for a **Cloud Resource Audit** scenario. The scenario demonstrates Swamp's capability to:
- Orchestrate parallel data collection from multiple cloud services (EC2, Route53)
- Correlate heterogeneous data sources
- Apply domain logic (audit rules, compliance checks)
- Generate actionable reports with error handling and logging

**Timeline:** 1-2 days for POC → review-ready handoff  
**Integration Strategy:** Mock AWS APIs (no credentials needed; easily swappable with real SDK)

---

## 1. Scenario Overview

### 1.1 Business Context
Swamp Club (fictional infrastructure platform) operators need to audit cloud resources across multiple dimensions:
- **Inventory Accuracy:** Do all running EC2 instances have matching DNS records?
- **Resource Orphans:** Are there unmanaged resources or dangling entries?
- **Compliance:** Do resources meet naming conventions, tagging policies?
- **Cost Tracking:** Are resources properly categorized for billing?

### 1.2 High-Level Flow
```
┌────────────────────────────────────────────────────────────────┐
│                      Audit Workflow                            │
├────────────────────────────────────────────────────────────────┤
│                                                                │
│  [Trigger: On-demand or scheduled]                           │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 1. FETCH EC2 INSTANCES (parallel, region-aware)        │ │
│  │    - Query: running instances only                      │ │
│  │    - Output: instance IDs, IPs, tags, state             │ │
│  │    - Error handling: timeout, permission denied         │ │
│  └─────────────────────────────────────────────────────────┘ │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 2. FETCH DNS RECORDS (parallel, Zone-aware)            │ │
│  │    - Query: A/AAAA records for target domain            │ │
│  │    - Output: hostname, resolved IPs, TTL, record type   │ │
│  │    - Error handling: zone not found, API throttle       │ │
│  └─────────────────────────────────────────────────────────┘ │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 3. VALIDATE & CORRELATE                                 │ │
│  │    - Cross-reference EC2 IPs with DNS IPs              │ │
│  │    - Identify: orphaned instances, missing DNS, etc.    │ │
│  │    - Output: correlation matrix, discrepancies          │ │
│  └─────────────────────────────────────────────────────────┘ │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 4. APPLY AUDIT RULES                                    │ │
│  │    - Naming convention checks                           │ │
│  │    - Tag validation (env, owner, cost-center)          │ │
│  │    - Security group compliance                          │ │
│  │    - Output: pass/fail per resource + severity          │ │
│  └─────────────────────────────────────────────────────────┘ │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 5. GENERATE AUDIT REPORT                                │ │
│  │    - Summary: total resources, issues found            │ │
│  │    - Detailed: per-resource findings                    │ │
│  │    - Export: JSON, CSV (extensible)                     │ │
│  │    - Output: report artifact, metadata                  │ │
│  └─────────────────────────────────────────────────────────┘ │
│           ↓                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 6. AUDIT LOG & OPTIONAL REMEDIATION                     │ │
│  │    - Log: execution trace, timing, errors               │ │
│  │    - Decision: auto-remediate or escalate               │ │
│  └─────────────────────────────────────────────────────────┘ │
│                                                                │
└────────────────────────────────────────────────────────────────┘
```

---

## 2. Behavior Definitions

Each **Behavior** is a reusable, composable unit with clear inputs, outputs, and error handling.

### 2.1 Behavior: `fetch-ec2-instances`
**Purpose:** Query AWS EC2 to list running instances.

| Aspect | Details |
|--------|---------|
| **Inputs** | `awsRegions: string[]` (default: `["us-east-1"]`), `filters?: {tag?: object}` |
| **Outputs** | `instances: EC2Instance[]` where each has `{instanceId, publicIp, privateIp, state, tags, launchTime}` |
| **Errors** | `RegionAccessDenied`, `ThrottleLimit`, `Timeout` |
| **Retry Logic** | Exponential backoff (2s, 4s, 8s max 3 times); skip on permanent deny |
| **Logging** | Instance count per region, latency per call |
| **Integration** | AWS SDK (or mock client for POC) |

**Example Output:**
```json
{
  "instances": [
    {
      "instanceId": "i-0123456789abcdef0",
      "publicIp": "54.89.123.45",
      "privateIp": "10.0.1.50",
      "state": "running",
      "tags": {"Name": "web-prod-01", "env": "production", "owner": "platform-team"},
      "launchTime": "2024-01-15T08:30:00Z"
    }
  ],
  "metadata": {
    "regionsQueried": ["us-east-1"],
    "totalCount": 1,
    "timestamp": "2024-01-20T10:00:00Z"
  }
}
```

---

### 2.2 Behavior: `fetch-dns-records`
**Purpose:** Query Route53 (or other DNS provider) for A/AAAA records.

| Aspect | Details |
|--------|---------|
| **Inputs** | `hostedZoneIds: string[]`, `recordType?: "A" \| "AAAA"` (default: `"A"`) |
| **Outputs** | `records: DNSRecord[]` where each has `{name, ipAddress, ttl, type, managedBy}` |
| **Errors** | `ZoneNotFound`, `AccessDenied`, `Throttle` |
| **Retry Logic** | Same as EC2 (backoff + skip on deny) |
| **Logging** | Record count per zone, DNS query latency |
| **Integration** | AWS Route53 API (or mock) |

**Example Output:**
```json
{
  "records": [
    {
      "name": "web-prod-01.swampclub.internal",
      "ipAddress": "54.89.123.45",
      "ttl": 300,
      "type": "A",
      "managedBy": "terraform"
    }
  ],
  "metadata": {
    "zonesQueried": ["Z12345ABCDEF"],
    "totalRecords": 1,
    "timestamp": "2024-01-20T10:00:05Z"
  }
}
```

---

### 2.3 Behavior: `correlate-resources`
**Purpose:** Cross-reference EC2 and DNS data; identify mismatches.

| Aspect | Details |
|--------|---------|
| **Inputs** | `instances: EC2Instance[]`, `dnsRecords: DNSRecord[]`, `matchStrategy: "hostname" \| "ip"` |
| **Outputs** | `correlationMatrix: {matched, orphaned, dangling, unmatched}`, `issues: Issue[]` |
| **Errors** | `NoDataProvided`, `CorrelationFailed` |
| **Logging** | Matching success rate, unresolved count |

**Match Logic:**
- **By IP:** Resolve instance IP against DNS IP
- **By Hostname:** Match instance Name tag against DNS name prefix

**Example Output:**
```json
{
  "correlationMatrix": {
    "matched": [
      {
        "instanceId": "i-0123456789abcdef0",
        "dnsName": "web-prod-01.swampclub.internal",
        "ipMatch": true,
        "hostnameMatch": true
      }
    ],
    "orphaned": [
      {
        "instanceId": "i-old-instance",
        "reason": "No matching DNS record found"
      }
    ],
    "dangling": [
      {
        "dnsName": "old-service.swampclub.internal",
        "reason": "No matching EC2 instance found"
      }
    ]
  },
  "issues": [
    {
      "type": "ORPHANED_INSTANCE",
      "severity": "HIGH",
      "resourceId": "i-old-instance",
      "recommendation": "Terminate or document the orphaned instance"
    }
  ]
}
```

---

### 2.4 Behavior: `apply-audit-rules`
**Purpose:** Validate resources against compliance/governance rules.

| Aspect | Details |
|--------|---------|
| **Inputs** | `instances: EC2Instance[]`, `rules: AuditRule[]` |
| **Outputs** | `findings: Finding[]`, `summary: {pass, fail, warning}` |
| **Errors** | `InvalidRuleSet`, `RuleExecutionFailed` |

**Built-in Rules:**
1. **Naming Convention:** Instance name matches `^[a-z]+-[a-z]+-\d{2}$` (e.g., `web-prod-01`)
2. **Required Tags:** `{env, owner, cost-center}` must exist
3. **Tag Values:** `env` must be one of `{dev, staging, production}`
4. **Security Group:** At least one security group attached
5. **EBS Encryption:** Root volume must be encrypted

**Example Output:**
```json
{
  "findings": [
    {
      "resourceId": "i-0123456789abcdef0",
      "rule": "naming_convention",
      "status": "PASS",
      "details": "Name 'web-prod-01' matches expected pattern"
    },
    {
      "resourceId": "i-0123456789abcdef0",
      "rule": "required_tags",
      "status": "PASS",
      "details": "All required tags present: env, owner, cost-center"
    },
    {
      "resourceId": "i-untagged-instance",
      "rule": "required_tags",
      "status": "FAIL",
      "details": "Missing tag: cost-center",
      "severity": "HIGH"
    }
  ],
  "summary": {
    "total": 2,
    "pass": 3,
    "fail": 1,
    "warning": 0,
    "complianceScore": 75.0
  }
}
```

---

### 2.5 Behavior: `generate-audit-report`
**Purpose:** Synthesize all audit data into a comprehensive report.

| Aspect | Details |
|--------|---------|
| **Inputs** | `instances: EC2Instance[]`, `correlations: CorrelationMatrix`, `auditFindings: Finding[]`, `format: "json" \| "csv" \| "html"` |
| **Outputs** | `report: AuditReport` with metadata, summary, details, artifacts |
| **Errors** | `NoDataAvailable` |

**Report Sections:**
- **Executive Summary:** High-level metrics, compliance score
- **Inventory:** Resource counts, geographic distribution
- **Issues:** Detailed findings grouped by severity
- **Orphans & Danglers:** Resources without counterparts
- **Recommendations:** Actionable next steps
- **Audit Trail:** Timestamp, operator, execution environment

**Example Output (partial JSON):**
```json
{
  "auditId": "audit-20240120-100000",
  "timestamp": "2024-01-20T10:00:30Z",
  "executedBy": "swamp-audit-agent",
  "status": "COMPLETE",
  "summary": {
    "resourcesAudited": 42,
    "resourcesPassed": 38,
    "resourcesFailed": 4,
    "complianceScore": 90.5,
    "criticalIssues": 0,
    "highSeverityIssues": 2
  },
  "inventorySummary": {
    "ec2Instances": 42,
    "dnsRecords": 40,
    "orphanedInstances": 2,
    "danglingDns": 1
  },
  "detailedFindings": [ /* ... */ ],
  "recommendations": [
    "Terminate orphaned instances: i-old-1, i-old-2",
    "Create DNS record for unregistered instance: web-new-01",
    "Reapply tags to 3 instances missing cost-center"
  ]
}
```

---

### 2.6 Behavior: `audit-log-and-persist`
**Purpose:** Log the entire audit execution and optionally persist to a data store.

| Aspect | Details |
|--------|---------|
| **Inputs** | `auditReport: AuditReport`, `executionTrace: ExecutionTrace`, `destination: "log" \| "s3" \| "cmdb"` |
| **Outputs** | `logEntry: AuditLogEntry`, `persistenceResult: {success, location}` |
| **Errors** | `StorageUnavailable`, `PermissionDenied` |

---

## 3. Workflow Definition

### 3.1 Orchestration Flow
The workflow composes the above behaviors in a DAG (Directed Acyclic Graph):

```
┌─────────────────────────────────────────┐
│ INPUT: Audit Configuration              │
│ - regions: ["us-east-1", "us-west-2"]   │
│ - hostedZones: ["Z12345ABCDEF"]         │
│ - rules: "default-compliance"           │
│ - outputFormat: "json"                  │
└─────────────────────────────────────────┘
         │
    ┌────┴────┐
    │          │
    ▼          ▼
┌────────────────────┐  ┌──────────────────────┐
│ fetch-ec2-instances│  │ fetch-dns-records    │
│ (Parallel by region)│  │ (Parallel by zone)   │
└────────────────────┘  └──────────────────────┘
    │                       │
    └───────────┬───────────┘
                ▼
         ┌────────────────────┐
         │ correlate-resources│
         └────────────────────┘
                │
                ▼
         ┌────────────────────┐
         │ apply-audit-rules  │
         └────────────────────┘
                │
                ▼
         ┌────────────────────┐
         │generate-audit-report
         └────────────────────┘
                │
                ▼
         ┌────────────────────┐
         │audit-log-and-persist
         └────────────────────┘
                │
                ▼
         ┌────────────────────┐
         │ OUTPUT: AuditReport│
         └────────────────────┘
```

### 3.2 Parallelism & Fault Tolerance

| Step | Parallelism | Timeout | On Failure |
|------|-------------|---------|-----------|
| fetch-ec2-instances | Per region (up to 3 concurrent) | 30s per region | Log error, skip region, continue |
| fetch-dns-records | Per zone (up to 2 concurrent) | 15s per zone | Log error, skip zone, continue |
| correlate-resources | Sequential | 10s | Fail fast (insufficient data) |
| apply-audit-rules | Per instance (up to 10 concurrent) | 5s per instance | Log error, mark as "UNEVALUATED" |
| generate-audit-report | Sequential | 20s | Fail (should not happen) |
| audit-log-and-persist | Sequential | 10s | Log to stderr if destination unavailable |

---

## 4. API Schemas

See `audit-schemas.json` for detailed input/output contracts for each behavior.

Key principles:
- **Nullable fields:** Optional data marked as `"nullable": true`
- **Error responses:** All behaviors return `{ success: boolean, error?: { code, message } }`
- **Timestamps:** ISO 8601 format throughout
- **IDs:** Unique per audit run; audit ID is `audit-YYYYMMDDhhmmss-RANDOM`

---

## 5. Integration Points

### 5.1 AWS SDK Integration
**Current Plan:** Use mock client for POC.

**Future:** Swap mock with real AWS SDK:
```typescript
import AWS from 'aws-sdk'; // or @aws-sdk/client-ec2 in v3

const ec2 = new AWS.EC2({ region: 'us-east-1' });
const instances = await ec2.describeInstances().promise();
```

**Benefits:** Real-time audit, production-grade error handling.  
**Requirements:** AWS credentials (IAM role with EC2:Read and Route53:Read permissions).

### 5.2 Data Store Integration
**Current Plan:** Log to stdout + JSON file.

**Future Destinations:**
- **S3:** Store reports in `s3://swamp-audits/YYYY/MM/DD/audit-{id}.json`
- **DynamoDB:** Index by auditId + timestamp for quick lookups
- **CMDB:** POST findings to internal asset management system
- **Ticketing:** Auto-create Jira/ServiceNow tickets for critical issues

### 5.3 Approval & Remediation Gates
**Current Plan:** Audit-only (no remediation).

**Future Options:**
1. **Auto-remediate:** E.g., tag missing resources, terminate orphans (requires explicit approval)
2. **Approval Gate:** Escalate to human operator before remediation
3. **Scheduled:** Run audit daily at 2 AM, auto-remediate non-critical issues

---

## 6. Error Scenarios Handled

### 6.1 EC2 Fetch Failures
- **Timeout:** Retry with backoff; log region as partially unavailable
- **AccessDenied:** Log once; skip region; don't retry
- **Throttle:** Backoff + jitter; eventually skip if limit persists
- **Empty Response:** Valid (no instances); log as 0 count

### 6.2 DNS Fetch Failures
- **ZoneNotFound:** Log; skip zone; continue
- **API Throttle:** Backoff; retry up to 3 times
- **Network Timeout:** Retry; eventually fail and mark zone unavailable

### 6.3 Correlation Failures
- **Empty EC2 list:** Valid (no instances to correlate)
- **Empty DNS list:** Valid (no DNS records to correlate)
- **Both empty:** Audit completes with status "NO_DATA"; issue warning

### 6.4 Audit Rule Failures
- **Bad rule definition:** Log and skip; mark resource as "UNEVALUATED"
- **Rule execution timeout:** Log; mark as "UNEVALUATED"
- **Missing dependency:** E.g., rule requires security group details but EC2 fetch failed; mark as "UNEVALUATED"

### 6.5 Report Generation Failures
- **Insufficient data:** Log and fail (this should not happen if above steps completed)
- **Template rendering error:** Fallback to JSON format; log error

---

## 7. Success Criteria

### 7.1 Functional
- ✅ Fetch EC2 instances from multiple regions in parallel
- ✅ Fetch DNS records from multiple zones in parallel
- ✅ Correlate data: identify matched, orphaned, dangling resources
- ✅ Apply audit rules: naming, tagging, compliance checks
- ✅ Generate report in JSON format (CSV/HTML as future extensions)
- ✅ Log execution trace with timestamps and latencies
- ✅ Handle errors gracefully (don't cascade; log and continue)

### 7.2 Non-Functional
- ✅ Total audit time: < 2 minutes for 100 resources
- ✅ Parallel execution: regions/zones completed concurrently
- ✅ Report clarity: summary, details, recommendations all present
- ✅ Error logging: all failures captured with context
- ✅ Extensibility: easy to add new behaviors or audit rules

---

## 8. Out of Scope (Phase 1)

- ❌ **Real AWS Credentials:** POC uses mock client; real integration requires IAM setup
- ❌ **Multi-cloud:** AWS-only for Scenario 1; GCP/Azure in future scenarios
- ❌ **Cost Analysis:** No cost correlation; just resource inventory and compliance
- ❌ **Remediation:** Audit-only; remediation to follow in Phase 2
- ❌ **UI Dashboard:** Reports are JSON/CLI output; visualization in Phase 2
- ❌ **Alerting:** No real-time alerts; scheduled audits with static reports in Phase 1

---

## 9. Decision Points for Reviewer

### 9.1 Execution Trigger
**Question:** Should audits run on-demand, scheduled, or both?

**Options:**
- **A) On-demand only:** Triggered by user action or API call
- **B) Scheduled only:** Cron job (e.g., daily at 2 AM UTC)
- **C) Both:** Default to daily schedule; allow manual override

**Recommendation:** **(C) Both** — Operational flexibility; scheduled baseline audit + on-demand for ad hoc checks.

---

### 9.2 Concurrency Limits
**Question:** How aggressive should parallelism be?

**Options:**
- **A) Conservative:** 1 region, 1 zone at a time (slow but safe)
- **B) Moderate:** 3 regions, 2 zones concurrently (current plan)
- **C) Aggressive:** 10 regions, 5 zones concurrently (high throughput, risk of throttles)

**Recommendation:** **(B) Moderate** — Balances speed and AWS API rate limits; aligns with typical multi-region deployments.

---

### 9.3 Data Persistence
**Question:** Where should audit reports be stored?

**Options:**
- **A) Local only:** JSON files in `/var/log/swamp-audits/`
- **B) Cloud:** S3 (durable, searchable)
- **C) Database:** DynamoDB or PostgreSQL (queryable, long-term retention)
- **D) CMDB:** Push findings to asset management system (integration point)

**Recommendation:** **(B) Cloud (S3)** — Good balance of durability, cost, and ease of integration; CMDB push as future enhancement.

---

### 9.4 Approval Gates
**Question:** Should remediation require approval?

**Options:**
- **A) Auto-remediate:** Trust the audit rules; apply fixes immediately
- **B) Approval gate:** Require human review before remediation
- **C) No remediation:** Phase 1 audit-only; remediation in Phase 2

**Recommendation:** **(C) No remediation (Phase 1)** — Establishes trust in audit accuracy; remediation requires separate governance review.

---

### 9.5 Cost Estimation
**Question:** How often should this run? What's the operational cost?

**Assumptions (AWS API calls):**
- EC2 DescribeInstances: 1 call per region = ~$0.0001 per call (or included in free tier)
- Route53 ListResourceRecordSets: 1 call per zone = ~$0.004 per 1M queries
- Rough estimate for daily audit across 3 regions + 5 zones: **$0.02–$0.05/day**

**Recommendation:** Daily audits are cost-effective; scale up to multiple runs per day without concern.

---

## 10. Implementation Roadmap

### Phase 1 (This Scenario) — POC
- ✅ Mock AWS API client
- ✅ Behavior definitions + workflow YAML
- ✅ Working TypeScript implementation
- ✅ Sample report generation
- ✅ Error scenarios + logging

### Phase 2 — Production Ready
- Real AWS SDK integration
- DynamoDB + S3 storage
- API endpoint (HTTP trigger)
- Scheduled execution (Lambda + EventBridge)
- Dashboard + alerts

### Phase 3 — Advanced Features
- Multi-cloud support (GCP, Azure)
- Cost correlation and optimization
- Automated remediation with approval workflows
- Integration with ticketing systems
- Real-time streaming audit (continuous compliance)

---

## 11. References & Assumptions

### 11.1 Swamp Framework Assumptions
- Behaviors are defined in YAML with inputs, outputs, error types
- Workflows compose behaviors as a DAG with parallelism directives
- Swamp handles retry logic, timeouts, and error propagation
- Logging is built-in (structured logs with context)

### 11.2 AWS Service Assumptions
- EC2 DescribeInstances returns up to 1000 instances per call; pagination handled transparently
- Route53 ListResourceRecordSets returns all records for a zone in one call
- IAM permissions: EC2:DescribeInstances, Route53:ListResourceRecordSets

### 11.3 Data Model Assumptions
- Resources have unique IDs (instance ID, DNS name)
- Correlation is primarily IP-based with fallback to hostname matching
- No circular references or unexpected data shapes

---

## 12. Handoff Checklist

- [ ] `audit-plan.md` — This document (reviewed and approved)
- [ ] `audit-behaviors.yaml` — YAML definitions for all 6 behaviors
- [ ] `audit-workflow.yaml` — DAG workflow orchestration
- [ ] `audit-poc.ts` — Working TypeScript implementation
- [ ] `audit-schemas.json` — JSON Schema for inputs/outputs
- [ ] `audit-poc-tests.ts` — Test scenarios including error cases
- [ ] `/examples/sample-audit-report.json` — Example output
- [ ] `/examples/sample-error-log.txt` — Example error handling

---

## 13. Next Steps for Reviewer

1. **Review this plan** — Do the behaviors and workflow align with Swamp architecture?
2. **Validate POC code** — Does the TypeScript implementation demonstrate the behaviors correctly?
3. **Test error scenarios** — Run audit with mock failures (timeout, missing data, etc.)
4. **Approve decision points** — Confirm execution trigger, concurrency limits, data persistence
5. **Hand off to builders** — Provide YAML + code to infrastructure team for real AWS integration

---

**Document Version:** 1.0  
**Last Updated:** 2024-01-20  
**Status:** Ready for Review
