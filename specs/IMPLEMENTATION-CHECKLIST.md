# Swamp Club Scenarios — Implementation Checklist for Claude

**Use this checklist to track your progress on each scenario.**

---

## 📋 SCENARIO 1: Cloud Resource Audit (Week 1)

### Behavior Implementations

- [ ] **1. list-ec2-instances**
  - [ ] Read spec from: `swamp-audit/behaviors.yaml`
  - [ ] Read input/output from: `swamp-audit/schemas.json`
  - [ ] Start with: Mock data (hardcoded instances)
  - [ ] Swap to: AWS SDK boto3 `describe_instances()`
  - [ ] Test: Unit test with mock + integration with workflow
  - [ ] Expected output: `instances: [{ id, region, state, tags }, ...]`

- [ ] **2. list-dns-records**
  - [ ] Read spec from: `swamp-audit/behaviors.yaml`
  - [ ] Read input/output from: `swamp-audit/schemas.json`
  - [ ] Start with: Mock data (hardcoded DNS records)
  - [ ] Swap to: AWS SDK boto3 `list_resource_record_sets()`
  - [ ] Test: Unit test with mock + integration with workflow
  - [ ] Expected output: `records: [{ name, type, target }, ...]`

- [ ] **3. validate-tags**
  - [ ] Read spec from: `swamp-audit/behaviors.yaml`
  - [ ] Read input/output from: `swamp-audit/schemas.json`
  - [ ] Logic: Check each instance has required tags (from config)
  - [ ] Required tags: ["cost-center", "owner"] (define in config)
  - [ ] Test: Unit test with various instances (some missing tags, some complete)
  - [ ] Expected output: `missingTags: { "i-002": ["cost-center"], "i-004": ["cost-center", "owner"] }`

- [ ] **4. compare-dns**
  - [ ] Read spec from: `swamp-audit/behaviors.yaml`
  - [ ] Read input/output from: `swamp-audit/schemas.json`
  - [ ] Logic: Match DNS targets to EC2 instance IPs
  - [ ] Flag: DNS records pointing to non-existent IPs as "orphaned"
  - [ ] Test: Unit test with mixed valid + orphaned DNS records
  - [ ] Expected output: `orphaned: ["web.example.com -> 10.0.0.254 (no instance)"]`

- [ ] **5. report**
  - [ ] Read spec from: `swamp-audit/behaviors.yaml`
  - [ ] Read input/output from: `swamp-audit/schemas.json`
  - [ ] Input: instances, records, missingTags, orphaned (all from previous steps)
  - [ ] Output: summary with counts + details
  - [ ] Format: Human-readable JSON for dashboard/email
  - [ ] Test: Unit test with various findings

### Workflow

- [ ] Read: `swamp-audit/workflow.yaml`
- [ ] Implement: Swamp workflow that orchestrates 5 behaviors
  - [ ] Steps 1-2 run in parallel (fetch EC2 + DNS)
  - [ ] Steps 3-4 depend on steps 1-2
  - [ ] Step 5 depends on steps 3-4
  - [ ] Timeouts: 30s per fetch, 20s per validation, 15s per report
- [ ] Test: End-to-end workflow with mocks
- [ ] Demo: Run against real AWS (read-only)

### Testing

- [ ] Unit tests for each behavior
- [ ] Integration test for full workflow
- [ ] Error cases: timeout, permission denied, no instances, orphaned DNS
- [ ] Mock data covers: instances in multiple regions, missing tags, orphaned DNS

### Success Criteria for Week 1

- [ ] All 5 behaviors implemented and unit-tested
- [ ] Workflow runs end-to-end with mocks
- [ ] Workflow runs against real AWS (read-only)
- [ ] Audit report shows instances, DNS, missing tags, orphaned records
- [ ] Demo video recorded showing audit in action

---

## 📋 SCENARIO 2: Credential Rotation (Week 2)

### Behavior Implementations

- [ ] **1. generate-secret**
  - [ ] Read spec from: `swamp-rotation/behaviors.yaml`
  - [ ] Read input/output from: `swamp-rotation/schemas.json`
  - [ ] Logic: Generate random secret, compute SHA-256 hash
  - [ ] Important: Never return actual secret (only hash)
  - [ ] Store: In Vault (HashiCorp Vault or K8s secrets)
  - [ ] Expected output: `{ secretId: "secret_...", hash: "a1b2c3..." }`
  - [ ] Test: Verify secret is stored in Vault, only hash returned

- [ ] **2. rotate-db-password**
  - [ ] Read spec from: `swamp-rotation/behaviors.yaml`
  - [ ] Read input/output from: `swamp-rotation/schemas.json`
  - [ ] Database: PostgreSQL (MySQL + Aurora optional)
  - [ ] Logic: Connect to DB → ALTER USER password → log event
  - [ ] Log: Audit event with dbName, oldHash, newHash, timestamp
  - [ ] Important: Never expose actual password
  - [ ] Expected output: `{ success: true, timestamp: "2026-12-20T..." }`
  - [ ] Test: Unit test with mock DB, integration test with real staging DB

