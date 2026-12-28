/** cost-guard `preflight` method. */
import type { CostLimits } from "./config.ts";
import { limitsFor } from "./config.ts";
import {
  type FetchOutcome,
  fetchSnapshot,
  resolveSnapshot,
  type SnapshotResult,
} from "./cost_data.ts";
import { fetchMeteredSnapshot } from "./metered_spend.ts";
import { decide, type DecisionResult } from "./decide.ts";
import { appendLedger, countSince, countToday, parseLedger } from "./ledger.ts";
import { bytesOnDay, parseMeterState } from "./meter.ts";
import { loadConfig, notify } from "./runtime.ts";
import {
  costClientFor,
  type GuardArgs,
  type GuardContext,
  type GuardDeps,
  guardDeps,
  parseWorkflow,
} from "./guard_args.ts";

export const CACHE_NAME = "cost-snapshot";
const HOUR_MS = 60 * 60_000;
const LEDGER_KEEP_MS = 25 * HOUR_MS;

export const decisionName = (wf: string) => `decision-${wf}`;
/** Mock runs are free, so they get their own ledger and never use up a real run's limits. */
export const ledgerName = (wf: string, mock: boolean) =>
  mock ? `mock-runs-${wf}` : `runs-${wf}`;
export const meterName = (wf: string) => `meter-${wf}`;

/** Account mode: Cost Explorer + Budgets. Metered mode: meter ledgers, no AWS calls. */
function fetcherFor(
  ctx: GuardContext,
  cfg: CostLimits,
  deps: GuardDeps,
  now: Date,
): () => Promise<FetchOutcome> {
  if (cfg.budget.source === "metered") {
    return () =>
      fetchMeteredSnapshot({
        read: (wf) => ctx.readResource(meterName(wf)),
        workflows: Object.keys(cfg.workflows),
        now,
        budgetUsd: cfg.budget.monthlyUsd,
        mocked: deps.mock,
      });
  }
  const client = costClientFor(deps, ctx.globalArgs, cfg);
  return () => fetchSnapshot(client, now, cfg.budget.monthlyUsd, deps.mock);
}

async function snapshotFor(
  ctx: GuardContext,
  cfg: CostLimits,
  deps: GuardDeps,
  now: Date,
): Promise<SnapshotResult> {
  // Metered reads are free and local, so never reuse a metered snapshot: a
  // cached one would hide spend the meter recorded since (up to ttlMinutes).
  const metered = cfg.budget.source === "metered";
  return resolveSnapshot({
    cachedRaw: await ctx.readResource(CACHE_NAME),
    now,
    ttlMs: metered ? 0 : cfg.cache.ttlMinutes * 60_000,
    mock: deps.mock,
    source: cfg.budget.source,
    fetch: fetcherFor(ctx, cfg, deps, now),
  });
}

async function readCounters(
  ctx: GuardContext,
  workflow: string,
  now: Date,
  mock: boolean,
) {
  const ledger = parseLedger(
    await ctx.readResource(ledgerName(workflow, mock)),
  );
  const { runs } = parseMeterState(await ctx.readResource(meterName(workflow)));
  return {
    ledger,
    runsInLastHour: countSince(ledger, now, HOUR_MS),
    runsToday: countToday(ledger, now),
    bytesToday: bytesOnDay(
      runs.filter((r) => r.mocked === mock),
      now.toISOString().slice(0, 10),
    ),
  };
}

function decisionRecord(
  workflow: string,
  result: DecisionResult,
  snap: SnapshotResult,
  counters: Awaited<ReturnType<typeof readCounters>>,
  now: Date,
) {
  const s = snap.snapshot;
  return {
    workflow,
    decision: result.decision,
    reasons: [...result.reasons],
    monthToDateUsd: s?.monthToDateUsd ?? null,
    forecastUsd: s?.forecastUsd ?? null,
    budgetUsd: s?.budgetUsd ?? null,
    runsInLastHour: counters.runsInLastHour,
    runsToday: counters.runsToday,
    bytesToday: counters.bytesToday,
    checkedAt: now.toISOString(),
    costDataSource: snap.fromCache ? "cache" : s ? "live" : "unavailable",
    costDataError: snap.error ?? null,
    usage: snap.usage,
  };
}

function notifyIfBlocked(
  workflow: string,
  result: DecisionResult,
  ctx: GuardContext,
  deps: GuardDeps,
) {
  if (result.decision !== "block") return Promise.resolve(null);
  const text = `:no_entry: cost-guard blocked *${workflow}*: ${
    result.reasons.join("; ")
  }`;
  return notify(text, ctx.globalArgs.slackWebhookUrl, deps);
}

export async function preflight(args: GuardArgs, ctx: GuardContext) {
  const deps = guardDeps(args._deps);
  const workflow = parseWorkflow(args);
  const cfg = await loadConfig(ctx, deps);
  const limits = limitsFor(cfg, workflow);
  const now = deps.now();
  const snap = await snapshotFor(ctx, cfg, deps, now);
  const counters = await readCounters(ctx, workflow, now, deps.mock);
  const result = decide({
    limits,
    budget: cfg.budget,
    failMode: cfg.failMode,
    snapshot: snap.snapshot,
    fetchError: snap.error,
    ...counters,
  });
  const handles = [];
  if (snap.refreshed && snap.snapshot) {
    handles.push(
      await ctx.writeResource("costCache", CACHE_NAME, snap.snapshot),
    );
  }
  if (result.decision !== "block") {
    const runs = appendLedger(counters.ledger, now, LEDGER_KEEP_MS);
    handles.push(
      await ctx.writeResource("runLedger", ledgerName(workflow, deps.mock), {
        workflow,
        runs,
      }),
    );
  }
  const record = decisionRecord(workflow, result, snap, counters, now);
  const slack = await notifyIfBlocked(workflow, result, ctx, deps);
  handles.push(
    await ctx.writeResource("decision", decisionName(workflow), {
      ...record,
      // Which spend the budget was judged against: account-wide or swamp metered.
      spendSource: cfg.budget.source,
      slack,
    }),
  );
  ctx.logger.info("cost-guard preflight {workflow}: {decision}", {
    workflow,
    decision: result.decision,
  });
  return { dataHandles: handles };
}
