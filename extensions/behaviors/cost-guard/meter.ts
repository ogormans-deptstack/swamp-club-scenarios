/**
 * Post-run metering: turn the `usage` objects other behaviors wrote into a
 * priced run record, compare it with the rolling average, and decide alerts.
 * Pure functions only; the behavior wires I/O around them.
 */
import { z } from "zod";
import {
  emptyUsage,
  mergeUsage,
  type Usage,
  UsageSchema,
} from "../_shared/usage.ts";
import type { MeterConfig, PricingConfig, WorkflowLimits } from "./config.ts";

const GIB = 1024 ** 3;

export const RunRecordSchema = z.object({
  runAt: z.iso.datetime(),
  costUsd: z.number().nonnegative(),
  bytesScanned: z.number().int().nonnegative(),
  apiCalls: z.record(z.string(), z.number().int().nonnegative()),
  unpricedOps: z.array(z.string()),
  sourceCount: z.number().int().nonnegative(),
  mocked: z.boolean(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

/** Running cost total for one UTC month; survives `historyLimit` trimming of runs. */
const MonthTotalSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  costUsd: z.number().nonnegative(),
});
export type MonthTotal = z.infer<typeof MonthTotalSchema>;

const MeterStateSchema = z.object({
  runs: z.array(RunRecordSchema),
  seen: z.record(z.string(), z.string()),
  month: MonthTotalSchema.optional(),
});
export type MeterState = z.infer<typeof MeterStateSchema>;

const EMPTY_STATE: MeterState = { runs: [], seen: {} };

/**
 * Strict read of a stored meter record. null/undefined (no runs yet) is an
 * empty state; anything present but malformed is returned as an error.
 */
export function readMeterState(
  raw: unknown,
): { ok: true; state: MeterState } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, state: EMPTY_STATE };
  }
  const r = raw as Partial<MeterState>;
  const parsed = MeterStateSchema.safeParse({
    runs: r.runs ?? [],
    seen: r.seen ?? {},
    ...(r.month === undefined ? {} : { month: r.month }),
  });
  return parsed.success
    ? { ok: true, state: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
}

/** Stored state is external data: anything malformed starts a fresh history. */
export function parseMeterState(raw: unknown): MeterState {
  const read = readMeterState(raw);
  return read.ok ? read.state : EMPTY_STATE;
}

const monthOf = (iso: string) => iso.slice(0, 7);

/** Metered cost in a UTC month (YYYY-MM): the running total, else summed runs. */
export function monthCostUsd(state: MeterState, month: string): number {
  if (state.month?.month === month) return state.month.costUsd;
  // Mock runs cost nothing real, so they never count toward metered spend.
  return state.runs.filter((r) => !r.mocked && monthOf(r.runAt) === month)
    .reduce(
      (s, r) => s + r.costUsd,
      0,
    );
}

export interface DataRecordLike {
  readonly name: string;
  readonly version: number;
  /** "resource", "file" or "report", as swamp's catalog tags it. */
  readonly dataType?: string;
  readonly attributes: Record<string, unknown>;
}

export interface UsageSource {
  readonly key: string;
  readonly fingerprint: string;
  readonly usage: Usage;
}

export function sourcesFromRecords(
  behavior: string,
  records: readonly DataRecordLike[],
  externalCalls: Record<string, number> | undefined,
): { sources: UsageSource[]; invalid: string[] } {
  const sources: UsageSource[] = [];
  const invalid: string[] = [];
  for (const rec of records) {
    // Swamp stores its own method reports under the behavior's name on every
    // call, even a failed one. They are not output, so they cost nothing.
    if (rec.dataType === "report") continue;
    const key = `${behavior}/${rec.name}`;
    const fingerprint = String(rec.version);
    const raw = rec.attributes?.usage;
    if (raw === undefined) {
      if (externalCalls) {
        sources.push({
          key,
          fingerprint,
          usage: {
            apiCalls: { ...externalCalls },
            bytesScanned: 0,
            mocked: false,
          },
        });
      }
      continue;
    }
    const parsed = UsageSchema.safeParse(raw);
    if (parsed.success) sources.push({ key, fingerprint, usage: parsed.data });
    else invalid.push(key);
  }
  return { sources, invalid };
}

/** Sums usage from data versions the meter has not counted yet. */
export function collectUsage(
  sources: readonly UsageSource[],
  seen: Readonly<Record<string, string>>,
): { usage: Usage; seen: Record<string, string>; counted: number } {
  const fresh = sources.filter((s) => seen[s.key] !== s.fingerprint);
  const usage = fresh.reduce(
    (acc, s) => mergeUsage(acc, s.usage),
    emptyUsage(true),
  );
  const nextSeen = {
    ...seen,
    ...Object.fromEntries(fresh.map((s) => [s.key, s.fingerprint])),
  };
  return { usage, seen: nextSeen, counted: fresh.length };
}

