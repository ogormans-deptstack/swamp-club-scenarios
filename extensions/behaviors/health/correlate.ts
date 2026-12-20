/**
 * @swamp-club-scenarios/health/correlate
 * Reads the latest check-http / check-database / check-logs results via
 * context.readModelData, applies correlation-rules.json (first_match), and
 * writes one `correlation` resource with severity + reason.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage, UsageSchema } from "../_shared/usage.ts";
import { deriveMetrics, evaluateRules, isFresh } from "./correlate_engine.ts";
import { THRESHOLDS } from "./rules.ts";
import {
  BEHAVIOR_VERSION,
  type DataRecordLike,
  type DbResult,
  DbResultSchema,
  type HealthLogger,
  type HttpResult,
  HttpResultSchema,
  INSTANCE,
  type LogResult,
  LogResultSchema,
  type ReadModelDataFn,
  SeveritySchema,
  TYPE_PREFIX,
  type WriteResourceFn,
} from "./types.ts";

export const CorrelateGlobalArgsSchema = z.object({
  httpBehavior: z.string().min(1).default("health-http"),
  dbBehavior: z.string().min(1).default("health-db"),
  logsBehavior: z.string().min(1).default("health-logs"),
  maxAgeMs: z.number().int().min(60_000).max(86_400_000).default(900_000)
    .describe(
      "Check results older than this are ignored (a skipped step must not reuse an old run)",
    ),
});
type GlobalArgs = z.infer<typeof CorrelateGlobalArgsSchema>;

const EvaluateArgsSchema = z.object({
  includeLogs: z.boolean().default(true).describe(
    "false when cost-guard throttled and check-logs was skipped",
  ),
});

const InputStatusSchema = z.enum(["fresh", "stale", "missing", "excluded"]);
type InputStatus = z.infer<typeof InputStatusSchema>;

export const CorrelationSchema = z.object({
  severity: SeveritySchema,
  reason: z.string().min(1),
  ruleId: z.string(),
  metrics: z.object({
    httpDown: z.number().int().nonnegative(),
    dbDown: z.boolean(),
    errorRate: z.number().min(0),
    replicationLag_ms: z.number().int().nonnegative(),
  }),
  inputs: z.object({
    http: InputStatusSchema,
    database: InputStatusSchema,
    logs: InputStatusSchema,
  }),
  details: z.object({
    downServices: z.array(z.string()),
    downDatabases: z.array(z.string()),
    laggingDatabases: z.array(z.string()),
    noisyLogSources: z.array(z.string()),
  }),
  evaluatedAt: z.string(),
  usage: UsageSchema,
});
export type Correlation = z.infer<typeof CorrelationSchema>;

export interface CorrelateDeps {
  readonly now: () => Date;
  readonly mock: () => boolean;
}

interface Loaded<T> {
  readonly value: T | null;
  readonly status: InputStatus;
}

async function load<T extends { checkedAt: string }>(
  read: ReadModelDataFn,
  behaviorName: string,
  instance: string,
  schema: z.ZodType<T>,
  freshness: { nowMs: number; maxAgeMs: number },
): Promise<Loaded<T>> {
  const records: DataRecordLike[] = await read(behaviorName, "result");
  const parsed = records
    .filter((r) => r.name === instance)
    .map((r) => schema.safeParse(r.attributes))
    .flatMap((p) => (p.success ? [p.data] : []))
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt));
  const latest = parsed[0];
  if (!latest) return { value: null, status: "missing" };
  return isFresh(latest.checkedAt, freshness.nowMs, freshness.maxAgeMs)
    ? { value: latest, status: "fresh" }
    : { value: null, status: "stale" };
}

function buildDetails(
  http: HttpResult | null,
  db: DbResult | null,
  logs: LogResult | null,
): Correlation["details"] {
  return {
    downServices: (http?.services ?? []).filter((s) => s.status === "DOWN").map(
      (s) => s.service_name,
    ),
    downDatabases: (db?.databases ?? []).filter((d) => d.status === "DOWN").map(
      (d) => d.db_name,
    ),
    laggingDatabases: (db?.databases ?? [])
      .filter((d) => d.replicationLag_ms > THRESHOLDS.mediumReplicationLagMs)
      .map((d) => d.db_name),
    noisyLogSources: (logs?.sources ?? [])
      .filter((s) => s.errorRate > THRESHOLDS.highErrorRatePercent).map((s) =>
        s.source
      ),
  };
}

async function correlate(
  g: GlobalArgs,
  includeLogs: boolean,
  read: ReadModelDataFn,
  deps: CorrelateDeps,
): Promise<Correlation> {
  const now = deps.now();
  const freshness = { nowMs: now.getTime(), maxAgeMs: g.maxAgeMs };
  const http = await load(
    read,
    g.httpBehavior,
    INSTANCE.http,
    HttpResultSchema,
    freshness,
  );
  const db = await load(
    read,
    g.dbBehavior,
    INSTANCE.database,
    DbResultSchema,
    freshness,
  );
  const logs: Loaded<LogResult> = includeLogs
    ? await load(
      read,
      g.logsBehavior,
      INSTANCE.logs,
      LogResultSchema,
      freshness,
    )
    : { value: null, status: "excluded" };
  if (!http.value && !db.value) {
    throw new Error(
      `No fresh HTTP or database check data (http=${http.status}, database=${db.status}); refusing to report LOW`,
    );
  }
  const metrics = deriveMetrics({
    http: http.value,
    db: db.value,
    logs: logs.value,
  });
  return {
    ...evaluateRules(metrics),
    metrics,
    inputs: { http: http.status, database: db.status, logs: logs.status },
    details: buildDetails(http.value, db.value, logs.value),
    evaluatedAt: now.toISOString(),
    usage: emptyUsage(deps.mock()),
  };
}

export function createCorrelateBehavior(
  overrides: Partial<CorrelateDeps> = {},
) {
  const deps: CorrelateDeps = {
    now: () => new Date(),
    mock: () => isMockMode(),
    ...overrides,
  };
  return {
    type: `${TYPE_PREFIX}/correlate`,
    version: BEHAVIOR_VERSION,
    globalArguments: CorrelateGlobalArgsSchema,
    resources: {
      correlation: {
        description:
          "Overall severity (CRITICAL/HIGH/MEDIUM/LOW) and reason from the correlation rules",
        schema: CorrelationSchema,
        lifetime: "30d",
        garbageCollection: 100,
      },
    },
    methods: {
      evaluate: {
        description:
          "Apply correlation-rules.json (first_match) to the latest fresh check results",
        arguments: EvaluateArgsSchema,
        execute: async (
          args: z.infer<typeof EvaluateArgsSchema>,
          context: {
            globalArgs: GlobalArgs;
            logger: HealthLogger;
            writeResource: WriteResourceFn;
            readModelData: ReadModelDataFn;
          },
        ) => {
          const result = await correlate(
            context.globalArgs,
            args.includeLogs ?? true,
            context.readModelData,
            deps,
          );
          context.logger.info("Severity {severity} via {rule}", {
            severity: result.severity,
            rule: result.ruleId,
          });
          const handle = await context.writeResource(
            "correlation",
            INSTANCE.correlation,
            result,
          );
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

export const behavior = createCorrelateBehavior();
