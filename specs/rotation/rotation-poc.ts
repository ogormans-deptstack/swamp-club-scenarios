/**
 * Swamp Club Scenario 2: Credential Rotation Workflow - POC Implementation
 * 
 * This implementation demonstrates:
 * - Secret generation with Vault (mocked)
 * - Database password rotation (mocked PostgreSQL)
 * - Kubernetes secret update (mocked)
 * - Connection testing with retry logic
 * - Automatic rollback on failure
 * - Slack notifications with redacted secrets
 * - Complete audit logging
 * 
 * Runtime: Deno
 * TypeScript: 5.0+
 */

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

interface RotationContext {
  executionId: string;
  startTime: Date;
  endTime?: Date;
  service: string;
  environment: "development" | "staging" | "production";
  status: "initialized" | "in_progress" | "succeeded" | "failed" | "rolled_back";
  auditLog: AuditEntry[];
}

interface AuditEntry {
  timestamp: string;
  action: string;
  status: "started" | "completed" | "failed";
  details: Record<string, unknown>;
  redacted: boolean;
}

interface Secret {
  id: string;
  version: number;
  content: string; // In real Vault, this would be encrypted
  createdAt: string;
  ttlSeconds: number;
}

interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  superUser: string;
  superUserPassword: string;
}

interface K8sSecretConfig {
  namespace: string;
  name: string;
  key: string;
  deploymentName: string;
  previousVersion?: string;
}

interface RotationResult {
  rotationId: string;
  status: "succeeded" | "failed" | "rolled_back";
  duration: number;
  completedAt: string;
  failedStep?: string;
  failureReason?: string;
  auditLogReference: string;
}

// ============================================================================
// MOCK VAULT CLIENT
// ============================================================================

class MockVaultClient {
  private baseUrl: string;
  private token: string;
  private secrets: Map<string, Secret> = new Map();
  private auditLog: AuditEntry[] = [];

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.logAudit("VAULT_INIT", "Client initialized", true);
  }

  /**
   * Generate a new secret (password)
   */
  async generateSecret(
    serviceName: string,
    environment: string,
    passwordLength: number = 32
  ): Promise<Secret> {
    this.logAudit("GENERATE_SECRET_START", `Generating secret for ${serviceName}`, true);

    // Simulate network delay
    await this.delay(100);

    // Generate random password
    const password = this.generateRandomPassword(passwordLength);
    const secretId = `secret-data/${serviceName}/rotation-${Date.now()}`;
    const secret: Secret = {
      id: secretId,
      version: 1,
      content: password, // In real Vault, encrypted
      createdAt: new Date().toISOString(),
      ttlSeconds: 7776000, // 90 days
    };

    this.secrets.set(secretId, secret);

    this.logAudit(
      "GENERATE_SECRET_SUCCESS",
      `Secret generated: ${secretId}`,
      true
    );

    return {
      ...secret,
      content: "****REDACTED****", // Never expose in logs
    };
  }

  /**
   * Retrieve secret content (should only be called internally)
   */
  async getSecretContent(secretId: string): Promise<string> {
    const secret = this.secrets.get(secretId);
    if (!secret) {
      throw new Error(`Secret not found: ${secretId}`);
    }
    this.logAudit("RETRIEVE_SECRET", `Retrieved secret: ${secretId}`, false);
    return secret.content;
  }

  /**
   * Store metadata about a rotation event
   */
  async recordRotationEvent(
    secretId: string,
    event: string,
    details: Record<string, unknown>
  ): Promise<void> {
    this.logAudit("RECORD_ROTATION", `${event}: ${secretId}`, true);
    // In real Vault, this would create an audit log entry
  }

  private generateRandomPassword(length: number): string {
    const chars =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%";
    let password = "";
    for (let i = 0; i < length; i++) {
      password += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return password;
  }

  private logAudit(action: string, message: string, redacted: boolean): void {
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      action,
      status: "completed",
      details: { message },
      redacted,
    };
    this.auditLog.push(entry);
    console.log(`[VAULT AUDIT] ${action}: ${message}`);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getAuditLog(): AuditEntry[] {
    return this.auditLog;
  }
}