- [ ] **3. update-app-config**
  - [ ] Read spec from: `swamp-rotation/behaviors.yaml`
  - [ ] Read input/output from: `swamp-rotation/schemas.json`
  - [ ] Target: K8s secrets, Vault dynamic secrets, or .env file
  - [ ] Logic: Update secret reference (or store new secret in Vault)
  - [ ] Important: Use secretRef, not actual secret
  - [ ] Expected output: `{ success: true }`
  - [ ] Test: Unit test with mock K8s, integration test with real staging

- [ ] **4. test-connection**
  - [ ] Read spec from: `swamp-rotation/behaviors.yaml`
  - [ ] Read input/output from: `swamp-rotation/schemas.json`
  - [ ] Logic: Try to connect app to DB with new credentials
  - [ ] Measure: Connection latency
  - [ ] Important: Workflow will retry this 3 times with exponential backoff
  - [ ] Expected output: `{ success: true, latency: 42 }` or `{ success: false, latency: null }`
  - [ ] Test: Simulate success + failure cases

- [ ] **5. notify-slack**
  - [ ] Read spec from: `swamp-rotation/behaviors.yaml`
  - [ ] Read input/output from: `swamp-rotation/schemas.json`
  - [ ] Logic: Send message to Slack channel
  - [ ] Important: Never include actual secrets in message
  - [ ] Include: Status (success/failure), timestamp, app name, DB name
  - [ ] Expected output: `{ success: true, timestamp: "..." }`
  - [ ] Test: Unit test with mock Slack, integration test with real Slack workspace

### Workflow

- [ ] Read: `swamp-rotation/workflow.yaml`
- [ ] Implement: Swamp workflow with:
  - [ ] Step 1: Generate secret
  - [ ] Steps 2-3 parallel: Rotate DB + update app config (depend on step 1)
  - [ ] Step 4: Test connection (depends on 2-3, with retry: 3 attempts, exponential backoff)
  - [ ] Step 5: Notify Slack (depends on step 4, always runs)
  - [ ] Rollback: If step 4 fails, restore old password
  - [ ] Timeout: 300s total, 60s per step

### Vault Setup

- [ ] Decide: HashiCorp Vault or K8s secrets?
- [ ] Set up Vault (if using Vault)
  - [ ] Create secret engine
  - [ ] Configure policies
  - [ ] Test secret storage/retrieval
- [ ] Or set up K8s secrets (if using K8s)
  - [ ] Create secret namespace
  - [ ] Test secret update

### Testing

- [ ] Unit tests for each behavior
- [ ] Integration test for full workflow with mocks
- [ ] Test rollback: Run test-connection that fails, verify password is restored
- [ ] Error cases: Vault unavailable, DB connection fails, app config update fails
- [ ] Real staging test: Rotate real database credentials in staging environment

### Success Criteria for Week 2

- [ ] All 5 behaviors implemented
- [ ] Vault integration working
- [ ] Workflow runs end-to-end with mocks
- [ ] Workflow runs against staging environment (real DB)
- [ ] Rollback tested: Test fails → password restored
- [ ] Secrets never exposed in logs
- [ ] Audit log captures all actions

---

## 📋 SCENARIO 3: Health Check & Alert (Week 3)

### Behavior Implementations

- [ ] **1. check-http**
  - [ ] Read spec from: `swamp-health/behaviors.yaml`
  - [ ] Read input/output from: `swamp-health/schemas.json`
  - [ ] Logic: GET {url}, measure latency, classify as UP/DOWN
  - [ ] Timeout: 5s per request
  - [ ] Retry: Built into behavior or rely on workflow?
  - [ ] Expected output: `{ status: "UP", latency_ms: 42 }` or `{ status: "DOWN", latency_ms: null }`
  - [ ] Test: Mock HTTP server, test successful + timeout cases

- [ ] **2. check-database**
  - [ ] Read spec from: `swamp-health/behaviors.yaml`
  - [ ] Read input/output from: `swamp-health/schemas.json`
  - [ ] Logic: Connect to DB, run replication lag query
  - [ ] Query: SELECT replication_lag from performance_schema (or equivalent)
  - [ ] Classify: status UP/DOWN based on connection + replication lag
  - [ ] Expected output: `{ status: "UP", replicationLag_ms: 2 }` or `{ status: "DOWN", replicationLag_ms: null }`
  - [ ] Test: Mock DB server, test healthy + replication lag + connection failed

- [ ] **3. check-logs**
  - [ ] Read spec from: `swamp-health/behaviors.yaml`
  - [ ] Read input/output from: `swamp-health/schemas.json`
  - [ ] Log source: CloudWatch OR Loki OR Datadog (pick one)
  - [ ] Logic: Query logs from last 5 minutes, count errors, compute rate
  - [ ] Expected output: `{ errorCount: 42, errorRate: 2.5 }`
  - [ ] Test: Mock log source, test various error rates

