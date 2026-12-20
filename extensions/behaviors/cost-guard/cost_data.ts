/**
 * Cost snapshot (month-to-date, forecast, budget) with a TTL cache.
 * Each Cost Explorer request costs $0.01, so preflight reuses the stored
 * snapshot while it is fresh and records every billable call in `usage`.
 */
import { z } from "zod";
import { emptyUsage, recordCall, type Usage } from "../_shared/usage.ts";
import { MOCK_COST } from "./fixtures/cost.ts";
import { type BudgetSource, BudgetSourceSchema } from "./config.ts";

export const CostSnapshotSchema = z.object({
  monthToDateUsd: z.number().nonnegative(),
  forecastUsd: z.number().nonnegative(),
  budgetUsd: z.number().positive(),
  budgetSource: z.enum(["aws-budgets", "config"]),
  forecastSource: z.enum(["cost-explorer", "linear"]).optional(),
  fetchedAt: z.iso.datetime(),
  mocked: z.boolean(),
  /** Absent on snapshots cached before metered mode existed: those are account. */
  source: BudgetSourceSchema.optional(),
});

export type CostSnapshot = z.infer<typeof CostSnapshotSchema>;

/** Everything preflight needs from AWS. Dates are YYYY-MM-DD, end exclusive. */
export interface CostDataClient {
  getCostAndUsageUsd(start: string, end: string): Promise<number>;
  getCostForecastUsd(start: string, end: string): Promise<number>;
  /** Budget limit in USD, or null when no budget is configured. */
  describeBudgetUsd(): Promise<number | null>;
}

export interface MonthWindow {
  readonly monthStart: string;
  readonly today: string;
  readonly nextMonthStart: string;
  readonly dayOfMonth: number;
  readonly daysInMonth: number;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export function monthWindow(now: Date): MonthWindow {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return {
    monthStart: ymd(new Date(Date.UTC(y, m, 1))),
    today: ymd(now),
    nextMonthStart: ymd(new Date(Date.UTC(y, m + 1, 1))),
    dayOfMonth: now.getUTCDate(),
    daysInMonth: new Date(Date.UTC(y, m + 1, 0)).getUTCDate(),
  };
}

export interface FetchOutcome {
  readonly snapshot?: CostSnapshot;
  readonly error?: string;
  readonly usage: Usage;
}

const isDataUnavailable = (err: unknown) =>
  (err as { name?: string })?.name === "DataUnavailableException";

function assertAmount(label: string, v: number): number {
  if (!Number.isFinite(v) || v < 0) {
    throw new Error(`invalid ${label} amount: ${v}`);
  }
  return v;
}

async function readBudget(client: CostDataClient, fallbackUsd: number) {
  try {
    const usd = await client.describeBudgetUsd();
    return usd && usd > 0
      ? { budgetUsd: usd, budgetSource: "aws-budgets" as const }
      : { budgetUsd: fallbackUsd, budgetSource: "config" as const };
  } catch {
    return { budgetUsd: fallbackUsd, budgetSource: "config" as const };
  }
}

async function readForecast(
  client: CostDataClient,
  w: MonthWindow,
  mtd: number,
) {
  try {
    const rest = assertAmount(
      "forecast",
      await client.getCostForecastUsd(w.today, w.nextMonthStart),
    );
    return {
      forecastUsd: mtd + rest,
      forecastSource: "cost-explorer" as const,
    };
  } catch (err) {
    if (!isDataUnavailable(err)) throw err;
    const elapsed = Math.max(w.dayOfMonth - 1, 1);
    return {
      forecastUsd: (mtd / elapsed) * w.daysInMonth,
      forecastSource: "linear" as const,
    };
  }
}

/** Calls Cost Explorer + Budgets once each. Never throws. */
export async function fetchSnapshot(
  client: CostDataClient,
  now: Date,
  fallbackBudgetUsd: number,
  mocked: boolean,
): Promise<FetchOutcome> {
  const w = monthWindow(now);
  const firstDay = w.dayOfMonth === 1;
  let usage = emptyUsage(mocked);
  try {
    if (!firstDay) usage = recordCall(usage, "ce:GetCostAndUsage");
    const mtd = firstDay ? 0 : assertAmount(
      "month-to-date",
      await client.getCostAndUsageUsd(w.monthStart, w.today),
    );
    usage = recordCall(usage, "ce:GetCostForecast");
    const forecast = await readForecast(client, w, mtd);
    usage = recordCall(usage, "budgets:DescribeBudget");
    const budget = await readBudget(client, fallbackBudgetUsd);
    const snapshot: CostSnapshot = {
      source: "account",
      monthToDateUsd: mtd,
      ...forecast,
      ...budget,
      fetchedAt: now.toISOString(),
      mocked,
    };
    return { snapshot, usage };
  } catch (err) {
    return { error: (err as Error).message ?? String(err), usage };
  }
}

export function isFresh(
  snap: { fetchedAt: string },
  now: Date,
  ttlMs: number,
): boolean {
  const age = now.getTime() - Date.parse(snap.fetchedAt);
  // Month-to-date resets at 00:00 UTC on the 1st, so a snapshot from another
  // UTC month is stale regardless of TTL.
  const sameMonth =
    snap.fetchedAt.slice(0, 7) === now.toISOString().slice(0, 7);
  return Number.isFinite(age) && age >= 0 && age < ttlMs && sameMonth;
}

export interface SnapshotResult {
  readonly snapshot: CostSnapshot | null;
  readonly fromCache: boolean;
  readonly refreshed: boolean;
  readonly error?: string;
  readonly usage: Usage;
}

/**
 * Reuses a fresh cached snapshot from the SAME mode and source; otherwise fetches.
 * Stale caches, mock snapshots seen by a real run (or vice versa), and account
 * snapshots seen by a metered run (or vice versa) are misses, so fixture or
 * account-wide spend can never stand in for the data this run should judge.
 */
export async function resolveSnapshot(opts: {
  readonly cachedRaw: unknown;
  readonly now: Date;
  readonly ttlMs: number;
  readonly mock: boolean;
  readonly source?: BudgetSource;
  readonly fetch: () => Promise<FetchOutcome>;
}): Promise<SnapshotResult> {
  const cached = CostSnapshotSchema.safeParse(opts.cachedRaw);
  const wanted = opts.source ?? "account";
  if (
    cached.success && cached.data.mocked === opts.mock &&
    (cached.data.source ?? "account") === wanted &&
    isFresh(cached.data, opts.now, opts.ttlMs)
  ) {
    return {
      snapshot: cached.data,
      fromCache: true,
      refreshed: false,
      usage: emptyUsage(cached.data.mocked),
    };
  }
  const out = await opts.fetch();
  return {
    snapshot: out.snapshot ?? null,
    fromCache: false,
    refreshed: out.snapshot !== undefined,
    error: out.error,
    usage: out.usage,
  };
}

/** Fixture-backed client for mock mode: no network. */
export function createMockCostClient(fixture = MOCK_COST): CostDataClient {
  return {
    getCostAndUsageUsd: () => Promise.resolve(fixture.monthToDateUsd),
    getCostForecastUsd: () => Promise.resolve(fixture.forecastRemainingUsd),
    describeBudgetUsd: () => Promise.resolve(fixture.budgetUsd),
  };
}
