/** Merge FinOps sources into one prioritised, Slack-ready summary. Pure. */
import type { ReportConfig } from "./config.ts";
import type {
  Anomaly,
  ComputeOptimizerSummary,
  CostDriver,
  FinOpsFinding,
  Recommendation,
} from "./finops_types.ts";

export type Severity = "high" | "medium" | "low";
export type ItemKind = "anomaly" | "finding" | "savings";
export type SourceName =
  | "finops-agent"
  | "anomaly-detection"
  | "cost-optimization-hub"
  | "compute-optimizer"
  | "cost-explorer";

export interface FinOpsItem {
  readonly source: SourceName;
  readonly kind: ItemKind;
  readonly id: string;
  readonly title: string;
  readonly impactUsd: number;
  readonly severity: Severity;
}

export interface SectionStatus {
  readonly source: SourceName;
  readonly status: "ok" | "error" | "unavailable" | "stale";
  readonly count: number;
  readonly error?: string;
}

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
const KIND_RANK: Record<ItemKind, number> = {
  anomaly: 0,
  finding: 1,
  savings: 2,
};

export function severityFor(impactUsd: number, cfg: ReportConfig): Severity {
  if (impactUsd >= cfg.highImpactUsd) return "high";
  return impactUsd >= cfg.mediumImpactUsd ? "medium" : "low";
}

export function itemsFromAnomalies(
  list: readonly Anomaly[],
  cfg: ReportConfig,
): FinOpsItem[] {
  return list.map((a) => ({
    source: "anomaly-detection",
    kind: "anomaly",
    id: a.id,
    title:
      `Cost anomaly: ${a.service ?? "unknown service"}${
        a.region ? ` (${a.region})` : ""
      }` +
      `${a.usageType ? ` ${a.usageType}` : ""} since ${a.startDate}`,
    impactUsd: a.totalImpactUsd,
    severity: severityFor(a.totalImpactUsd, cfg),
  }));
}

export function itemsFromFindings(
  list: readonly FinOpsFinding[],
  cfg: ReportConfig,
): FinOpsItem[] {
  return list.map((f) => ({
    source: "finops-agent",
    kind: f.kind === "recommendation" ? "savings" : "finding",
    id: f.id,
    title: `${f.title}: ${f.summary}`,
    impactUsd: f.impactUsd ?? 0,
    severity: severityFor(f.impactUsd ?? 0, cfg),
  }));
}

export function itemsFromRecommendations(
  list: readonly Recommendation[],
  cfg: ReportConfig,
): FinOpsItem[] {
  return list.map((r) => ({
    source: "cost-optimization-hub",
    kind: "savings",
    id: r.id,
    title: `${r.actionType} ${r.resourceType ?? "resource"} ${r.resourceId}` +
      `${r.effort ? ` (effort ${r.effort})` : ""}: save ~$${
        r.estimatedMonthlySavingsUsd.toFixed(2)
      }/mo`,
    impactUsd: r.estimatedMonthlySavingsUsd,
    severity: severityFor(r.estimatedMonthlySavingsUsd, cfg),
  }));
}

export function itemsFromComputeSummaries(
  list: readonly ComputeOptimizerSummary[],
  cfg: ReportConfig,
): FinOpsItem[] {
  return list.filter((s) => s.estimatedMonthlySavingsUsd > 0).map((s) => ({
    source: "compute-optimizer",
    kind: "savings",
    id: `compute-optimizer-${s.resourceType}`,
    title: `Compute Optimizer ${s.resourceType}: ${
      Object.entries(s.findings).map(([k, v]) => `${k}=${v}`).join(", ")
    }; save ~$${s.estimatedMonthlySavingsUsd.toFixed(2)}/mo`,
    impactUsd: s.estimatedMonthlySavingsUsd,
    severity: severityFor(s.estimatedMonthlySavingsUsd, cfg),
  }));
}

/** Severity first, then active spend (anomalies/findings) before savings, then impact. */
export function prioritize(
  items: readonly FinOpsItem[],
  topN: number,
): FinOpsItem[] {
  return [...items].sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
    b.impactUsd - a.impactUsd
  ).slice(0, topN);
}

export interface FinOpsSummary {
  readonly generatedAt: string;
  readonly items: readonly FinOpsItem[];
  readonly totalItems: number;
  readonly costDrivers: readonly CostDriver[];
  readonly sections: readonly SectionStatus[];
  readonly mocked: boolean;
}

const ICON: Record<Severity, string> = {
  high: ":red_circle:",
  medium: ":large_orange_circle:",
  low: ":white_circle:",
};

export function formatSummary(s: FinOpsSummary): string {
  // Report data is account-wide (shared account); cost-guard budgets judge
  // swamp's own metered spend, so label it to avoid confusing the two.
  const head = `:bar_chart: Daily FinOps summary ${
    s.generatedAt.slice(0, 10)
  } (account-wide, informational)${s.mocked ? " (mock data)" : ""}`;
  const items = s.items.length
    ? s.items.map((i) =>
      `${ICON[i.severity]} [${i.source}] ${i.title} ($${
        i.impactUsd.toFixed(2)
      })`
    )
    : ["No anomalies, findings or savings opportunities."];
  const drivers = s.costDrivers.slice(0, 5).map((d) =>
    `• ${d.service} / ${d.usageType}: $${d.amount.toFixed(2)}`
  );
  const problems = s.sections.filter((x) => x.status !== "ok").map((x) =>
    `• ${x.source}: ${x.status}${x.error ? ` (${x.error})` : ""}`
  );
  return [
    head,
    ...items,
    ...(drivers.length
      ? ["*Top cost drivers (account-wide)*", ...drivers]
      : []),
    ...(problems.length ? ["*Sources not fully read*", ...problems] : []),
  ].join("\n");
}