// ============================================================================
// MOCK DATABASE CLIENT
// ============================================================================

class MockDatabaseClient {
  private config: DatabaseConfig;
  private currentPassword: string;
  private auditLog: AuditEntry[] = [];
  private isConnected: boolean = false;

  constructor(config: DatabaseConfig, currentPassword: string) {
    this.config = config;
    this.currentPassword = currentPassword;
    this.logAudit(
      "DB_CLIENT_INIT",
      `Database client initialized for ${config.user}`,
      true
    );
  }

  /**
   * Rotate database user password
   */
  async rotatePassword(newPassword: string): Promise<{
    status: string;
    connectionsTerminated: number;
  }> {
    this.logAudit(
      "ROTATE_PASSWORD_START",
      `Rotating password for user ${this.config.user}`,
      true
    );

    // Simulate connection drain
    await this.delay(this.config.host === "localhost" ? 500 : 2000);

    // Simulate terminating existing connections
    const connectionsTerminated = Math.floor(Math.random() * 5);
    this.logAudit(
      "TERMINATED_CONNECTIONS",
      `Terminated ${connectionsTerminated} connections`,
      true
    );

    // Simulate ALTER ROLE command
    await this.delay(300);

    // Update in-memory password
    const oldPassword = this.currentPassword;
    this.currentPassword = newPassword;

    this.logAudit(
      "ROTATE_PASSWORD_SUCCESS",
      `Password rotated for user ${this.config.user}`,
      true
    );

    return {
      status: "success",
      connectionsTerminated,
    };
  }

  /**
   * Test connection with new password
   */
  async testConnection(password: string): Promise<boolean> {
    this.logAudit(
      "TEST_CONNECTION_START",
      `Testing connection with user ${this.config.user}`,
      true
    );

    // Simulate connection attempt
    await this.delay(100);

    // Connection succeeds if password matches current password
    const success = password === this.currentPassword;

    if (success) {
      this.logAudit(
        "TEST_CONNECTION_SUCCESS",
        `Connection successful for user ${this.config.user}`,
        true
      );
      this.isConnected = true;
    } else {
      this.logAudit(
        "TEST_CONNECTION_FAILED",
        `Connection failed: invalid password`,
        true
      );
    }

    return success;
  }

  /**
   * Get current password (for rollback scenarios)
   */
  getCurrentPassword(): string {
    return this.currentPassword;
  }

  private logAudit(action: string, message: string, redacted: boolean): void {
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      action,
      status: "completed",
      details: { message, host: this.config.host, user: this.config.user },
      redacted,
    };
    this.auditLog.push(entry);
    console.log(
      `[DB AUDIT] ${action}: ${message} (${this.config.host}:${this.config.port})`
    );
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getAuditLog(): AuditEntry[] {
    return this.auditLog;
  }
}

// ============================================================================
// MOCK KUBERNETES CLIENT
// ============================================================================

class MockK8sClient {
  private secrets: Map<string, Map<string, string>> = new Map();
  private deployments: Map<string, number> = new Map();
  private auditLog: AuditEntry[] = [];

  constructor() {
    this.logAudit(
      "K8S_CLIENT_INIT",
      "Kubernetes client initialized",
      true
    );
  }

  /**
   * Initialize a secret for testing
   */
  initializeSecret(
    namespace: string,
    name: string,
    key: string,
    value: string
  ): void {
    const secretKey = `${namespace}/${name}`;
    if (!this.secrets.has(secretKey)) {
      this.secrets.set(secretKey, new Map());
    }
    this.secrets.get(secretKey)!.set(key, value);
  }

  /**
   * Initialize a deployment for testing
   */
  initializeDeployment(namespace: string, name: string): void {
    const deploymentKey = `${namespace}/${name}`;
    this.deployments.set(deploymentKey, 3); // 3 replicas
  }

