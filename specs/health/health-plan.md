# Scenario 3: Health Check & Alert Workflow - Implementation Plan

## Executive Summary

This scenario demonstrates Swamp Club's capability to orchestrate distributed health monitoring for a fleet of 50+ services. The workflow performs parallel HTTP, database, and log checks, correlates findings across data sources, and routes alerts intelligently based on severity.

**Key achievement:** Validates that Swamp Club can handle complex multi-stage workflows with real-time correlation and intelligent alert routing at scale.

---

## 1. Architecture Overview

### Workflow Stages
```
┌─────────────────────────────────────────────────────────────┐
│ Health Check & Alert Workflow                               │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  Stage 1: Parallel Checks (run concurrently)               │
│  ├─ check-http     → 50+ HTTP endpoints (timeout: 5s)      │
│  ├─ check-db       → Database connection + replication lag  │
│  └─ check-logs     → Query logs for errors (last 5 min)    │
│                                                              │
│  Stage 2: Aggregation                                       │
│  └─ aggregate-results → Collect all check results          │
│                                                              │
│  Stage 3: Correlation                                       │
│  └─ correlate-findings → Apply decision tree for severity  │
│                                                              │
│  Stage 4: Deduplication                                     │
│  └─ deduplicate-alerts → Suppress duplicate alerts (15m)   │
│                                                              │
│  Stage 5: Routing                                           │
│  ├─ route-to-slack     → For all alerts (MEDIUM+)         │
│  ├─ route-to-pagerduty → For CRITICAL/HIGH only            │
│  └─ route-to-ticket    → For NEW CRITICAL events           │
│                                                              │
└─────────────────────────────────────────────────────────────┘
```

### Execution Model
- **Trigger:** Scheduled every 5 minutes (configurable to on-demand)
- **Parallelism:** All checks run concurrently (Stage 1)
- **Timeout:** Individual checks timeout after 5 seconds
- **Correlation:** Decision tree applied synchronously after Stage 1 completes
- **Deduplication:** 15-minute sliding window per service per check type

---

## 2. Behavior Definitions

### 2.1 Check Behaviors

#### `check-http`
**Purpose:** Verify HTTP endpoint availability and latency.
```
Input:
  - url: string
  - timeout: number (ms, default: 5000)
  - method: "GET" | "HEAD" (default: "GET")
  - expectedStatus: number[] (default: [200, 301, 302])

Output:
  - status: "UP" | "DOWN" | "TIMEOUT"
  - statusCode: number | null
  - latency: number (ms)
  - error: string | null
  - timestamp: ISO 8601

Retry Logic:
  - Automatic retry on TIMEOUT: 2 retries, 1s backoff
  - No retry on DOWN: immediate failure
```

#### `check-db`
**Purpose:** Verify database health, connection, and replication lag.
```
Input:
  - connectionString: string
  - queryTimeout: number (ms, default: 5000)
  - type: "postgres" | "mysql" | "mongodb" (required)

Output:
  - status: "HEALTHY" | "SLOW" | "UNREACHABLE"
  - connectionLatency: number (ms)
  - replicationLag: number (seconds) | null
  - queueSize: number | null
  - error: string | null
  - timestamp: ISO 8601

Health Thresholds:
  - HEALTHY: connection < 100ms, replication lag < 5s
  - SLOW: connection < 500ms OR replication lag < 30s
  - UNREACHABLE: connection fails OR replication lag > 60s
```

#### `check-logs`
**Purpose:** Query logs for error patterns in the last 5 minutes.
```
Input:
  - source: "datadog" | "cloudwatch" | "loki" (required)
  - query: string
  - environment: string
  - serviceNames: string[]
  - lookbackMinutes: number (default: 5)

Output:
  - errorCount: number
  - warningCount: number
  - criticalPatterns: string[] (e.g., "OOMKilled", "timeout")
  - trend: "stable" | "increasing" | "decreasing"
  - sampleLogs: Array<{message: string, severity: string, timestamp: ISO 8601}>
  - error: string | null
  - timestamp: ISO 8601

Error Pattern Detection:
  - CRITICAL: OOMKilled, panic, fatal, disk full, connection refused
  - WARNING: timeout, retry, delayed, degraded
  - INFO: normal operational logs
```

### 2.2 Correlation Behavior

