/**
 * CloudWatch Logs Insights query runner over an injectable client.
 * Cost controls: bounded time window, bounded log groups, hard `limit`,
 * bounded polling, and StopQuery whenever polling ends before the query does.
 * Failures carry the usage already incurred (LogsQueryError.usage).
 */
import { recordBytes, recordCall, type Usage } from "../_shared/usage.ts";
import type { LogSource } from "./types.ts";

export interface InsightsQuery {
  readonly logGroupNames: readonly string[];
  readonly startTime: number; // epoch seconds
  readonly endTime: number; // epoch seconds
  readonly queryString: string;
  readonly limit: number;
}

export interface InsightsResults {
  readonly status: string;
  readonly rows: readonly Readonly<Record<string, string>>[];
  readonly bytesScanned: number;
}

export interface LogsInsightsClient {
  startQuery(q: InsightsQuery): Promise<string>;
  getQueryResults(queryId: string): Promise<InsightsResults>;
  stopQuery(queryId: string): Promise<void>;
}

export interface PollOptions {
  readonly pollIntervalMs: number;
  readonly maxPolls: number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Called when StopQuery fails; defaults to console.warn. Never rethrows. */
  readonly onStopError?: (err: unknown, queryId: string) => void;
}

export interface QueryOutcome {
  readonly sources: LogSource[];
  readonly usage: Usage;
}

const TERMINAL_FAILURES = new Set([
  "Failed",
  "Cancelled",
  "Timeout",
  "Unknown",
]);

export function buildQueryString(errorPattern: string, limit: number): string {
  return [
    `fields strcontains(@message, "${errorPattern}") as isError`,
    "stats count(*) as total, sum(isError) as errors by @log",
    `limit ${limit}`,
  ].join(" | ");
}

/** "123456789012:/aws/lambda/x" -> "/aws/lambda/x" */
export function logGroupFromLogField(value: string): string {
  const i = value.indexOf(":");
  return i >= 0 && /^\d+$/.test(value.slice(0, i)) ? value.slice(i + 1) : value;
}

export function rowsToSources(rows: InsightsResults["rows"]): LogSource[] {
  return rows.map((row) => {
    const total = Math.max(0, Math.trunc(Number(row.total ?? 0)) || 0);
    const errors = Math.min(
      total,
      Math.max(0, Math.trunc(Number(row.errors ?? 0)) || 0),
    );
    return {
      source: logGroupFromLogField(row["@log"] ?? "unknown"),
      backend: "CloudWatch",
      totalCount: total,
      errorCount: errors,
      errorRate: total === 0 ? 0 : Math.round((errors / total) * 10_000) / 100,
    };
  });
}

/** Query failure carrying the usage (calls + last bytesScanned seen) it already incurred. */
export class LogsQueryError extends Error {
  override readonly name = "LogsQueryError";
  constructor(
    message: string,
    readonly usage: Usage,
    readonly queryId: string,
    readonly status: string | null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

interface PollState {
  readonly usage: Usage;
  readonly bytesScanned: number;
  readonly status: string | null;
}

const usageOf = (s: PollState): Usage =>
  recordBytes(s.usage, Math.round(s.bytesScanned));

/** True once the service reports the query finished (no StopQuery needed). */
const hasEnded = (status: string | null): boolean =>
  status === "Complete" || (status !== null && TERMINAL_FAILURES.has(status));

async function fetchResults(
  client: LogsInsightsClient,
  queryId: string,
  poll: PollOptions,
  state: PollState,
): Promise<InsightsResults> {
  try {
    await poll.sleep(poll.pollIntervalMs);
    return await client.getQueryResults(queryId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LogsQueryError(
      `Logs Insights query ${queryId} polling failed: ${msg}`,
      usageOf(state),
      queryId,
      state.status,
      { cause: err },
    );
  }
}

async function pollUntilDone(
  client: LogsInsightsClient,
  queryId: string,
  poll: PollOptions,
  state: PollState,
  attempt: number,
): Promise<QueryOutcome> {
  if (attempt >= poll.maxPolls) {
    throw new LogsQueryError(
      `Logs Insights query ${queryId} not complete after ${poll.maxPolls} polls; stopped to cap cost (bytesScanned=${state.bytesScanned})`,
      usageOf(state),
      queryId,
      state.status,
    );
  }
  const res = await fetchResults(client, queryId, poll, state);
  const next: PollState = {
    usage: recordCall(state.usage, "logs:GetQueryResults"),
    bytesScanned: res.bytesScanned,
    status: res.status,
  };
  if (res.status === "Complete") {
    return { sources: rowsToSources(res.rows), usage: usageOf(next) };
  }
  if (TERMINAL_FAILURES.has(res.status)) {
    throw new LogsQueryError(
      `Logs Insights query ${queryId} ended with status ${res.status} (bytesScanned=${res.bytesScanned})`,
      usageOf(next),
      queryId,
      res.status,
    );
  }
  return pollUntilDone(client, queryId, poll, next, attempt + 1);
}

async function stopQuietly(
  client: LogsInsightsClient,
  queryId: string,
  onStopError: PollOptions["onStopError"],
): Promise<void> {
  try {
    await client.stopQuery(queryId);
  } catch (err) {
    (onStopError ?? defaultStopErrorLog)(err, queryId);
  }
}

const defaultStopErrorLog = (err: unknown, queryId: string): void =>
  console.warn(`StopQuery ${queryId} failed (query may keep billing):`, err);

/**
 * Starts the query and polls it. Any failure is a LogsQueryError carrying the
 * usage incurred so far; a query that has not ended is stopped (StopQuery
 * errors are reported via onStopError and never mask the original failure).
 */
export async function runInsightsQuery(
  client: LogsInsightsClient,
  query: InsightsQuery,
  poll: PollOptions,
  usage: Usage,
): Promise<QueryOutcome> {
  const queryId = await client.startQuery(query);
  const started: PollState = {
    usage: recordCall(usage, "logs:StartQuery"),
    bytesScanned: 0,
    status: null,
  };
  try {
    return await pollUntilDone(client, queryId, poll, started, 0);
  } catch (err) {
    const status = err instanceof LogsQueryError ? err.status : null;
    if (!hasEnded(status)) {
      await stopQuietly(client, queryId, poll.onStopError);
    }
    throw err;
  }
}