  /**
   * Update Kubernetes secret
   */
  async updateSecret(
    namespace: string,
    name: string,
    key: string,
    value: string
  ): Promise<{ updated: boolean; previousVersion: string }> {
    this.logAudit(
      "K8S_SECRET_UPDATE_START",
      `Updating secret ${namespace}/${name}`,
      true
    );

    await this.delay(500);

    const secretKey = `${namespace}/${name}`;
    if (!this.secrets.has(secretKey)) {
      this.secrets.set(secretKey, new Map());
    }

    const secretMap = this.secrets.get(secretKey)!;
    const previousValue = secretMap.get(key) || "initial";
    secretMap.set(key, value);

    this.logAudit(
      "K8S_SECRET_UPDATED",
      `Secret ${namespace}/${name} updated`,
      true
    );

    return {
      updated: true,
      previousVersion: `${name}-v${Date.now()}`,
    };
  }

  /**
   * Revert secret to previous version
   */
  async revertSecret(
    namespace: string,
    name: string,
    previousVersion: string
  ): Promise<{ reverted: boolean }> {
    this.logAudit(
      "K8S_SECRET_REVERT_START",
      `Reverting secret ${namespace}/${name}`,
      true
    );

    await this.delay(500);

    // In mock, we just log the revert
    this.logAudit(
      "K8S_SECRET_REVERTED",
      `Secret ${namespace}/${name} reverted to ${previousVersion}`,
      true
    );

    return { reverted: true };
  }

  /**
   * Trigger deployment rollout
   */
  async triggerDeploymentRollout(
    namespace: string,
    deploymentName: string
  ): Promise<{ podsRestarted: number; status: string }> {
    this.logAudit(
      "K8S_DEPLOYMENT_ROLLOUT_START",
      `Triggering rollout for ${namespace}/${deploymentName}`,
      true
    );

    // Simulate rollout time
    await this.delay(2000);

    const deploymentKey = `${namespace}/${deploymentName}`;
    const replicas = this.deployments.get(deploymentKey) || 3;

    this.logAudit(
      "K8S_DEPLOYMENT_ROLLOUT_COMPLETE",
      `Rollout complete: ${replicas} pods restarted`,
      true
    );

    return {
      podsRestarted: replicas,
      status: "completed",
    };
  }

  /**
   * Get secret value (for connection testing)
   */
  getSecretValue(
    namespace: string,
    name: string,
    key: string
  ): string | undefined {
    const secretKey = `${namespace}/${name}`;
    return this.secrets.get(secretKey)?.get(key);
  }

  private logAudit(action: string, message: string, redacted: boolean): void {
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      action,
      status: "completed",
      details: { message },
      redacted,
    };
    this.auditLog.push(entry);
    console.log(`[K8S AUDIT] ${action}: ${message}`);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getAuditLog(): AuditEntry[] {
    return this.auditLog;
  }
}

// ============================================================================
// MOCK SLACK CLIENT
// ============================================================================

class MockSlackClient {
  private webhookUrl: string;
  private auditLog: AuditEntry[] = [];

  constructor(webhookUrl: string) {
    this.webhookUrl = webhookUrl;
    this.logAudit(
      "SLACK_CLIENT_INIT",
      "Slack client initialized",
      true
    );
  }

