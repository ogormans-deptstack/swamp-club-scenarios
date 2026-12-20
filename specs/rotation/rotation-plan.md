# Scenario 2: Credential Rotation Workflow - Implementation Plan

## Executive Summary

Swamp Club Credential Rotation automates the lifecycle of database credentials through ordered workflow execution:
1. Generate new secret with Vault
2. Rotate password in database (PostgreSQL MVP)
3. Update application config in K8s secrets
4. Test connection with retry logic
5. Notify Slack (secrets redacted)
6. Automatic rollback on failure

**Key Validation:** Secrets never exposed in logs, audit trail complete, ordered dependencies enforced.

---

## 1. Vault Integration Strategy

### Decision: HashiCorp Vault (with K8s Auth fallback)

**Primary:** HashiCorp Vault 1.15+
- Native PKI secret engine for credential generation
- Full audit logging with request/response filtering
- Dynamic database credentials (auto-rotation support)
- Policy-based access control

**Fallback:** Kubernetes Secrets (for dev/demo)
- Used when Vault unavailable
- Integrates with K8s RBAC
- Good for local testing

**Future Options:**
- AWS Secrets Manager (for AWS-hosted deployments)
- Azure Key Vault (for Azure-hosted deployments)
- GCP Secret Manager (for GCP-hosted deployments)

**MVP Scope:** Vault primary, mock K8s fallback

---

## 2. Database Support

### MVP: PostgreSQL 12+

**Features Used:**
- ALTER ROLE ... WITH PASSWORD
- Connection testing via psycopg2/pg8000 equivalent
- Audit logging in PostgreSQL logs
- Connection pooling

**Future Support (Out of Scope):**
- MySQL 8.0+ (similar ALTER USER)
- Aurora PostgreSQL/MySQL
- MongoDB (different role/credential model)
- Cassandra (token-based)

**Testing Strategy:**
- Local PostgreSQL container for POC
- Mocked database for unit tests
- Real integration test script provided

---

## 3. Secret Lifecycle

```
┌─────────────────────────────────────────────────────────┐
│                   SECRET LIFECYCLE                      │
├─────────────────────────────────────────────────────────┤
│ 1. GENERATE:   Vault PKI generates new password         │
│ 2. STORE:      Store in Vault secret engine             │
│ 3. ROTATE:     Apply password change to database        │
│ 4. INJECT:     Update K8s secret for app consumption    │
│ 5. VERIFY:     Test connection with new credential      │
│ 6. ACTIVE:     App uses new credential                  │
│ 7. REVOKE:     Old credential marked for deletion       │
│ 8. CLEANUP:    Remove old secret from Vault             │
└─────────────────────────────────────────────────────────┘
```

### Secret Redaction Rules

**Never Log:**
- Plaintext passwords
- API tokens
- Private keys
- Vault tokens

**Safe to Log:**
- Secret metadata (name, version, type)
- Operation (GENERATE, ROTATE, VERIFY)
- Status (SUCCESS, FAILED)
- Timestamps
- Affected service (app-service-01, database-prod)
- Redacted secret (****hidden****, version: v2)

---

## 4. Failure Modes & Recovery

| Scenario | Detection | Action | Rollback |
|----------|-----------|--------|----------|
| Vault unavailable | Connection timeout (3 retries) | Abort workflow, alert ops | N/A - stops at step 1 |
| Secret generation fails | Vault returns error | Abort, alert ops | N/A |
| DB password change fails | Query error on ALTER ROLE | Abort workflow | Automatic - no change applied |
| K8s secret update fails | API error | Abort, app still uses old pwd | Automatic - K8s atomic |
| Connection test fails | 5 retries × 10s timeout | Trigger ROLLBACK behavior | Revert K8s secret to old version |
| App restart fails | Timeout waiting for health | Manual intervention required | Ops must manually rollback K8s secret |
| Slack notification fails | API error | Log error, don't block workflow | N/A - notification only |

### Rollback Strategy

**Auto-Rollback Triggers:**
- Connection test fails 5 consecutive times
- Database health check fails
- Application readiness probe fails