export function priceFor(
  op: string,
  pricing: PricingConfig,
): number | undefined {
  const service = op.split(":")[0];
  return pricing.perCallUsd[op] ?? pricing.perCallUsd[`${service}:*`];
}

export interface CostEstimate {
  readonly callsUsd: number;
  readonly bytesUsd: number;
  readonly totalUsd: number;
  readonly unpricedOps: readonly string[];
}

export function estimateCost(
  usage: Usage,
  pricing: PricingConfig,
): CostEstimate {
  const entries = Object.entries(usage.apiCalls);
  const unpricedOps = entries.filter(([op]) =>
    priceFor(op, pricing) === undefined
  ).map(([op]) => op);
  const callsUsd = entries.reduce(
    (sum, [op, n]) => sum + n * (priceFor(op, pricing) ?? 0),
    0,
  );
  const bytesUsd = (usage.bytesScanned / GIB) * pricing.perGbScannedUsd;
  return { callsUsd, bytesUsd, totalUsd: callsUsd + bytesUsd, unpricedOps };
}

export function bytesOnDay(runs: readonly RunRecord[], day: string): number {
  return runs.filter((r) => r.runAt.startsWith(day)).reduce(
    (s, r) => s + r.bytesScanned,
    0,
  );
}

export interface RunAnalysis {
  readonly baselineUsd: number | null;
  readonly spike: boolean;
  readonly bytesToday: number;
  readonly bytesCapExceeded: boolean;
  readonly alerts: readonly string[];
}

function spikeCheck(
  run: RunRecord,
  history: readonly RunRecord[],
  m: MeterConfig,
) {
  const window = history.slice(-m.baselineRuns);
  if (window.length < m.minBaselineRuns) {
    return { baselineUsd: null, alert: undefined };
  }
  const baselineUsd = window.reduce((s, r) => s + r.costUsd, 0) / window.length;
  const spike = run.costUsd >= m.minAlertUsd &&
    run.costUsd > m.spikeMultiplier * baselineUsd;
  if (!spike) return { baselineUsd, alert: undefined };
  const ratio = baselineUsd > 0
    ? `${(run.costUsd / baselineUsd).toFixed(1)}x`
    : "inf x";
  return {
    baselineUsd,
    alert:
      `run cost $${
        run.costUsd.toFixed(4)
      } is ${ratio} the ${window.length}-run average ` +
      `$${baselineUsd.toFixed(4)} (threshold ${m.spikeMultiplier}x)`,
  };
}

export function analyzeRun(
  run: RunRecord,
  history: readonly RunRecord[],
  meter: MeterConfig,
  limits: WorkflowLimits,
): RunAnalysis {
  // Mock runs report fixture costs and bytes, so compare like with like.
  const past = history.filter((r) => r.mocked === run.mocked);
  const { baselineUsd, alert } = spikeCheck(run, past, meter);
  const day = run.runAt.slice(0, 10);
  const bytesToday = bytesOnDay(past, day) + run.bytesScanned;
  const cap = limits.maxLogsBytesPerDay;
  const bytesCapExceeded = cap !== undefined && bytesToday > cap;
  const capAlert = bytesCapExceeded
    ? [`${bytesToday} log bytes scanned today > daily cap ${cap}`]
    : [];
  return {
    baselineUsd,
    spike: alert !== undefined,
    bytesToday,
    bytesCapExceeded,
    alerts: [...(alert ? [alert] : []), ...capAlert],
  };
}

export function appendRun(
  state: MeterState,
  run: RunRecord,
  seen: Record<string, string>,
  historyLimit: number,
): MeterState {
  const month = monthOf(run.runAt);
  return {
    runs: [...state.runs, run].slice(-historyLimit),
    seen: { ...seen },
    month: {
      month,
      costUsd: monthCostUsd(state, month) + (run.mocked ? 0 : run.costUsd),
    },
  };
}

export function formatAlert(
  workflow: string,
  run: RunRecord,
  alerts: readonly string[],
): string {
  const lines = alerts.map((a) => `• ${a}`).join("\n");
  const mock = run.mocked ? " (mock data)" : "";
  return `:money_with_wings: cost-guard: workflow *${workflow}* run cost $${
    run.costUsd.toFixed(4)
  }${mock}\n${lines}`;
}
