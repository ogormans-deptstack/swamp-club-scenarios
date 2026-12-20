/**
 * Pure allow / throttle / block decision. No I/O, no clock: everything it
 * needs is passed in, so every threshold is unit-testable at its boundary.
 */
import type { BudgetConfig, CostLimits, WorkflowLimits } from "./config.ts";
import type { CostSnapshot } from "./cost_data.ts";

export type DecisionKind = "allow" | "throttle" | "block";

export interface DecideInput {
  readonly limits: WorkflowLimits;
  readonly budget: BudgetConfig;
  readonly failMode: CostLimits["failMode"];
  readonly snapshot: CostSnapshot | null;
  readonly fetchError?: string;
  readonly runsInLastHour: number;
  readonly runsToday: number;
  readonly bytesToday: number;
}

export interface DecisionResult {
  readonly decision: DecisionKind;
  readonly reasons: readonly string[];
}

interface Finding {
  readonly level: DecisionKind;
  readonly reason: string;
  /** Budget-derived findings are softened to throttle for essential workflows. */
  readonly budget: boolean;
}

const RANK: Record<DecisionKind, number> = { allow: 0, throttle: 1, block: 2 };

/** Names what was judged, so operators can tell account from swamp spend. */
const SPEND_LABEL: Record<BudgetConfig["source"], string> = {
  account: "account spend",
  metered: "swamp metered spend",
};

function missingDataFinding(input: DecideInput): Finding {
  const why = `${SPEND_LABEL[input.budget.source]} data unavailable (${
    input.fetchError ?? "unknown error"
  }) and no fresh cache`;
  if (input.failMode === "open") {
    return { level: "allow", reason: `${why}: failMode=open`, budget: true };
  }
  return { level: "block", reason: `${why}: failMode=closed`, budget: true };
}

function spendFindings(s: CostSnapshot, b: BudgetConfig): Finding[] {
  const pct = (s.forecastUsd / s.budgetUsd) * 100;
  const label = SPEND_LABEL[b.source];
  const pctText = `${label} forecast ${pct.toFixed(1)}% of budget`;
  const out: Finding[] = [];
  if (pct >= b.blockForecastPct) {
    out.push({
      level: "block",
      reason: `${pctText} >= block ${b.blockForecastPct}%`,
      budget: true,
    });
  } else if (pct >= b.throttleForecastPct) {
    out.push({
      level: "throttle",
      reason: `${pctText} >= throttle ${b.throttleForecastPct}%`,
      budget: true,
    });
  }
  if (s.monthToDateUsd >= b.hardCapMtdUsd) {
    out.push({
      level: "block",
      reason: `${label} month-to-date $${
        s.monthToDateUsd.toFixed(2)
      } >= hard cap $${b.hardCapMtdUsd.toFixed(2)}`,
      budget: true,
    });
  }
  return out;
}

function rateFindings(input: DecideInput): Finding[] {
  const l = input.limits;
  const out: Finding[] = [];
  const add = (level: DecisionKind, reason: string) =>
    out.push({ level, reason, budget: false });
  if (
    l.maxRunsPerHour !== undefined && input.runsInLastHour >= l.maxRunsPerHour
  ) {
    add(
      "block",
      `${input.runsInLastHour} runs in the last hour >= limit ${l.maxRunsPerHour}`,
    );
  } else if (
    l.softRunsPerHour !== undefined && input.runsInLastHour >= l.softRunsPerHour
  ) {
    add(
      "throttle",
      `${input.runsInLastHour} runs in the last hour >= soft limit ${l.softRunsPerHour}`,
    );
  }
  if (l.maxRunsPerDay !== undefined && input.runsToday >= l.maxRunsPerDay) {
    add("block", `${input.runsToday} runs today >= limit ${l.maxRunsPerDay}`);
  }
  if (
    l.maxLogsBytesPerDay !== undefined &&
    input.bytesToday >= l.maxLogsBytesPerDay
  ) {
    add(
      "throttle",
      `${input.bytesToday} log bytes scanned today >= cap ${l.maxLogsBytesPerDay}`,
    );
  }
  if (!l.known) {
    add(
      "allow",
      "workflow not listed in cost-limits config; default limits applied",
    );
  }
  return out;
}

function soften(f: Finding, essential: boolean): Finding {
  return essential && f.budget && f.level === "block"
    ? { ...f, level: "throttle" }
    : f;
}

export function decide(input: DecideInput): DecisionResult {
  const costFindings = input.snapshot
    ? spendFindings(input.snapshot, input.budget)
    : [missingDataFinding(input)];
  const findings = [...costFindings, ...rateFindings(input)]
    .map((f) => soften(f, input.limits.essential));
  const decision = findings.reduce<DecisionKind>(
    (acc, f) => (RANK[f.level] > RANK[acc] ? f.level : acc),
    "allow",
  );
  return { decision, reasons: findings.map((f) => f.reason) };
}
