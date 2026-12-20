/**
 * @swamp-club-scenarios/health/check-logs
 * Error count / error rate per log group from CloudWatch Logs Insights over
 * the last N (<=5) minutes. This is the scenario's main cost driver, so the
 * window, number of log groups and result limit are all capped by globalArgs,
 * and statistics.bytesScanned is reported in `usage` for cost-guard.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import {
  emptyUsage,
  recordBytes,
  recordCall,
  type Usage,
  UsageSchema,
} from "../_shared/usage.ts";
import { createCloudWatchInsightsClient } from "./cloudwatch_client.ts";
import { MOCK_BYTES_PER_LOG_GROUP, mockLogSources } from "./fixtures.ts";
import {
  buildQueryString,
  type LogsInsightsClient,
  LogsQueryError,
  runInsightsQuery,
} from "./logs_query.ts";
import {
  BEHAVIOR_VERSION,
  type HealthLogger,
  INSTANCE,
  type LogResult,
  LogResultSchema,
  type LogSource,
  MockScenarioSchema,
  TYPE_PREFIX,
  type WriteResourceFn,
} from "./types.ts";

export const MAX_LOOKBACK_MINUTES = 5;
const FAILURE_INSTANCE = "logs-failure";

/**
 * Written (to a separate spec, so correlate never mistakes it for a healthy
 * result) when the query fails, so cost-guard still meters the bytes scanned.
 */
export const LogsFailureSchema = z.object({
  checkedAt: z.string(),
  queryId: z.string(),
  status: z.string().nullable(),
  error: z.string(),
  usage: UsageSchema,
});

export const CheckLogsGlobalArgsSchema = z.object({
  region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/).default("us-east-1"),
  source: z.enum(["CloudWatch", "Loki"]).default("CloudWatch")
    .describe("Loki is fixture-only (mock mode)"),
  logGroups: z.array(z.string().min(1).max(512)).min(1).max(50),
  maxLogGroups: z.number().int().min(1).max(10).default(5)
    .describe("Only the first N logGroups are queried (cost cap)"),
  lookbackMinutes: z.number().int().min(1).max(MAX_LOOKBACK_MINUTES).default(
    MAX_LOOKBACK_MINUTES,
  ),
  queryLimit: z.number().int().min(1).max(10_000).default(100),
  errorPattern: z.string().min(1).max(64).regex(
    /^[^"\\|]+$/,
    "errorPattern must not contain quotes, backslashes or pipes",
  )
    .default("ERROR"),
  pollIntervalMs: z.number().int().min(0).max(10_000).default(1_000),
  maxPolls: z.number().int().min(1).max(60).default(30),
  mockScenario: MockScenarioSchema,
});
type GlobalArgs = z.infer<typeof CheckLogsGlobalArgsSchema>;

export interface LogsDeps {
  readonly clientFactory: (region: string) => LogsInsightsClient;
  readonly now: () => Date;
  readonly mock: () => boolean;
  readonly sleep: (ms: number) => Promise<void>;
}

