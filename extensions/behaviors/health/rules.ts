/**
 * Typed mirror of specs/health/correlation-rules.json.
 *
 * The spec's `condition` strings are documentation only: each rule here is a
 * typed predicate over CorrelationMetrics, never an eval of that text.
 * rules_test.ts asserts this file stays in step with the JSON contract.
 */
import type { Severity } from "./types.ts";

export interface CorrelationMetrics {
  /** Count of HTTP services with status DOWN. */
  readonly httpDown: number;
  /** True if any database is DOWN. */
  readonly dbDown: boolean;
  /** Maximum errorRate (percent) across log sources. */
  readonly errorRate: number;
  /** Maximum replication lag (ms) across databases. */
  readonly replicationLag_ms: number;
}

export const THRESHOLDS = {
  criticalHttpDown: 3,
  highHttpDown: 1,
  highErrorRatePercent: 10,
  mediumReplicationLagMs: 30_000,
} as const;

export type RuleId =
  | "critical_http_down"
  | "high_mixed_failure"
  | "medium_replication_lag"
  | "low_default";

export interface CorrelationRule {
  readonly id: RuleId;
  readonly name: string;
  readonly condition: string;
  readonly severity: Severity;
  readonly reason: string;
  readonly matches: (m: CorrelationMetrics) => boolean;
}

export const RULES: Readonly<Record<RuleId, CorrelationRule>> = {
  critical_http_down: {
    id: "critical_http_down",
    name: "Multiple HTTP Services Down",
    condition: "httpDown >= 3",
    severity: "CRITICAL",
    reason:
      "3 or more HTTP services are down - critical service availability issue",
    matches: (m) => m.httpDown >= THRESHOLDS.criticalHttpDown,
  },
  high_mixed_failure: {
    id: "high_mixed_failure",
    name: "HTTP and Database/Log Failures",
    condition: "httpDown >= 1 AND (dbDown = true OR errorRate > 10)",
    severity: "HIGH",
    reason:
      "HTTP service down and either database unavailable or error rate exceeds 10%",
    matches: (m) =>
      m.httpDown >= THRESHOLDS.highHttpDown &&
      (m.dbDown || m.errorRate > THRESHOLDS.highErrorRatePercent),
  },
  medium_replication_lag: {
    id: "medium_replication_lag",
    name: "Database Replication Lag",
    condition: "replicationLag_ms > 30000",
    severity: "MEDIUM",
    reason:
      "Database replication lag exceeds 30 seconds - potential data consistency issue",
    matches: (m) => m.replicationLag_ms > THRESHOLDS.mediumReplicationLagMs,
  },
  low_default: {
    id: "low_default",
    name: "Healthy or Minor Issues",
    condition: "none of above",
    severity: "LOW",
    reason: "All systems operational or only minor issues detected",
    matches: () => true,
  },
};

export const EVALUATION_ORDER: readonly RuleId[] = [
  "critical_http_down",
  "high_mixed_failure",
  "medium_replication_lag",
  "low_default",
];

export const ALERT_CHANNELS = ["pagerduty", "slack", "email", "sms"] as const;
export type AlertChannel = typeof ALERT_CHANNELS[number];

export interface Escalation {
  readonly alert_channels: readonly AlertChannel[];
  readonly notification_frequency_ms: number;
}

export const SEVERITY_ESCALATION: Readonly<Record<Severity, Escalation>> = {
  CRITICAL: {
    alert_channels: ["pagerduty", "slack", "email", "sms"],
    notification_frequency_ms: 300_000,
  },
  HIGH: {
    alert_channels: ["pagerduty", "slack", "email"],
    notification_frequency_ms: 600_000,
  },
  MEDIUM: {
    alert_channels: ["slack", "email"],
    notification_frequency_ms: 1_800_000,
  },
  LOW: { alert_channels: ["email"], notification_frequency_ms: 3_600_000 },
};

/** Higher number = more severe. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};