#### `correlate-findings`
**Purpose:** Apply decision tree to map check results to severity levels.
```
Input:
  - httpResults: CheckHttpResult[]
  - dbResults: CheckDbResult[]
  - logResults: CheckLogResult[]
  - config: CorrelationConfig

Output:
  - severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "OK"
  - impactedServices: string[]
  - rootCauseAnalysis: string
  - affectedAreas: string[] (e.g., ["api", "database", "logs"])
  - confidence: number (0-1)
  - timestamp: ISO 8601
  - recommendations: string[]

Decision Logic:
  See Section 3: Correlation Decision Matrix
```

### 2.3 Routing Behaviors

#### `route-to-slack`
```
Input:
  - alert: Alert
  - config: SlackConfig (webhook URL, channel)

Output:
  - sent: boolean
  - messageId: string
  - error: string | null
```

#### `route-to-pagerduty`
```
Input:
  - alert: Alert
  - config: PagerDutyConfig (API key, escalation policy)

Output:
  - sent: boolean
  - incidentId: string
  - error: string | null
```

#### `deduplicate-alerts`
```
Input:
  - alerts: Alert[]
  - deduplicationWindow: number (ms, default: 15 * 60 * 1000)
  - cache: DeduplicationCache

Output:
  - newAlerts: Alert[]
  - suppressedAlerts: string[] (alert IDs)
  - cache: DeduplicationCache (updated)
```

---

## 3. Correlation Decision Matrix

### Decision Tree Logic

```
IF any service has UNREACHABLE database
  AND http endpoint DOWN
  AND error logs contain "connection refused"
  THEN severity = CRITICAL
       rootCause = "Database connectivity issue affecting service availability"
       affectedAreas = ["database", "api"]

ELSE IF multiple services have DOWN http endpoints (>= 30%)
  AND logs show increasing error rate (>= 2x baseline)
  THEN severity = CRITICAL
       rootCause = "Wide-spread service failure"
       affectedAreas = ["api", "logs"]

ELSE IF any service has SLOW database (replication lag > 30s)
  AND http latency > 2000ms
  AND error logs mention "timeout"
  THEN severity = HIGH
       rootCause = "Database performance degradation"
       affectedAreas = ["database", "api"]

ELSE IF any service has DOWN http endpoint
  AND logs show normal error rate
  THEN severity = MEDIUM
       rootCause = "Service temporarily unavailable"
       affectedAreas = ["api"]

ELSE IF any service has SLOW http response (1000-2000ms)
  THEN severity = MEDIUM
       rootCause = "Elevated latency detected"
       affectedAreas = ["api"]

ELSE IF database replication lag > 10s
  THEN severity = LOW
       rootCause = "Minor database sync delay"
       affectedAreas = ["database"]

ELSE IF any warning-level logs (non-critical patterns)
  THEN severity = LOW
       rootCause = "Minor operational warnings"
       affectedAreas = ["logs"]

ELSE
  severity = OK
  rootCause = "All systems healthy"
  affectedAreas = []
```

### Severity Thresholds

| Severity | Condition | Action | Escalation |
|----------|-----------|--------|-----------|
| **CRITICAL** | Multiple failures or complete outage | PagerDuty + Slack + Ticket | Immediate |
| **HIGH** | Significant degradation (>50% services affected or >30s lag) | PagerDuty + Slack | 5 min if persists |
| **MEDIUM** | Single service DOWN or 20-50% affected | Slack only | None |
| **LOW** | Elevated latency or minor warnings | Slack (verbose mode only) | None |
| **OK** | All checks pass | No alert | N/A |

### Confidence Score Calculation

```
confidence = (number_of_confirming_sources / total_sources) * weight_adjustment

Where:
- total_sources = 3 (HTTP, DB, Logs)
- weight_adjustment = 1.0 by default
- If two independent sources confirm (e.g., HTTP DOWN + Logs show errors): confidence += 0.3
- If all three sources agree: confidence = 1.0
```

---

## 4. Alert Management

### 4.1 Deduplication Strategy

**Window:** 15 minutes per service per check type

```
Example:
- 10:00 AM - Alert: service-api HTTP DOWN (created)
- 10:05 AM - Check runs again: service-api HTTP still DOWN (suppressed, same window)
- 10:15 AM - Check runs again: service-api HTTP still DOWN (new alert, window expired)
- 10:16 AM - Alert: service-db replication lag (created, different check type)
```

**Cache Structure:**
```json
{
  "service-api:http": {
    "alertId": "alert-12345",
    "firstSeen": "2026-12-19T10:00:00Z",
    "lastSeen": "2026-12-19T10:10:00Z",
    "count": 3,
    "expiresAt": "2026-12-19T10:15:00Z"
  }
}
```