  /**
   * Send notification with redacted secrets
   */
  async sendNotification(message: {
    service: string;
    environment: string;
    status: "started" | "succeeded" | "failed" | "rolled_back";
    duration?: number;
    failureReason?: string;
  }): Promise<{ sent: boolean; timestamp: string }> {
    this.logAudit(
      "SLACK_SEND_START",
      `Sending notification: ${message.status} for ${message.service}`,
      true
    );

    // Simulate network delay
    await this.delay(100);

    const emoji = {
      started: "🔄",
      succeeded: "✅",
      failed: "❌",
      rolled_back: "🔄",
    }[message.status];

    const formattedMessage = `
${emoji} Credential Rotation ${message.status.toUpperCase()}
  Service: ${message.service}
  Environment: ${message.environment}
  ${message.duration ? `Duration: ${message.duration}s` : ""}
  ${message.failureReason ? `Reason: ${message.failureReason}` : ""}
    `;

    console.log(`\n[SLACK NOTIFICATION]\n${formattedMessage}\n`);

    this.logAudit(
      "SLACK_SENT",
      `Notification sent for ${message.service}`,
      true
    );

    return {
      sent: true,
      timestamp: new Date().toISOString(),
    };
  }

  private logAudit(action: string, message: string, redacted: boolean): void {
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(),
      action,
      status: "completed",
      details: { message },
      redacted,
    };
    this.auditLog.push(entry);
    console.log(`[SLACK AUDIT] ${action}: ${message}`);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  getAuditLog(): AuditEntry[] {
    return this.auditLog;
  }
}

// ============================================================================
// BEHAVIOR IMPLEMENTATIONS
// ============================================================================

/**
 * Behavior 1: Generate Secret
 */
async function generateSecret(
  vault: MockVaultClient,
  serviceName: string,
  environment: string,
  passwordLength: number = 32
): Promise<Secret> {
  console.log(`\n📋 [BEHAVIOR] generate-secret: ${serviceName}`);
  const secret = await vault.generateSecret(serviceName, environment, passwordLength);
  console.log(`   ✓ Secret generated: ${secret.id}`);
  return secret;
}

/**
 * Behavior 2: Rotate Database Password
 */
async function rotateDbPassword(
  vault: MockVaultClient,
  db: MockDatabaseClient,
  secretId: string
): Promise<{ status: string; connectionsTerminated: number }> {
  console.log(`\n📋 [BEHAVIOR] rotate-db-password`);

  // Retrieve new password from vault
  const newPassword = await vault.getSecretContent(secretId);

  const result = await db.rotatePassword(newPassword);
  console.log(
    `   ✓ Password rotated, terminated ${result.connectionsTerminated} connections`
  );

  await vault.recordRotationEvent(secretId, "PASSWORD_ROTATED", result);

  return result;
}

/**
 * Behavior 3: Update Application Configuration
 */
async function updateAppConfig(
  vault: MockVaultClient,
  k8s: MockK8sClient,
  secretId: string,
  namespace: string,
  secretName: string,
  secretKey: string,
  deploymentName: string
): Promise<{
  updated: boolean;
  previousVersion: string;
  podsRestarted: number;
}> {
  console.log(`\n📋 [BEHAVIOR] update-app-config`);

  // Retrieve new password from vault
  const newPassword = await vault.getSecretContent(secretId);

  // Update K8s secret
  const secretResult = await k8s.updateSecret(
    namespace,
    secretName,
    secretKey,
    newPassword
  );
  console.log(`   ✓ K8s secret updated, previous version: ${secretResult.previousVersion}`);

  // Trigger deployment rollout
  const rolloutResult = await k8s.triggerDeploymentRollout(namespace, deploymentName);
  console.log(`   ✓ Deployment rollout complete, ${rolloutResult.podsRestarted} pods restarted`);

  await vault.recordRotationEvent(secretId, "APP_CONFIG_UPDATED", {
    namespace,
    secretName,
    deploymentName,
  });

  return {
    updated: true,
    previousVersion: secretResult.previousVersion,
    podsRestarted: rolloutResult.podsRestarted,
  };
}

/**
 * Behavior 4: Test Connection
 */
