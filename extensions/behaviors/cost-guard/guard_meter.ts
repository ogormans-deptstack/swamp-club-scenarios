/** cost-guard `meter` method. */
import { UsageSchema } from "../_shared/usage.ts";
import { type CostLimits, limitsFor, type WorkflowLimits } from "./config.ts";
import {
  analyzeRun,
  appendRun,
  collectUsage,
  estimateCost,
  formatAlert,
  parseMeterState,
  type RunRecord,
  sourcesFromRecords,
  type UsageSource,
} from "./meter.ts";
import { loadConfig, notify, readRecords } from "./runtime.ts";
import {
  type GuardArgs,
  type GuardContext,
  guardDeps,
  parseWorkflow,
} from "./guard_args.ts";
import { decisionName, meterName } from "./guard_preflight.ts";

/** This workflow's own preflight usage (the Cost Explorer calls it paid for). */
async function ownPreflightSource(
  ctx: GuardContext,
  workflow: string,
): Promise<UsageSource[]> {
  const rec = await ctx.readResource(decisionName(workflow));
  const usage = UsageSchema.safeParse(rec?.usage);
  if (!rec || !usage.success || typeof rec.checkedAt !== "string") return [];
  return [{
    key: `cost-guard/${decisionName(workflow)}`,
    fingerprint: rec.checkedAt,
    usage: usage.data,
  }];
}

async function gatherSources(
  ctx: GuardContext,
  cfg: CostLimits,
  limits: WorkflowLimits,
) {
  const own = await ownPreflightSource(ctx, limits.workflow);
  const perBehavior = await Promise.all(
    limits.behaviors.map(async (b) =>
      sourcesFromRecords(b, await readRecords(ctx, b), cfg.externalUsage[b])
    ),
  );
  return {
    sources: [...own, ...perBehavior.flatMap((p) => p.sources)],
    invalid: perBehavior.flatMap((p) => p.invalid),
  };
}

export async function meter(args: GuardArgs, ctx: GuardContext) {
  const deps = guardDeps(args._deps);
  const workflow = parseWorkflow(args);
  const cfg = await loadConfig(ctx, deps);
  const limits = limitsFor(cfg, workflow);
  const state = parseMeterState(await ctx.readResource(meterName(workflow)));
  const { sources, invalid } = await gatherSources(ctx, cfg, limits);
  const collected = collectUsage(sources, state.seen);
  const est = estimateCost(collected.usage, cfg.pricing);
  const run: RunRecord = {
    runAt: deps.now().toISOString(),
    costUsd: est.totalUsd,
    bytesScanned: collected.usage.bytesScanned,
    apiCalls: collected.usage.apiCalls,
    unpricedOps: [...est.unpricedOps],
    sourceCount: collected.counted,
    mocked: collected.usage.mocked,
  };
  const analysis = analyzeRun(run, state.runs, cfg.meter, limits);
  const slack = analysis.alerts.length
    ? await notify(
      formatAlert(workflow, run, analysis.alerts),
      ctx.globalArgs.slackWebhookUrl,
      deps,
    )
    : null;
  if (invalid.length) {
    ctx.logger.warning("Ignored malformed usage in {records}", {
      records: invalid,
    });
  }
  const next = appendRun(state, run, collected.seen, cfg.meter.historyLimit);
  const handle = await ctx.writeResource("meterRun", meterName(workflow), {
    workflow,
    ...next,
    latest: run,
    analysis: { ...analysis, alerts: [...analysis.alerts] },
    invalidSources: invalid,
    slack,
  });
  return { dataHandles: [handle] };
}