### 4.2 Notification Rules

#### Slack
- **Target:** #infrastructure channel
- **Frequency:** All new alerts (not suppressed)
- **Format:** Rich blocks with service name, severity, details, and runbook link
- **Threading:** Group related alerts for same service in thread

#### PagerDuty
- **Trigger Conditions:**
  - Severity >= HIGH
  - Only for NEW alerts (not recurring)
- **Escalation Policy:** Default escalation (5 min to level 2, 15 min to level 3)
- **Deduplication Key:** `{serviceId}:{checkType}:{severity}`

#### Ticketing System
- **Trigger Conditions:**
  - Severity == CRITICAL AND new
  - OR Severity == HIGH AND persisting > 10 min
- **Assignment:** Route to on-call team
- **Priority Mapping:**
  - CRITICAL → P1 (urgent)
  - HIGH → P2 (high)
  - MEDIUM → P3 (normal)

### 4.3 False Positive Reduction

1. **Multi-source confirmation:** Require 2+ sources agreeing before HIGH+ severity
2. **Grace period:** Initial 1-minute delay for transient failures (HTTP checks with 2 retries)
3. **Trend analysis:** Distinguish spikes from sustained issues
4. **Baseline comparison:** Flag elevated (but not critical) metrics only on 2x+ increase
5. **Known maintenance:** Suppress alerts for services in maintenance window

---

## 5. Log Source Strategy (MVP: Datadog)

### 5.1 Selected Log Source: Datadog

**Rationale:**
- Industry standard for SaaS monitoring
- Rich query API
- Native support for error pattern detection
- Easiest to mock for POC

**MVP Scope:**
- Query `service:` and `env:` tags
- Search for error patterns: `status:error OR level:critical OR error_type:*`
- Aggregate logs by service over 5-minute window
- Extract sample logs for context

**Future Support (documented, not implemented):**
- CloudWatch: AWS-native, good for Lambda/EC2 heavy stacks
- Loki: Self-hosted, cost-effective for large volumes
- Splunk: Enterprise search capability

### 5.2 Query Templates

```
# Error count in last 5 minutes
service:$SERVICE_NAME env:production status:error
  | stats count as error_count

# Critical patterns
service:$SERVICE_NAME env:production 
  (error_type:(OOMKilled OR panic OR fatal) OR message:(*disk\ full* OR *connection\ refused*))
  | stats count as critical_count

# Error rate trend
service:$SERVICE_NAME env:production status:error
  | stats count as error_count by @timestamp
  | timeseries avg(error_count)
```

### 5.3 Configuration

```yaml
logSource:
  type: datadog
  apiKey: ${DATADOG_API_KEY}
  appKey: ${DATADOG_APP_KEY}
  site: us
  defaultQueries:
    - name: errors
      pattern: "status:error"
    - name: criticalPatterns
      pattern: "(error_type:(OOMKilled OR panic OR fatal) OR message:(*disk\ full* OR *connection\ refused*))"
    - name: timeouts
      pattern: "(error_type:timeout OR message:*timeout*)"
```

---

## 6. Operational Considerations

### 6.1 Scheduling

**MVP: Every 5 Minutes**

```
Cron expression: */5 * * * *

Rationale:
- 5 min balance: quick detection vs. API rate limit
- 50 services * 3 checks = 150 operations per run
- At 5 min intervals: 30 runs/hour = 4,500 operations/hour
- Datadog free tier: 10K events/hour (OK)
- PagerDuty free tier: unlimited API calls (OK)
```

**Alternative (documented):**
- **On-demand:** Triggered via webhook or manual request
- **Event-driven:** React to service deployments or metric spikes
- **Adaptive:** Increase frequency if HIGH+ severity detected

### 6.2 Cost Analysis

**Assumptions:**
- 50 services monitored
- 3 checks per service (HTTP, DB, Logs)
- 5-minute interval
- Cloud hosting (AWS Lambda + RDS)

| Component | Calls/Hour | Cost/Month | Notes |
|-----------|-----------|-----------|-------|
| HTTP checks | 600 | $0.00 | No cost (open ports) |
| Database checks | 600 | ~$2.00 | RDS connection cost negligible |
| Log queries (Datadog) | 600 | $5-10 | Depends on ingestion rate |
| Slack API | 60-120 | $0.00 | Free tier adequate |
| PagerDuty incidents | ~20 | $3-5 | Free tier adequate |
| **Total** | | **~$10-20/month** | Very cost-effective |

