/**
 * Deterministic mock fixtures. Each scenario drives correlate to one severity:
 *   healthy -> LOW, lagging -> MEDIUM, degraded -> HIGH, outage -> CRITICAL.
 * No randomness, no clock reads beyond the timestamp passed in.
 */
import type { DbCheck, HttpCheck, LogSource, MockScenario } from "./types.ts";

export const MOCK_LAG_MS = { healthy: 120, lagging: 45_000 } as const;
export const MOCK_BYTES_PER_LOG_GROUP = 1_048_576;
const MOCK_TOTAL_EVENTS = 1_000;

export function mockHttpChecks(
  services: readonly { service_name: string; url: string }[],
  scenario: MockScenario,
  timestamp: string,
): HttpCheck[] {
  return services.map((s, i) => {
    const down = scenario === "outage" || (scenario === "degraded" && i === 0);
    return {
      service_name: s.service_name,
      url: s.url,
      status: down ? "DOWN" : "UP",
      latency_ms: down ? 5_000 : 20 + ((i * 37) % 80),
      statusCode: down ? null : 200,
      error: down ? "TimeoutError: mock timeout" : null,
      timestamp,
    };
  });
}

export function mockDbChecks(
  databases: readonly { db_name: string; role: "primary" | "replica" }[],
  scenario: MockScenario,
  timestamp: string,
): DbCheck[] {
  return databases.map((d, i) => {
    const down = (scenario === "outage" || scenario === "degraded") && i === 0;
    const lag = scenario === "lagging"
      ? MOCK_LAG_MS.lagging
      : MOCK_LAG_MS.healthy;
    return {
      db_name: d.db_name,
      status: down ? "DOWN" : "UP",
      replicationLag_ms: down || d.role === "primary" ? 0 : lag,
      role: d.role,
      error: down ? "Error: mock connection refused" : null,
      timestamp,
    };
  });
}

const MOCK_ERRORS: Readonly<Record<MockScenario, number>> = {
  healthy: 5,
  lagging: 5,
  degraded: 125,
  outage: 400,
};

export function mockLogSources(
  logGroups: readonly string[],
  scenario: MockScenario,
): LogSource[] {
  return logGroups.map((group, i) => {
    const errors = i === 0 ? MOCK_ERRORS[scenario] : MOCK_ERRORS.healthy;
    return {
      source: group,
      backend: "CloudWatch",
      totalCount: MOCK_TOTAL_EVENTS,
      errorCount: errors,
      errorRate: (errors / MOCK_TOTAL_EVENTS) * 100,
    };
  });
}
