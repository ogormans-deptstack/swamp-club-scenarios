/**
 * Pure correlation engine: derive metrics from check results, then apply the
 * rules first-match in evaluation order. No I/O, no eval of condition strings.
 */
import {
  type CorrelationMetrics,
  EVALUATION_ORDER,
  type RuleId,
  RULES,
} from "./rules.ts";
import type { DbResult, HttpResult, LogResult, Severity } from "./types.ts";

export interface CheckInputs {
  readonly http: HttpResult | null;
  readonly db: DbResult | null;
  readonly logs: LogResult | null;
}

export interface Verdict {
  readonly severity: Severity;
  readonly reason: string;
  readonly ruleId: RuleId;
}

export function deriveMetrics(inputs: CheckInputs): CorrelationMetrics {
  const services = inputs.http?.services ?? [];
  const databases = inputs.db?.databases ?? [];
  const sources = inputs.logs?.sources ?? [];
  return {
    httpDown: services.filter((s) => s.status === "DOWN").length,
    dbDown: databases.some((d) => d.status === "DOWN"),
    errorRate: Math.max(0, ...sources.map((s) => s.errorRate)),
    replicationLag_ms: Math.max(
      0,
      ...databases.map((d) => d.replicationLag_ms),
    ),
  };
}

export function evaluateRules(
  metrics: CorrelationMetrics,
  order: readonly RuleId[] = EVALUATION_ORDER,
): Verdict {
  const rule = order.map((id) => RULES[id]).find((r) => r.matches(metrics));
  if (!rule) {
    throw new Error(`No correlation rule matched (order: ${order.join(", ")})`);
  }
  return { severity: rule.severity, reason: rule.reason, ruleId: rule.id };
}

export function isFresh(
  checkedAt: string,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  const t = Date.parse(checkedAt);
  return Number.isFinite(t) && nowMs - t <= maxAgeMs;
}
