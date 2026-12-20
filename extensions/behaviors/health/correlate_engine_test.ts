import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";
import { deriveMetrics, evaluateRules, isFresh } from "./correlate_engine.ts";
import {
  type CorrelationMetrics,
  EVALUATION_ORDER,
  RULES,
  SEVERITY_ESCALATION,
} from "./rules.ts";
import type { DbResult, HttpResult, LogResult } from "./types.ts";
import { emptyUsage } from "../_shared/usage.ts";

const BASE: CorrelationMetrics = {
  httpDown: 0,
  dbDown: false,
  errorRate: 0,
  replicationLag_ms: 0,
};
const m = (o: Partial<CorrelationMetrics>): CorrelationMetrics => ({
  ...BASE,
  ...o,
});

Deno.test("rules mirror specs/health/correlation-rules.json", async () => {
  const spec = JSON.parse(
    await Deno.readTextFile(
      new URL("../../../specs/health/correlation-rules.json", import.meta.url),
    ),
  );
  assertEquals(spec.evaluation_strategy, "first_match");
  assertEquals([...EVALUATION_ORDER], spec.evaluation_order);
  for (const r of spec.rules) {
    const rule = RULES[r.id as keyof typeof RULES];
    assertEquals([rule.severity, rule.reason, rule.condition], [
      r.severity,
      r.reason,
      r.condition,
    ]);
  }
  for (const [sev, esc] of Object.entries(spec.severity_escalation)) {
    const mine = SEVERITY_ESCALATION[sev as keyof typeof SEVERITY_ESCALATION];
    const e = esc as {
      alert_channels: string[];
      notification_frequency_ms: number;
    };
    assertEquals([...mine.alert_channels], e.alert_channels);
    assertEquals(mine.notification_frequency_ms, e.notification_frequency_ms);
  }
});

Deno.test("CRITICAL: httpDown boundary 2 vs 3", () => {
  assertEquals(evaluateRules(m({ httpDown: 3 })).severity, "CRITICAL");
  assertEquals(evaluateRules(m({ httpDown: 4 })).ruleId, "critical_http_down");
  assertEquals(evaluateRules(m({ httpDown: 2 })).severity, "LOW");
});

Deno.test("HIGH: httpDown>=1 with dbDown", () => {
  const r = evaluateRules(m({ httpDown: 1, dbDown: true }));
  assertEquals([r.severity, r.ruleId], ["HIGH", "high_mixed_failure"]);
  assertEquals(
    evaluateRules(m({ httpDown: 2, dbDown: true })).severity,
    "HIGH",
  );
});

Deno.test("HIGH: errorRate boundary 10 vs 10.01", () => {
  assertEquals(
    evaluateRules(m({ httpDown: 1, errorRate: 10.01 })).severity,
    "HIGH",
  );
  assertEquals(
    evaluateRules(m({ httpDown: 1, errorRate: 10 })).severity,
    "LOW",
  );
});

Deno.test("HIGH requires at least one HTTP service down", () => {
  assertEquals(
    evaluateRules(m({ dbDown: true, errorRate: 99 })).severity,
    "LOW",
  );
});

Deno.test("MEDIUM: lag boundary 30000 vs 30001", () => {
  assertEquals(
    evaluateRules(m({ replicationLag_ms: 30001 })).severity,
    "MEDIUM",
  );
  assertEquals(evaluateRules(m({ replicationLag_ms: 30000 })).severity, "LOW");
});

Deno.test("LOW default carries spec reason", () => {
  const r = evaluateRules(BASE);
  assertEquals([r.severity, r.ruleId, r.reason], [
    "LOW",
    "low_default",
    RULES.low_default.reason,
  ]);
});

Deno.test("first_match precedence: CRITICAL beats HIGH beats MEDIUM", () => {
  const all = m({
    httpDown: 3,
    dbDown: true,
    errorRate: 50,
    replicationLag_ms: 99_999,
  });
  assertEquals(evaluateRules(all).severity, "CRITICAL");
  assertEquals(
    evaluateRules(m({ httpDown: 1, dbDown: true, replicationLag_ms: 99_999 }))
      .severity,
    "HIGH",
  );
});

Deno.test("evaluateRules honours a custom order and fails when nothing matches", () => {
  assertEquals(
    evaluateRules(m({ httpDown: 3 }), ["medium_replication_lag", "low_default"])
      .severity,
    "LOW",
  );
  assertThrows(
    () => evaluateRules(BASE, ["critical_http_down"]),
    Error,
    "No correlation rule matched",
  );
});

const usage = emptyUsage(true);
const http = (downs: number): HttpResult => ({
  checkedAt: "2026-12-20T00:00:00.000Z",
  mocked: true,
  services: Array.from({ length: 4 }, (_, i) => ({
    service_name: `s${i}`,
    url: `https://s${i}.local/health`,
    status: i < downs ? "DOWN" : "UP",
    latency_ms: 5,
    statusCode: i < downs ? null : 200,
    error: null,
    timestamp: "2026-12-20T00:00:00.000Z",
  })),
  upCount: 4 - downs,
  downCount: downs,
  usage,
});
const db = (lags: number[], down = false): DbResult => ({
  checkedAt: "2026-12-20T00:00:00.000Z",
  mocked: true,
  databases: lags.map((lag, i) => ({
    db_name: `db${i}`,
    status: down && i === 0 ? "DOWN" : "UP",
    replicationLag_ms: lag,
    role: "replica",
    error: null,
    timestamp: "2026-12-20T00:00:00.000Z",
  })),
  downCount: down ? 1 : 0,
  maxReplicationLag_ms: Math.max(0, ...lags),
  usage,
});
const logs = (rates: number[]): LogResult => ({
  checkedAt: "2026-12-20T00:00:00.000Z",
  mocked: true,
  windowMinutes: 5,
  queriedLogGroups: rates.map((_, i) => `g${i}`),
  skippedLogGroups: [],
  sources: rates.map((r, i) => ({
    source: `g${i}`,
    backend: "CloudWatch",
    totalCount: 100,
    errorCount: r,
    errorRate: r,
  })),
  errorCount: rates.reduce((a, b) => a + b, 0),
  maxErrorRate: Math.max(0, ...rates),
  usage,
});

Deno.test("deriveMetrics computes counts and maxima from the per-item data", () => {
  const out = deriveMetrics({
    http: http(2),
    db: db([100, 31_000], true),
    logs: logs([3, 12.5]),
  });
  assertEquals(out, {
    httpDown: 2,
    dbDown: true,
    errorRate: 12.5,
    replicationLag_ms: 31_000,
  });
});

Deno.test("deriveMetrics treats missing inputs as healthy", () => {
  assertEquals(deriveMetrics({ http: null, db: null, logs: null }), BASE);
});

Deno.test("isFresh compares checkedAt against maxAgeMs", () => {
  const now = Date.parse("2026-12-20T00:10:00.000Z");
  assert(isFresh("2026-12-20T00:05:00.000Z", now, 600_000));
  assertFalse(isFresh("2026-12-19T23:59:59.000Z", now, 600_000));
  assertFalse(isFresh("not-a-date", now, 600_000));
});