**Rollback Actions (in reverse order):**
1. Revert K8s secret to previous version
2. Update app deployment to restart pods
3. Wait for app to become healthy
4. Send Slack notification: `🔄 Rotation FAILED and rolled back`
5. Keep failed secret in Vault with status: `rolled_back`

**Manual Recovery:**
- Ops can inspect `rotation_log` in Vault audit
- Database has access to both passwords during rollback window
- Slack thread includes runbook link

---

## 5. Approval Gates

### Decision: Auto-Rotate for Non-Prod, Manual Gate for Prod

**Non-Production (dev, staging):**
- ✅ Automatic execution
- 📝 Full audit log required
- 🔔 Slack notification after completion

**Production:**
- ⏸️ Requires manual approval from on-call engineer
- 🕐 Approval must be given via Slack reaction (✅ to approve, ❌ to reject)
- ⏱️ Approval timeout: 1 hour (then escalate to manager)
- 📋 Approval by: member of `security-rotation` group in K8s RBAC
- 📝 All approvals logged in Vault audit trail

**Scheduled Rotation:**
- Quarterly: auto-rotate prod credentials (pre-approved by policy)
- Monthly: auto-rotate non-prod
- Ad-hoc: manual trigger via `/swamp-rotate <service>` Slack command

---

## 6. Retry Strategy

### Exponential Backoff with Jitter

```yaml
Phase: Connect to Vault
  Attempts: 3
  Initial Delay: 1s
  Max Delay: 10s
  Backoff: exponential

Phase: Database Password Change
  Attempts: 2
  Initial Delay: 2s
  Max Delay: 10s
  Backoff: exponential

Phase: K8s Secret Update
  Attempts: 3
  Initial Delay: 1s
  Max Delay: 5s
  Backoff: linear

Phase: Connection Test
  Attempts: 5
  Initial Delay: 5s
  Max Delay: 30s
  Backoff: exponential + circuit breaker

Phase: Slack Notification
  Attempts: 2
  Initial Delay: 1s
  Max Delay: 5s
  Backoff: linear
  Note: Failure does not block workflow
```

---

## 7. Communication & Notifications

### Primary: Slack (required)

**Channels:**
- `#credential-rotations` — All rotation events (verbose)
- `#prod-alerts` — Only prod rotations and failures
- @on-call-rotation — Approval requests and rollback alerts

**Message Format:**
```
🔄 Credential Rotation Started
  Service: postgres-prod
  Environment: production
  Scheduled by: system
  Requires approval: YES
  Approval link: <thread>

---
✅ Rotation Succeeded
  Duration: 2m 34s
  New credential: v5
  App restart: successful
  Next rotation: 2026-04-19

---
❌ Rotation Failed & Rolled Back
  Duration: 1m 12s
  Failed at: connection-test
  Reason: connection timeout
  Rollback status: success
  Runbook: https://swamp.internal/docs/rotation-failures
```

### Secondary: Email (optional)

- Prod rotation summary (daily digest)
- Rotation failures (immediate)
- Quarterly rotation report

### Tertiary: PagerDuty (optional)

- Only on rollback failures
- Only in production
- Escalation policy: on-call rotation engineer

---

## 8. Cost Analysis

### Swamp Club Internal Rotation (Scenario 2)

| Component | Cost | Notes |
|-----------|------|-------|
| Vault Enterprise* | $0 | Self-hosted |
| K8s cluster | $0 | Existing |
| Database engine | $0 | Existing |
| Slack API calls | $0 | On free plan |
| Development time | 80h | Build + test + deploy |
| **Total Year 1** | ~$3.2k | Dev cost + modest ops |

### Comparison: 3rd-Party Rotation Service

| Service | Features | Cost |
|---------|----------|------|
| HashiCorp Cloud Platform | Managed Vault + rotation | $500-2k/mo |
| AWS Secrets Manager + automation | Secret storage + Lambda | $200-800/mo |
| CyberArk | Enterprise credential manager | $5k-50k/mo |
| **Custom (Swamp Club)** | Full control + audit trail | Dev cost only |

