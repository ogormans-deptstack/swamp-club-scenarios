# Runbook: Credential Rotation (Scenario 2)

Rotates the password of an RDS PostgreSQL application role. The value lives in
an AWS Secrets Manager secret under `swamp/`, and the app reads that secret's
`AWSCURRENT` version. A failed rotation puts the old password back on the role
and on `AWSCURRENT`. Every run ends with a Slack message that has secrets
redacted.

- Workflow: `workflows/credential-rotation.yaml`
- Behaviors: `extensions/behaviors/rotation/`
- Mock mode is the default. Real AWS and Postgres calls happen only when
  `SWAMP_MOCK=false`. In mock mode the workflow uses an in-memory Secrets
  Manager and database, shared per process, so nothing goes over the network.

## Flow

```
cost-guard.preflight ─> approve-production ─> generate-secret ─┬─> rotate-db-password ─┬─> test-connection
                        (prod only)           (AWSPENDING)     └─> update-app-config  ─┘    (3 tries, backoff)
                                                                     (AWSPENDING→AWSCURRENT)        │
                                   any failure in this job ─> rollback (AWSPREVIOUS → DB + AWSCURRENT)
                                                     always ─> notify-slack
```

| Situation | What happens |
| --------- | ------------ |
| cost-guard says `block` | The approval gate and generate-secret are skipped, so nothing changes. Slack gets a warning. |
| `environment=production` | The run suspends at `approve-production` (1h timeout). generate-secret runs only after the gate **succeeded**. |
| rotate-db or update-config fails | The rotate job fails, then rollback runs. |
| test-connection fails 3 times (5 s, then 10 s backoff) | The step throws, then rollback runs. The run is still marked failed. |
| rollback fails | The Slack message reads "ROLLBACK FAILED - manual intervention required". See [Manual recovery](#manual-recovery). |

Secret handling:

- generate-secret returns only the secret id, the version ids and SHA-256 hashes.
- The raw password is read from Secrets Manager inside each method. It never
  appears in method arguments, resources, logs, events or error messages, and a
  test enforces this.
- `ALTER USER` sends a client-side SCRAM-SHA-256 verifier, so the plaintext
  never reaches the Postgres statement log.

## One-time setup

For a throwaway staging target in the trial account, `scripts/aws-demo.sh up`
does all of this for you ([aws-auth.md §3.5](../aws-auth.md)). For your own
database:

1. Store secrets in a vault. These commands use `default`; use a separate vault
   if you prefer.

   ```bash
   swamp vault put default RDS_ADMIN_PASSWORD     # privileged role used for ALTER USER
   swamp vault put default SLACK_WEBHOOK_URL      # https://hooks.slack.com/...
   ```

   `RDS_ADMIN_PASSWORD` is for staging. The other environments have their own:
   `RDS_ADMIN_PASSWORD_DEVELOPMENT` and `RDS_ADMIN_PASSWORD_PRODUCTION`.

2. Create the six instances. The workflow picks them by `environment`: staging
   uses the names below, development and production use `<name>-<environment>`.
   `scripts/create-instances.sh` creates those two sets with placeholder targets
   and mock-only passwords. Replace both before running with `SWAMP_MOCK=false`.

   ```bash
   swamp behavior create @swamp-club-scenarios/rotation/generate-secret    rotation-secret
   swamp behavior create @swamp-club-scenarios/rotation/rotate-db-password rotation-db
   swamp behavior create @swamp-club-scenarios/rotation/update-app-config  rotation-config
   swamp behavior create @swamp-club-scenarios/rotation/test-connection    rotation-test
   swamp behavior create @swamp-club-scenarios/rotation/rollback           rotation-rollback
   swamp behavior create @swamp-club-scenarios/rotation/notify-slack       rotation-notify
   ```

3. Set the global arguments. Every instance in a set must use the same
   `secretId`, `environment` and `dbUser`.

   | Instance | Global arguments |
   | -------- | ---------------- |
   | `rotation-secret`, `rotation-config` | `secretId`, `environment`, `dbUser`, `region` (us-east-1) |
   | `rotation-db`, `rotation-rollback` | the above, plus `dbHost`, `dbName`, `dbPort` (5432), `sslMode` (verify-full), `sslRootCertPath` (optional), `adminUser`, `adminPassword` |
   | `rotation-test` | the above without `admin*`, plus `attempts` (3), `baseDelayMs` (5000), `maxDelayMs` (15000), `mockFailConnection` (false) |
   | `rotation-notify` | `environment`, `appName`, `slackWebhookUrl` (optional; when absent the message is only recorded) |

   ```yaml
   # rotation-db / rotation-rollback
   secretId: swamp/staging/app-db
   environment: staging
   dbUser: app_user
   dbHost: app-db.xxxxxx.us-east-1.rds.amazonaws.com
   dbName: app
   sslMode: verify-full            # the default; see "Database TLS" below
   sslRootCertPath: /etc/ssl/rds/global-bundle.pem
   adminUser: rds_admin
   adminPassword: ${{ vault.get(default, RDS_ADMIN_PASSWORD) }}
   # rotation-notify
   slackWebhookUrl: ${{ vault.get(default, SLACK_WEBHOOK_URL) }}
   ```

   `adminPassword` and `slackWebhookUrl` are marked `sensitive`. Never put a
   literal value in them.

   **Database TLS.** `sslMode` defaults to `verify-full`: the driver checks
   the server certificate chain and hostname before it sends the SCRAM login.
   `require`, `prefer` and `disable` do not verify the certificate, so an
   attacker in the path can relay the login. The schema rejects them unless
   `environment` is `development`. RDS certificates are not in the system
   trust store. Download the RDS global CA bundle
   (<https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem>) to
   the machine that runs swamp and set `sslRootCertPath` to that file on
   `rotation-db`, `rotation-rollback` and `rotation-test`. Without it,
   `verify-full` uses the system trust store and RDS connections fail.
   The committed staging instances take `dbHost` and `sslRootCertPath` from
   `SWAMP_DEMO_DB_HOST` and `SWAMP_RDS_CA_BUNDLE` when those are set.

4. The secret must already exist. It must be JSON `{"username": "...", "password": "..."}`,
   its current value must be the live password, and `username` must equal `dbUser`.

5. AWS credentials come only from the SDK default chain (an IAM role or
   `AWS_PROFILE`). The behaviors never accept keys as arguments. The IAM policy,
   scoped to `arn:aws:secretsmanager:*:*:secret:swamp/*`, needs:
   `secretsmanager:GetSecretValue`, `PutSecretValue`, `DescribeSecret`,
   `UpdateSecretVersionStage`, and `kms:Decrypt`/`GenerateDataKey` if the
   secret uses a customer-managed key.

## Running

```bash
swamp workflow run credential-rotation --input environment=staging                   # mock (default)
scripts/aws-demo.sh run rotation                                                     # real, against the demo database
SWAMP_MOCK=false AWS_PROFILE=swamp-rotation \
  swamp workflow run credential-rotation --input environment=staging                 # real, your own targets
```

Production:

```bash
SWAMP_MOCK=false swamp workflow run credential-rotation --input environment=production
swamp workflow approvals                                         # find the run id
swamp workflow approve credential-rotation approve-production --run <run-id> --resume
# or: swamp workflow reject credential-rotation approve-production --run <run-id> --reason "..."
```

To demo a rollback in mock mode, set `mockFailConnection: true` on
`rotation-test`.

## Verification

- `swamp workflow history get credential-rotation --json` should show
  `test-connection` succeeded and `rollback` skipped.
- `swamp data query 'workflowRunId == latestRun("credential-rotation") && stepName == "test-connection"' --select content`
  shows `latency` and `attempts`.
- The `hash` from `rotation-secret` should equal the `newHash` from `rotation-db`.
  The hashes prove the password changed without showing it.
- In AWS, `DescribeSecret` should list the new version as `AWSCURRENT` and the
  old one as `AWSPREVIOUS`.

## Manual recovery

Rollback is idempotent. To run it again, use the version ids from the
`generate-secret` output:

```bash
swamp behavior run rotation-rollback rollback \
  --input pendingVersionId=<new-version> --input previousVersionId=<old-version>
```

If that does not work:

1. Make `AWSCURRENT` point at the old version with
   `UpdateSecretVersionStage(VersionStage=AWSCURRENT, MoveToVersionId=<old>, RemoveFromVersionId=<new>)`
   (console, or your approved tooling).
2. Put the old version's password back on the role as an RDS admin (`\password app_user`
   in psql).
3. Restart or refresh any app instances that cached the failed credential.

Do not delete the failed version until the incident is closed. It is your audit
trail.

## Known limits

- In mock mode, all steps must run in one swamp process. The fakes are shared
  through `globalThis`.
- While the parallel apply step runs, the DB can have the new password before
  the app sees `AWSCURRENT`, or the other way round. Apps should retry auth
  failures, or use the RDS Proxy / dual-user pattern if they cannot tolerate a
  short window.
