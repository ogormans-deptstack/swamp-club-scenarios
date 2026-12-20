/**
 * @swamp-club-scenarios/cost-guard/finops-report
 *
 * Layer 2 (continuous) cost monitoring. Read-only: merges AWS Ops Agent for
 * FinOps findings, Cost Anomaly Detection, Cost Optimization Hub, Compute
 * Optimizer and the cost-explorer behavior's top cost drivers into one
 * prioritised summary, stores it and posts it to Slack.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";
import { createAwsSenders, finOpsSourcesFrom } from "./aws_clients.ts";
import {
  createMockFinOpsAgentClient,
  createUnconfirmedFinOpsAgentClient,
  type FinOpsAgentClient,
} from "./finops_agent.ts";
import {
  collectSections,
  costDriversFrom,
  createMockFinOpsSources,
} from "./finops_collect.ts";
import {
  type FinOpsSummary,
  formatSummary,
  prioritize,
} from "./finops_summary.ts";
import type { FinOpsSources } from "./finops_types.ts";
import {
  type BaseDeps,
  baseDeps,
  ConfigPath,
  loadConfig,
  type MethodContext,
  notify,
  readRecords,
  Region,
  SlackWebhook,
  WORKFLOW_NAME,
} from "./runtime.ts";

export const ReportGlobalArgsSchema = z.object({
  configPath: ConfigPath,
  region: Region,
  slackWebhookUrl: SlackWebhook.describe(
    "Use a vault expression, never a literal",
  ),
  finopsAgentSpaceArn: z.string()
    .regex(
      /^arn:aws:finops-agent:[a-z0-9-]+:\d{12}:agentspace\/[A-Za-z0-9_-]+$/,
    )
    .optional()
    .describe(
      "FinOps agent space ARN (preview; not queried until AWS ships an API)",
    ),
  costExplorerBehavior: z.string().regex(WORKFLOW_NAME).default(
    "cost-explorer",
  ),
  costDriversMaxAgeHours: z.number().int().positive().max(24 * 7).default(26),
});
type ReportGlobalArgs = z.infer<typeof ReportGlobalArgsSchema>;

const SummarizeArgsSchema = z.object({
  postToSlack: z.boolean().default(true),
});

export interface ReportDeps extends BaseDeps {
  readonly sources?: FinOpsSources;
  readonly agent?: FinOpsAgentClient;
}

type SummarizeArgs = z.infer<typeof SummarizeArgsSchema> & {
  readonly _deps?: Partial<ReportDeps>;
};
type ReportContext = MethodContext<ReportGlobalArgs>;

export const SUMMARY_NAME = "finops-summary";

function clientsFor(
  deps: ReportDeps,
  g: ReportGlobalArgs,
): { sources: FinOpsSources; agent: FinOpsAgentClient } {
  if (deps.mock) {
    return {
      sources: deps.sources ?? createMockFinOpsSources(),
      agent: deps.agent ?? createMockFinOpsAgentClient(),
    };
  }
  /* c8 ignore next 4 -- live AWS only */
  return {
    sources: deps.sources ?? finOpsSourcesFrom(createAwsSenders(g.region)),
    agent: deps.agent ??
      createUnconfirmedFinOpsAgentClient(g.finopsAgentSpaceArn),
  };
}

async function summarize(args: SummarizeArgs, ctx: ReportContext) {
  const deps: ReportDeps = {
    ...baseDeps(args._deps),
    sources: args._deps?.sources,
    agent: args._deps?.agent,
  };
  const cfg = await loadConfig(ctx, deps);
  const now = deps.now();
  const { sources, agent } = clientsFor(deps, ctx.globalArgs);
  const { sections, usage } = await collectSections({
    sources,
    agent,
    report: cfg.report,
    now,
    mocked: deps.mock,
  });
  const g = ctx.globalArgs;
  const drivers = costDriversFrom(
    await readRecords(ctx, g.costExplorerBehavior, "costDrivers"),
    now,
    g.costDriversMaxAgeHours,
    deps.mock,
  );
  const allItems = sections.flatMap((s) => s.items);
  const summary: FinOpsSummary = {
    generatedAt: now.toISOString(),
    items: prioritize(allItems, cfg.report.topN),
    totalItems: allItems.length,
    costDrivers: drivers.drivers,
    sections: [...sections.map((s) => s.status), drivers.status],
    mocked: deps.mock,
  };
  const text = formatSummary(summary);
  const slack = args.postToSlack !== false
    ? await notify(text, g.slackWebhookUrl, deps)
    : null;
  const handle = await ctx.writeResource("summary", SUMMARY_NAME, {
    ...summary,
    text,
    usage,
    slack,
  });
  ctx.logger.info("finops-report: {count} items from {sections} sources", {
    count: allItems.length,
    sections: summary.sections.length,
  });
  return { dataHandles: [handle] };
}

const ItemSchema = z.object({
  source: z.string(),
  kind: z.string(),
  id: z.string(),
  title: z.string(),
  impactUsd: z.number(),
  severity: z.enum(["high", "medium", "low"]),
});

export const behavior = {
  type: "@swamp-club-scenarios/cost-guard/finops-report",
  version: "2026.12.20.1",
  description:
    "Read-only daily FinOps summary: Ops Agent for FinOps, anomalies, COH, Compute Optimizer",
  globalArguments: ReportGlobalArgsSchema,
  resources: {
    summary: {
      description: "Prioritised FinOps summary (instance finops-summary)",
      schema: z.object({
        generatedAt: z.string(),
        items: z.array(ItemSchema),
        totalItems: z.number(),
        text: z.string(),
        usage: UsageSchema,
      }).passthrough(),
      lifetime: "90d" as const,
      garbageCollection: 90,
    },
  },
  methods: {
    summarize: {
      description:
        "Collect FinOps signals, prioritise them, store and post the summary",
      arguments: SummarizeArgsSchema,
      execute: summarize,
    },
  },
};