**Recommendation:** Build with Swamp Club. ROI positive if organization has 5+ database systems requiring rotation.

---

## 9. Implementation Roadmap

### Phase 1: MVP (This Scenario)
- ✅ Vault integration (mock + real setup script)
- ✅ PostgreSQL password rotation
- ✅ K8s secret update
- ✅ Connection test with retry
- ✅ Slack notification (basic)
- ✅ Auto-rollback on test failure
- 📝 Non-prod only (auto-rotate)

### Phase 2: Production Ready (Next Sprint)
- Prod approval gate (Slack button)
- Scheduled rotation (cron-like)
- Audit trail dashboard
- Rotation reporting
- Alert tuning

### Phase 3: Multi-Database (Future)
- MySQL/Aurora support
- MongoDB support
- Cassandra token rotation
- API key rotation (GitHub, NPM, etc.)

### Phase 4: Enterprise (Future)
- Cross-region failover
- Credential escrow (break-glass)
- Compliance reporting (SOC2, ISO27001)
- Multi-cloud support

---

## 10. Success Criteria

By end of Scenario 2:
- [ ] Rotation workflow executes successfully 10 consecutive times without manual intervention
- [ ] No secrets leaked in logs (verified by log scanner)
- [ ] Audit trail shows every step with timestamp and actor
- [ ] Rollback executes in <2 minutes when test fails
- [ ] Slack notifications include no plaintext secrets
- [ ] Database confirms new password applied
- [ ] App successfully connects with new credential
- [ ] Code is Deno-compatible and runs in Swamp Club runtime

---

## 11. Architecture Diagram

```
┌──────────────────────────────────────────────────────────────┐
│                    Swamp Club Platform                       │
├──────────────────────────────────────────────────────────────┤
│                                                               │
│  ┌─────────────────┐         ┌──────────────────────┐       │
│  │  Workflow Exec  │────────▶│  Rotate Behavior Set │       │
│  └─────────────────┘         └──────────────────────┘       │
│         │                              │                     │
│         ▼                              ▼                     │
│  ┌────────────────────────────────────────────────────┐    │
│  │      Behavior Executor (EGM-style)               │    │
│  │                                                    │    │
│  │  1. generate-secret (Vault)                       │    │
│  │  2. rotate-db-password (PostgreSQL)   ───┐       │    │
│  │  3. update-app-config (K8s)            ───┼─ PARALLEL │    │
│  │  4. test-connection (Retry loop)      ───┘       │    │
│  │  5. notify-slack (Redacted)                      │    │
│  │  6. rollback (if test fails)                     │    │
│  │                                                    │    │
│  └────────────────────────────────────────────────────┘    │
│         │              │               │                    │
│         ▼              ▼               ▼                    │
│  ┌────────────┐ ┌──────────────┐ ┌──────────────┐        │
│  │ HashiCorp  │ │ PostgreSQL   │ │ Kubernetes   │        │
│  │   Vault    │ │   Database   │ │   Secrets    │        │
│  └────────────┘ └──────────────┘ └──────────────┘        │
│                                                               │
│         Audit Log (All actions, secrets redacted)           │
│         Slack Notifications (Redacted)                      │
│         Automatic Rollback on Failure                       │
│                                                               │
└──────────────────────────────────────────────────────────────┘
```

---

## 12. Next Steps

1. ✅ Implement `rotation-behaviors.yaml` (5 behaviors)
2. ✅ Implement `rotation-workflow.yaml` (DAG with parallel execution)
3. ✅ Implement `rotation-poc.ts` (Deno/TypeScript)
4. ✅ Implement `rotation-schemas.json` (validation)
5. ✅ Create `rotation-vault-setup.md` (dev environment)
6. 📝 Deploy to staging and run 10 successful rotations
7. 📋 Deploy to prod with manual approval gate

---

**Document Owner:** Swamp Club Infrastructure Team  
**Last Updated:** 2026-12-19  
**Status:** Ready for Review  
**Approvers:** [CTO, Security Lead, DevOps Lead]