async function testConnection(
  vault: MockVaultClient,
  db: MockDatabaseClient,
  secretId: string,
  maxRetries: number = 5
): Promise<{ success: boolean; attempts: number }> {
  console.log(`\n📋 [BEHAVIOR] test-connection`);

  const newPassword = await vault.getSecretContent(secretId);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`   Attempt ${attempt}/${maxRetries}...`);

    const success = await db.testConnection(newPassword);

    if (success) {
      console.log(`   ✓ Connection successful on attempt ${attempt}`);
      await vault.recordRotationEvent(secretId, "CONNECTION_VERIFIED", {
        attempt,
      });
      return { success: true, attempts: attempt };
    }

    if (attempt < maxRetries) {
      const delay = Math.min(5000 * Math.pow(2, attempt - 1), 30000);
      console.log(`   ⏳ Retrying in ${delay / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  console.log(`   ✗ Connection failed after ${maxRetries} attempts`);
  return { success: false, attempts: maxRetries };
}

/**
 * Behavior 5: Notify Slack
 */
async function notifySlack(
  slack: MockSlackClient,
  message: {
    service: string;
    environment: string;
    status: "started" | "succeeded" | "failed" | "rolled_back";
    duration?: number;
    failureReason?: string;
  }
): Promise<void> {
  console.log(`\n📋 [BEHAVIOR] notify-slack`);
  const result = await slack.sendNotification(message);
  if (result.sent) {
    console.log(`   ✓ Notification sent`);
  }
}

/**
 * Behavior 6: Rollback (triggered on failure)
 */
async function rollback(
  vault: MockVaultClient,
  k8s: MockK8sClient,
  namespace: string,
  secretName: string,
  previousVersion: string,
  deploymentName: string
): Promise<void> {
  console.log(`\n📋 [BEHAVIOR] rollback`);

  // Revert K8s secret
  const result = await k8s.revertSecret(namespace, secretName, previousVersion);
  console.log(`   ✓ K8s secret reverted`);

  // Trigger deployment rollout
  await k8s.triggerDeploymentRollout(namespace, deploymentName);
  console.log(`   ✓ Deployment rolled back`);

  await vault.recordRotationEvent(previousVersion, "ROLLBACK_EXECUTED", {
    namespace,
    secretName,
  });
}

// ============================================================================
// MAIN WORKFLOW ORCHESTRATION
// ============================================================================

async function executeRotationWorkflow(): Promise<RotationResult> {
  const startTime = Date.now();
  const executionId = `rotation-${new Date().toISOString().replace(/[:.]/g, "-")}`;

  const context: RotationContext = {
    executionId,
    startTime: new Date(),
    service: "postgres-prod",
    environment: "staging",
    status: "initialized",
    auditLog: [],
  };

  // Initialize clients
  const vault = new MockVaultClient("https://vault.internal:8200", "mock-token");
  const dbConfig: DatabaseConfig = {
    host: "localhost",
    port: 5432,
    database: "postgres",
    user: "app_service",
    superUser: "postgres",
    superUserPassword: "postgres-admin-password",
  };
  const db = new MockDatabaseClient(dbConfig, "old-password-123");
  const k8s = new MockK8sClient();
  const slack = new MockSlackClient("https://hooks.slack.com/services/mock");

  // Initialize K8s resources
  k8s.initializeSecret("production", "postgres-prod-credentials", "password", "old-password-123");
  k8s.initializeDeployment("production", "app-service");

  try {
    console.log(`\n${"=".repeat(80)}`);
    console.log(`🚀 Swamp Club Credential Rotation Workflow`);
    console.log(`   Execution ID: ${executionId}`);
    console.log(`   Service: ${context.service}`);
    console.log(`   Environment: ${context.environment}`);
    console.log(`${"=".repeat(80)}\n`);

    // Send notification: workflow started
    await notifySlack(slack, {
      service: context.service,
      environment: context.environment,
      status: "started",
    });

    // Stage 1: Generate Secret
    console.log(`\n${"─".repeat(80)}`);
    console.log(`STAGE 1: Generate Secret`);
    console.log(`${"─".repeat(80)}`);
    const secret = await generateSecret(vault, context.service, context.environment, 32);
    const secretId = secret.id;

    // Stage 2: Parallel Execution (Rotate DB + Update App Config)
    console.log(`\n${"─".repeat(80)}`);
    console.log(`STAGE 2: Apply Changes (Parallel)`);
    console.log(`${"─".repeat(80)}`);

    const [dbResult, configResult] = await Promise.all([
      rotateDbPassword(vault, db, secretId),
      updateAppConfig(
        vault,
        k8s,
        secretId,
        "production",
        "postgres-prod-credentials",
        "password",
        "app-service"
      ),
    ]);

    // Stage 3: Test Connection
    console.log(`\n${"─".repeat(80)}`);
    console.log(`STAGE 3: Verify Connection`);
    console.log(`${"─".repeat(80)}`);
    const testResult = await testConnection(vault, db, secretId, 5);

    if (!testResult.success) {
      console.log(`\n❌ Connection test failed - initiating rollback`);

      // Trigger Rollback
      await rollback(
        vault,
        k8s,
        "production",
        "postgres-prod-credentials",
        configResult.previousVersion,
        "app-service"
      );

      // Send failure notification
      await notifySlack(slack, {
        service: context.service,
        environment: context.environment,
        status: "rolled_back",
        duration: (Date.now() - startTime) / 1000,
        failureReason: "Connection test failed",
      });

      return {
        rotationId: executionId,
        status: "rolled_back",
        duration: (Date.now() - startTime) / 1000,
        completedAt: new Date().toISOString(),
        failedStep: "test-connection",
        failureReason: "Connection test failed after 5 retries",
        auditLogReference: `vault://audit?rotation_id=${executionId}`,
      };
    }

    // Stage 4: Send Success Notification
    console.log(`\n${"─".repeat(80)}`);
    console.log(`STAGE 4: Notification`);
    console.log(`${"─".repeat(80)}`);
    await notifySlack(slack, {
      service: context.service,
      environment: context.environment,
      status: "succeeded",
      duration: (Date.now() - startTime) / 1000,
    });

    // Success!
    console.log(`\n${"=".repeat(80)}`);
    console.log(`✅ Credential Rotation Completed Successfully`);
    console.log(`   Duration: ${((Date.now() - startTime) / 1000).toFixed(2)}s`);
    console.log(`   Secret Version: ${secret.version}`);
    console.log(`   Pods Restarted: ${configResult.podsRestarted}`);
    console.log(`   Connection Verified: Yes (${testResult.attempts} attempt)`);
    console.log(`${"=".repeat(80)}\n`);

    return {
      rotationId: executionId,
      status: "succeeded",
      duration: (Date.now() - startTime) / 1000,
      completedAt: new Date().toISOString(),
      auditLogReference: `vault://audit?rotation_id=${executionId}`,
    };
  } catch (error) {
    console.error(`\n❌ Workflow failed: ${error}`);

    await notifySlack(slack, {
      service: context.service,
      environment: context.environment,
      status: "failed",
      duration: (Date.now() - startTime) / 1000,
      failureReason: String(error),
    });

    return {
      rotationId: executionId,
      status: "failed",
      duration: (Date.now() - startTime) / 1000,
      completedAt: new Date().toISOString(),
      failureReason: String(error),
      auditLogReference: `vault://audit?rotation_id=${executionId}`,
    };
  }
}

// ============================================================================
// ENTRY POINT
// ============================================================================

if (import.meta.main) {
  const result = await executeRotationWorkflow();
  console.log("\n📊 Final Result:");
  console.log(JSON.stringify(result, null, 2));
  
  // Exit with appropriate code
  Deno.exit(result.status === "succeeded" ? 0 : 1);
}

export {
  executeRotationWorkflow,
  generateSecret,
  rotateDbPassword,
  updateAppConfig,
  testConnection,
  notifySlack,
  rollback,
  MockVaultClient,
  MockDatabaseClient,
  MockK8sClient,
  MockSlackClient,
};
export type { RotationContext, RotationResult, Secret, DatabaseConfig, K8sSecretConfig };