const DEFAULT_DEPS: LogsDeps = {
  clientFactory: createCloudWatchInsightsClient,
  now: () => new Date(),
  mock: () => isMockMode(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

interface Collected {
  readonly sources: LogSource[];
  readonly usage: Usage;
}

function collectMock(groups: readonly string[], g: GlobalArgs): Collected {
  const usage = recordBytes(
    recordCall(
      recordCall(emptyUsage(true), "logs:StartQuery"),
      "logs:GetQueryResults",
    ),
    MOCK_BYTES_PER_LOG_GROUP * groups.length,
  );
  return { sources: mockLogSources(groups, g.mockScenario), usage };
}

function collectReal(
  groups: readonly string[],
  g: GlobalArgs,
  deps: LogsDeps,
  nowMs: number,
  logger: HealthLogger,
): Promise<Collected> {
  if (g.source !== "CloudWatch") {
    throw new Error(
      `Log source ${g.source} is fixture-only; set SWAMP_MOCK to use Loki fixtures`,
    );
  }
  const endTime = Math.floor(nowMs / 1000);
  return runInsightsQuery(
    deps.clientFactory(g.region),
    {
      logGroupNames: groups,
      startTime: endTime - g.lookbackMinutes * 60,
      endTime,
      queryString: buildQueryString(g.errorPattern, g.queryLimit),
      limit: g.queryLimit,
    },
    {
      pollIntervalMs: g.pollIntervalMs,
      maxPolls: g.maxPolls,
      sleep: deps.sleep,
      onStopError: (err, queryId) =>
        logger.warning("StopQuery {queryId} failed: {error}", {
          queryId,
          error: err instanceof Error ? err.message : String(err),
        }),
    },
    emptyUsage(false),
  );
}

async function runCheck(
  g: GlobalArgs,
  deps: LogsDeps,
  now: Date,
  logger: HealthLogger,
): Promise<LogResult> {
  const mocked = deps.mock();
  const queried = g.logGroups.slice(0, g.maxLogGroups);
  const { sources, usage } = mocked
    ? collectMock(queried, g)
    : await collectReal(queried, g, deps, now.getTime(), logger);
  return {
    checkedAt: now.toISOString(),
    mocked,
    windowMinutes: g.lookbackMinutes,
    queriedLogGroups: queried,
    skippedLogGroups: g.logGroups.slice(g.maxLogGroups),
    sources,
    errorCount: sources.reduce((n, s) => n + s.errorCount, 0),
    maxErrorRate: Math.max(0, ...sources.map((s) => s.errorRate)),
    usage,
  };
}

interface CheckContext {
  globalArgs: GlobalArgs;
  logger: HealthLogger;
  writeResource: WriteResourceFn;
}

/** Records a failed query's partial usage for cost-guard, then rethrows it. */
async function recordFailure(
  err: unknown,
  now: Date,
  context: CheckContext,
): Promise<never> {
  if (err instanceof LogsQueryError) {
    context.logger.warning(
      "Logs query {queryId} failed after {bytes} bytes scanned: {error}",
      {
        queryId: err.queryId,
        bytes: err.usage.bytesScanned,
        error: err.message,
      },
    );
    await context.writeResource("failure", FAILURE_INSTANCE, {
      checkedAt: now.toISOString(),
      queryId: err.queryId,
      status: err.status,
      error: err.message,
      usage: err.usage,
    });
  }
  throw err;
}

export function createCheckLogsBehavior(overrides: Partial<LogsDeps> = {}) {
  const deps: LogsDeps = { ...DEFAULT_DEPS, ...overrides };
  return {
    type: `${TYPE_PREFIX}/check-logs`,
    version: BEHAVIOR_VERSION,
    globalArguments: CheckLogsGlobalArgsSchema,
    resources: {
      result: {
        description:
          "errorCount / errorRate per log group over the last <=5 minutes, with usage.bytesScanned",
        schema: LogResultSchema,
        lifetime: "7d",
        garbageCollection: 50,
      },
      failure: {
        description:
          "Last failed Logs Insights query with the usage (bytesScanned) it still incurred",
        schema: LogsFailureSchema,
        lifetime: "7d",
        garbageCollection: 50,
      },
    },
    methods: {
      check: {
        description:
          "Run one bounded Logs Insights query across the capped log groups",
        arguments: z.object({}),
        execute: async (
          _args: Record<string, never>,
          context: CheckContext,
        ) => {
          const now = deps.now();
          const result = await runCheck(
            context.globalArgs,
            deps,
            now,
            context.logger,
          ).catch((err) => recordFailure(err, now, context));
          if (result.skippedLogGroups.length > 0) {
            context.logger.warning(
              "Skipped {count} log groups over maxLogGroups",
              { count: result.skippedLogGroups.length },
            );
          }
          context.logger.info(
            "Logs: max error rate {rate}%, {bytes} bytes scanned (mocked={mocked})",
            {
              rate: result.maxErrorRate,
              bytes: result.usage.bytesScanned,
              mocked: result.mocked,
            },
          );
          const handle = await context.writeResource(
            "result",
            INSTANCE.logs,
            result,
          );
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

export const behavior = createCheckLogsBehavior();