**Comparison to SaaS Monitoring:**
- Datadog: $15-20/host/month × 50 = $750-1000/month
- New Relic: Similar cost
- **Swamp Club approach:** 2-3% of SaaS cost

### 6.3 Performance Characteristics

**Latency Targets:**
- Stage 1 (Parallel checks): 5-7s (HTTP timeout is 5s)
- Stage 2 (Aggregation): <100ms
- Stage 3 (Correlation): <50ms
- Stage 4 (Deduplication): <100ms
- Stage 5 (Routing): <500ms per channel
- **Total end-to-end:** <10 seconds

**Throughput:**
- 50 services × 3 checks = 150 operations per run
- 1 run every 5 minutes = 30 runs/hour = 4,500 operations/hour
- Peak: ~1.25 operations/second (easily handled)

---

## 7. Extensibility & Future Enhancements

### 7.1 Add New Check Types
1. Define new behavior in `health-behaviors.yaml`
2. Implement handler in TypeScript
3. Update correlation matrix
4. Test with existing workflow

### 7.2 Support Additional Log Sources
1. Create abstraction layer: `ILogSource`
2. Implement Datadog, CloudWatch, Loki adapters
3. Query templates per source
4. Normalize output format

### 7.3 Machine Learning Integration
- Anomaly detection for baselines
- Predictive alerting (flag before failure)
- Auto-tuning of thresholds

### 7.4 Multi-Region Support
- Replicate workflow across regions
- Correlate regional findings
- Global dashboard view

---

## 8. Handoff Package Contents

| File | Purpose |
|------|---------|
| `health-plan.md` | This document |
| `health-behaviors.yaml` | Behavior definitions (executable) |
| `health-workflow.yaml` | Workflow orchestration |
| `health-poc.ts` | Reference implementation (TypeScript) |
| `health-schemas.json` | TypeScript interfaces as JSON Schema |
| `health-correlation-matrix.json` | Decision tree (machine-readable) |
| `health-config-example.yaml` | Configuration template |
| `health-test-cases.json` | Edge case scenarios for testing |

---

## 9. Decision Points for Review

### High Priority
1. ✅ **Log Source:** Datadog (MVP)
2. ✅ **Correlation:** Static decision tree (maintainable, deterministic)
3. ✅ **Deduplication:** 15-minute sliding window
4. ✅ **Escalation:** 5-10 min delay for HIGH → PagerDuty

### Medium Priority
5. **Dashboard:** Integrate with Grafana or native Swamp Club UI?
6. **Approval Workflow:** Require approval before PagerDuty incident?
7. **Maintenance Mode:** Automatically suppress alerts during maintenance?
8. **Custom Thresholds:** Per-service or per-environment customization?

### Low Priority (Phase 2)
9. **ML-based Anomaly:** Auto-learn baselines and detect deviations?
10. **Multi-region:** Federated health checks across data centers?
11. **Webhook Support:** Send raw results to custom endpoints?

---

## 10. Success Criteria

### MVP (This Implementation)
- [ ] Workflow orchestrates 50 services in parallel
- [ ] All check types (HTTP, DB, Logs) execute and report results
- [ ] Correlation engine applies decision tree correctly
- [ ] Deduplication suppresses repeated alerts
- [ ] Alerts route to Slack and PagerDuty
- [ ] End-to-end latency < 10 seconds
- [ ] No false positives on healthy systems

### POC (This Sprint)
- [ ] All above ✅
- [ ] Edge cases tested (all down, partial failure, flaky)
- [ ] Configuration templates provided
- [ ] Decision matrix validated with 10+ scenarios
- [ ] Handoff package complete and documented

### Production (Next Phase)
- [ ] Multi-region support
- [ ] Custom threshold configuration
- [ ] Dashboard integration
- [ ] Runbook automation triggers
- [ ] Approval workflows for high-risk actions

---

## Appendix: Glossary

- **Check:** A single health probe (HTTP, DB, or Log query)
- **Result:** Output from a check
- **Finding:** Correlated interpretation of results
- **Alert:** Actionable notification sent to operator
- **Incident:** PagerDuty incident created for CRITICAL/HIGH
- **Ticket:** Support ticket in ticketing system
- **Correlation:** Process of connecting multiple signals to determine overall health
- **Severity:** Level of urgency (CRITICAL, HIGH, MEDIUM, LOW, OK)
- **Deduplication:** Suppression of duplicate alerts within time window

---

**Document Version:** 1.0  
**Status:** Ready for Review  
**Last Updated:** 2026-12-19
