/**
 * Shared schemas and context types for the Scenario 3 health behaviors.
 * The check behaviors write these shapes; correlate reads them back.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";

export const TYPE_PREFIX = "@swamp-club-scenarios/health";
export const BEHAVIOR_VERSION = "2026.12.20.1";

/** Data instance names. Each spec has its own name (see api.md "Instance names across specs"). */
export const INSTANCE = {
  http: "http",
  database: "database",
  logs: "logs",
  correlation: "correlation",
  lastAlert: "last-alert",
} as const;

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const StatusSchema = z.enum(["UP", "DOWN"]);
export type Status = z.infer<typeof StatusSchema>;

/** Deterministic fixture sets used when SWAMP_MOCK is not "false". */
export const MOCK_SCENARIOS = [
  "healthy",
  "lagging",
  "degraded",
  "outage",
] as const;
export const MockScenarioSchema = z.enum(MOCK_SCENARIOS).default("healthy")
  .describe(
    "Fixture set used in mock mode: healthy=LOW, lagging=MEDIUM, degraded=HIGH, outage=CRITICAL",
  );
export type MockScenario = z.infer<typeof MockScenarioSchema>;

const Timestamp = z.string().min(1);

export const HttpCheckSchema = z.object({
  service_name: z.string(),
  url: z.string(),
  status: StatusSchema,
  latency_ms: z.number().int().nonnegative(),
  statusCode: z.number().int().nullable(),
  error: z.string().nullable(),
  timestamp: Timestamp,
});
export type HttpCheck = z.infer<typeof HttpCheckSchema>;

export const HttpResultSchema = z.object({
  checkedAt: Timestamp,
  mocked: z.boolean(),
  services: z.array(HttpCheckSchema),
  upCount: z.number().int().nonnegative(),
  downCount: z.number().int().nonnegative(),
  usage: UsageSchema,
});
export type HttpResult = z.infer<typeof HttpResultSchema>;

export const DbCheckSchema = z.object({
  db_name: z.string(),
  status: StatusSchema,
  replicationLag_ms: z.number().int().nonnegative(),
  role: z.enum(["primary", "replica", "unknown"]),
  error: z.string().nullable(),
  timestamp: Timestamp,
});
export type DbCheck = z.infer<typeof DbCheckSchema>;

export const DbResultSchema = z.object({
  checkedAt: Timestamp,
  mocked: z.boolean(),
  databases: z.array(DbCheckSchema),
  downCount: z.number().int().nonnegative(),
  maxReplicationLag_ms: z.number().int().nonnegative(),
  usage: UsageSchema,
});
export type DbResult = z.infer<typeof DbResultSchema>;

export const LogSourceSchema = z.object({
  source: z.string(),
  backend: z.enum(["CloudWatch", "Loki"]),
  totalCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  errorRate: z.number().min(0).max(100),
});
export type LogSource = z.infer<typeof LogSourceSchema>;

export const LogResultSchema = z.object({
  checkedAt: Timestamp,
  mocked: z.boolean(),
  windowMinutes: z.number().int().positive(),
  queriedLogGroups: z.array(z.string()),
  skippedLogGroups: z.array(z.string()),
  sources: z.array(LogSourceSchema),
  errorCount: z.number().int().nonnegative(),
  maxErrorRate: z.number().min(0).max(100),
  usage: UsageSchema,
});
export type LogResult = z.infer<typeof LogResultSchema>;

/** Minimal logger shape; matches LogTape and the swamp-testing logger. */
export interface HealthLogger {
  info(message: string, ...args: unknown[]): void;
  warning(message: string, ...args: unknown[]): void;
}

export type WriteResourceFn = (
  specName: string,
  name: string,
  data: Record<string, unknown>,
) => Promise<{ name: string }>;

export interface DataRecordLike {
  readonly name: string;
  readonly specName?: string;
  readonly attributes: Record<string, unknown>;
}

export type ReadModelDataFn = (
  modelName: string,
  specName?: string,
) => Promise<DataRecordLike[]>;

/** Runs `fn` over `items` with at most `limit` in flight; preserves order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const chunks = Array.from(
    { length: Math.ceil(items.length / limit) },
    (_, i) => items.slice(i * limit, i * limit + limit),
  );
  const results: R[][] = [];
  for (const [ci, chunk] of chunks.entries()) {
    results.push(
      await Promise.all(chunk.map((item, j) => fn(item, ci * limit + j))),
    );
  }
  return results.flat();
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
