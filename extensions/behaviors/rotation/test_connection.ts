/**
 * test-connection: logs in to RDS PostgreSQL with the rotated credentials and
 * measures latency. Retries with exponential backoff (ported from the POC);
 * after the last failed attempt it throws so the workflow runs rollback.
 */
import { z } from "zod";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { auditEntry } from "./audit.ts";
import { createFakeDb } from "./fakes.ts";
import {
  dbTarget,
  type InjectedDeps,
  mockEnabled,
  nowOf,
  resolveDb,
  resolveStore,
  sleepOf,
} from "./deps.ts";
import { retryWithBackoff } from "./retry.ts";
import {
  type Credentials,
  parseCredentials,
  safeError,
} from "./secret_store.ts";
import {
  assertEnvironment,
  BEHAVIOR_VERSION,
  DbGlobalsBaseSchema,
  EnvironmentSchema,
  OP,
  ResourceBaseSchema,
  type RotationContext,
  STAGE,
  TYPE_PREFIX,
  VersionIdSchema,
  withTlsPolicy,
} from "./types.ts";

const GlobalsSchema = withTlsPolicy(DbGlobalsBaseSchema.extend({
  attempts: z.number().int().min(1).max(10).default(3),
  baseDelayMs: z.number().int().min(0).max(60000).default(5000),
  maxDelayMs: z.number().int().min(0).max(300000).default(15000),
  mockFailConnection: z.boolean().default(false).describe(
    "Mock mode only: force failures to demo rollback",
  ),
}));
type Globals = z.infer<typeof GlobalsSchema>;

const ArgsSchema = z.object({
  appName: z.string().min(1).max(128),
  versionId: VersionIdSchema.optional().describe(
    "Version to test; defaults to AWSCURRENT",
  ),
  environment: EnvironmentSchema.optional(),
});
type Args = z.infer<typeof ArgsSchema> & { _deps?: InjectedDeps };

const ConnectionResourceSchema = ResourceBaseSchema.extend({
  appName: z.string(),
  dbHost: z.string(),
  dbName: z.string(),
  versionId: z.string(),
  success: z.boolean(),
  latency: z.number().min(0),
  attempts: z.number().int(),
  delaysMs: z.array(z.number()),
  timestamp: z.string(),
});

type Ctx = RotationContext<Globals>;

function probeWithRetry(args: Args, ctx: Ctx, creds: Credentials) {
  const g = ctx.globalArgs;
  const db = mockEnabled(args._deps) && g.mockFailConnection
    ? createFakeDb({ failProbe: true })
    : resolveDb(args._deps);
  const now = nowOf(args._deps);
  return retryWithBackoff(async () => {
    const start = now();
    await db.probe(dbTarget(g), creds);
    return Math.max(0, now() - start);
  }, {
    attempts: g.attempts,
    baseDelayMs: g.baseDelayMs,
    maxDelayMs: g.maxDelayMs,
    sleep: sleepOf(args._deps),
    onAttemptFailed: (attempt, error, next) =>
      ctx.logger.warning(
        "Connection attempt {attempt}/{total} failed: {error}; next delay {next}ms",
        {
          attempt,
          total: g.attempts,
          error: safeError(error, "probe", [creds.password]).message,
          next,
        },
      ),
  });
}

function recordSuccess(
  args: Args,
  ctx: Ctx,
  versionId: string,
  result: { value: number; attempts: number; delaysMs: readonly number[] },
) {
  const g = ctx.globalArgs;
  const summary = {
    appName: args.appName,
    dbHost: g.dbHost,
    dbName: g.dbName,
    versionId,
  };
  const outcome = { latency: result.value, attempts: result.attempts };
  ctx.logger.info("Connection verified for {appName} in {latency}ms", {
    ...summary,
    ...outcome,
  });
  ctx.onEvent?.({
    type: "rotation.connection.verified",
    ...summary,
    ...outcome,
  });
  return ctx.writeResource("connection", "connection-test", {
    ...summary,
    ...outcome,
    success: true,
    delaysMs: [...result.delaysMs],
    timestamp: new Date().toISOString(),
    usage: recordCall(
      recordCall(emptyUsage(mockEnabled(args._deps)), OP.getValue),
      OP.connect,
      result.attempts,
    ),
    audit: [
      auditEntry("TEST_CONNECTION", "completed", { ...summary, ...outcome }),
    ],
  });
}

async function execute(args: Args, ctx: Ctx) {
  const g = ctx.globalArgs;
  assertEnvironment(args.environment, g.environment);
  const ref = args.versionId
    ? { versionId: args.versionId }
    : { stage: STAGE.current };
  const version = await resolveStore(g, args._deps).getValue(g.secretId, ref);
  const creds = parseCredentials(version.secretString);
  const result = await probeWithRetry(args, ctx, creds);
  if (!result.ok) {
    ctx.onEvent?.({
      type: "rotation.connection.failed",
      attempts: result.attempts,
      versionId: version.versionId,
    });
    throw safeError(
      result.error,
      `connection test failed after ${result.attempts} attempts`,
      [creds.password],
    );
  }
  const handle = await recordSuccess(args, ctx, version.versionId, result);
  return { dataHandles: [handle] };
}

export const behavior = {
  type: `${TYPE_PREFIX}/test-connection`,
  version: BEHAVIOR_VERSION,
  description:
    "Verify the rotated credentials can log in to RDS PostgreSQL (retry + backoff)",
  globalArguments: GlobalsSchema,
  resources: {
    connection: {
      description: "Successful connection test with latency",
      schema: ConnectionResourceSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    test: {
      description:
        "Connect with the new credentials; throws after the last failed attempt",
      arguments: ArgsSchema,
      execute,
    },
  },
};
