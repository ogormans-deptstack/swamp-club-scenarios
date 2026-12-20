/**
 * Metered budget source: swamp's OWN spend, summed from the run costs the
 * `meter` method records (instances meter-<workflow>). Used in shared AWS
 * accounts where account-wide Cost Explorer totals include other teams' spend.
 * Makes no AWS calls at all, so it is also free (Cost Explorer is $0.01/call).
 */
import { emptyUsage } from "../_shared/usage.ts";
import type { CostSnapshot, FetchOutcome } from "./cost_data.ts";
import { monthWindow } from "./cost_data.ts";
import { monthCostUsd, readMeterState } from "./meter.ts";

/** Reads the stored meter record for one workflow (null when it has never run). */
export type ReadMeter = (
  workflow: string,
) => Promise<Record<string, unknown> | null>;

async function workflowMonthCost(
  read: ReadMeter,
  workflow: string,
  month: string,
): Promise<number> {
  let raw: Record<string, unknown> | null;
  try {
    raw = await read(workflow);
  } catch (err) {
    throw new Error(
      `cannot read meter-${workflow}: ${(err as Error).message ?? String(err)}`,
    );
  }
  const parsed = readMeterState(raw);
  if (!parsed.ok) {
    throw new Error(`meter-${workflow} is corrupt: ${parsed.error}`);
  }
  return monthCostUsd(parsed.state, month);
}

/**
 * Sum of metered run costs this UTC month across `workflows`.
 * Missing ledgers count as $0; unreadable or corrupt ones throw.
 */
export async function meteredMonthToDateUsd(
  read: ReadMeter,
  workflows: readonly string[],
  now: Date,
): Promise<number> {
  const month = now.toISOString().slice(0, 7);
  const costs = await Promise.all(
    workflows.map((wf) => workflowMonthCost(read, wf, month)),
  );
  return costs.reduce((s, c) => s + c, 0);
}

/**
 * Linear projection: MTD / elapsed days x days in month. Metered MTD includes
 * today's runs, so today counts as elapsed (day 1 => MTD x days in month).
 */
export function meteredForecastUsd(mtdUsd: number, now: Date): number {
  const w = monthWindow(now);
  const elapsed = Math.max(w.dayOfMonth, 1);
  return (mtdUsd / elapsed) * w.daysInMonth;
}

/** Builds a metered snapshot. Never throws; errors fail closed in decide(). */
export async function fetchMeteredSnapshot(opts: {
  readonly read: ReadMeter;
  readonly workflows: readonly string[];
  readonly now: Date;
  readonly budgetUsd: number;
  readonly mocked: boolean;
}): Promise<FetchOutcome> {
  const usage = emptyUsage(opts.mocked);
  try {
    const mtd = await meteredMonthToDateUsd(
      opts.read,
      opts.workflows,
      opts.now,
    );
    const snapshot: CostSnapshot = {
      source: "metered",
      monthToDateUsd: mtd,
      forecastUsd: meteredForecastUsd(mtd, opts.now),
      forecastSource: "linear",
      budgetUsd: opts.budgetUsd,
      budgetSource: "config",
      fetchedAt: opts.now.toISOString(),
      mocked: opts.mocked,
    };
    return { snapshot, usage };
  } catch (err) {
    return { error: (err as Error).message ?? String(err), usage };
  }
}