- [ ] **4. correlate**
  - [ ] Read spec from: `swamp-health/behaviors.yaml`
  - [ ] Read input/output from: `swamp-health/schemas.json`
  - [ ] ⭐ Read decision matrix from: `swamp-health/correlation-rules.json`
  - [ ] Logic: Evaluate correlation rules to determine severity
  - [ ] Rules:
     ```
     If httpDown >= 3                           → CRITICAL
     Else if httpDown >= 1 AND (dbDown OR error > 10%) → HIGH
     Else if replicationLag_ms > 30000          → MEDIUM
     Else                                       → LOW
     ```
  - [ ] Expected output: `{ severity: "HIGH", reason: "1 service down + error rate elevated" }`
  - [ ] Test: Various combinations of check results

- [ ] **5. route-alert**
  - [ ] Read spec from: `swamp-health/behaviors.yaml`
  - [ ] Read input/output from: `swamp-health/schemas.json`
  - [ ] Logic: Route alert to channels based on severity
  - [ ] Channels:
     ```
     CRITICAL → Slack + PagerDuty + email + SMS
     HIGH     → Slack + PagerDuty + email
     MEDIUM   → Slack + email
     LOW      → email only
     ```
  - [ ] Integration: Slack API, PagerDuty API, email
  - [ ] Important: Don't actually page on-call in testing (mock PagerDuty)
  - [ ] Expected output: `{ channels: ["slack", "pagerduty", "email"], message: "..." }`
  - [ ] Test: Unit test with mocks

### Workflow

- [ ] Read: `swamp-health/workflow.yaml`
- [ ] Implement: Swamp workflow with:
  - [ ] Steps 1-3 parallel: Check HTTP (all services) + DB (all DBs) + logs (all sources)
  - [ ] Step 4: Correlate results (depends on 1-3)
  - [ ] Step 5: Route alert (depends on 4, only if severity >= HIGH)
  - [ ] Run every 5 minutes (cron schedule)
  - [ ] Timeout: 300s total, 30s per check

### Testing

- [ ] Unit tests for each behavior
- [ ] Integration test for full workflow with mocks
- [ ] Correlation tests: Verify decision matrix is evaluated correctly
  - [ ] 3+ services down → CRITICAL
  - [ ] 1 service down + error rate high → HIGH
  - [ ] DB replication lag high → MEDIUM
  - [ ] All healthy → LOW
- [ ] Alert routing tests: Verify correct channels selected for each severity
- [ ] Error cases: Service timeout, DB connection fails, log source unavailable

### Success Criteria for Week 3

- [ ] All 5 behaviors implemented
- [ ] Correlation engine works correctly
- [ ] Workflow runs end-to-end with mocks
- [ ] Alert routing tested
- [ ] No false positives (don't alert when all systems healthy)
- [ ] Alerts routed to correct channels

---

## 📋 WEEK 4: Final Polish & Demo

- [ ] Review all 3 scenarios
- [ ] Run end-to-end demos:
  - [ ] Audit: Show infrastructure misconfigs
  - [ ] Rotation: Show credential rotation with rollback
  - [ ] Health: Show intelligent alert routing
- [ ] Record demo video (10-15 minutes)
  - [ ] Show each scenario running
  - [ ] Highlight key features (parallelism, correlation, safety)
  - [ ] Show audit logs
  - [ ] Explain why Swamp is better than Terraform for these tasks
- [ ] Write runbooks for ops team
- [ ] Create example output/logs
- [ ] Prepare for stakeholder presentation

---

## ✅ Master Checklist

### By End of Week 1
- [ ] Scenario 1: Audit (5 behaviors + workflow)
  - [ ] All behaviors implemented
  - [ ] Workflow runs with mocks
  - [ ] Workflow runs with real AWS
  - [ ] Demo working

### By End of Week 2
- [ ] Scenario 2: Rotation (5 behaviors + workflow)
  - [ ] All behaviors implemented
  - [ ] Vault integration working
  - [ ] Workflow runs with mocks
  - [ ] Workflow runs with real staging DB
  - [ ] Rollback tested

### By End of Week 3
- [ ] Scenario 3: Health (5 behaviors + workflow)
  - [ ] All behaviors implemented
  - [ ] Correlation engine working
  - [ ] Workflow runs with mocks
  - [ ] Alert routing tested

### By End of Week 4
- [ ] All 3 scenarios fully tested
- [ ] Demo video recorded
- [ ] Runbooks written
- [ ] Ready for stakeholder presentation

---

## 🚀 Start Here

1. Read `FILE-INDEX.md` (3 min)
2. Read `EXECUTIVE-SUMMARY.md` (5 min)
3. Read `CLAUDE-QUICK-START.md` (15 min)
4. Review `swamp-audit/behaviors.yaml` (5 min)
5. Start implementing Scenario 1: Audit

---

**You have everything you need. The checklist guides your progress week by week.**

**Goal: By end of Week 4, 3 production-ready scenarios demonstrating Swamp Club's value.**

✅
