// deno-lint-ignore-file no-import-prefix -- SDK pins are inline per swamp bundler rule 7
/**
 * Real AWS adapters. Credentials come only from the SDK default provider chain;
 * nothing here accepts keys. All SDK packages are pinned to one version
 * (3.1185.0, published 2026-12-04). Responses are validated with zod.
 */
import { z } from "zod";
import {
  CostExplorerClient,
  GetAnomaliesCommand,
  GetCostAndUsageCommand,
  GetCostForecastCommand,
} from "npm:@aws-sdk/client-cost-explorer@3.1185.0";
import {
  BudgetsClient,
  DescribeBudgetCommand,
} from "npm:@aws-sdk/client-budgets@3.1185.0";
import {
  CostOptimizationHubClient,
  ListRecommendationsCommand,
} from "npm:@aws-sdk/client-cost-optimization-hub@3.1185.0";
import {
  ComputeOptimizerClient,
  GetRecommendationSummariesCommand,
} from "npm:@aws-sdk/client-compute-optimizer@3.1185.0";
import type { CostDataClient } from "./cost_data.ts";
import type {
  Anomaly,
  ComputeOptimizerSummary,
  FinOpsSources,
  Recommendation,
} from "./finops_types.ts";

/** The one SDK client method we use; real clients and test stubs both fit. */
export interface Sender {
  send(command: unknown): Promise<unknown>;
}

const Amount = z.coerce.number().pipe(z.number().finite());

function parseOrThrow<T>(op: string, schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new Error(
      `${op} returned an unexpected response: ${z.prettifyError(r.error)}`,
    );
  }
  return r.data;
}

const CostAndUsageOut = z.object({
  ResultsByTime: z.array(z.object({
    Total: z.object({ UnblendedCost: z.object({ Amount }).optional() })
      .optional(),
  })).default([]),
});
const ForecastOut = z.object({ Total: z.object({ Amount }) });
const BudgetOut = z.object({
  Budget: z.object({
    BudgetLimit: z.object({ Amount, Unit: z.string() }).optional(),
  }).optional(),
});

export function costDataClientFrom(
  ce: Sender,
  budgets: Sender,
  opts: { readonly accountId?: string; readonly budgetName?: string },
): CostDataClient {
  return {
    async getCostAndUsageUsd(start, end) {
      const raw = await ce.send(
        new GetCostAndUsageCommand({
          TimePeriod: { Start: start, End: end },
          Granularity: "MONTHLY",
          Metrics: ["UnblendedCost"],
        }),
      );
      const out = parseOrThrow("GetCostAndUsage", CostAndUsageOut, raw);
      return out.ResultsByTime.reduce(
        (s, r) => s + (r.Total?.UnblendedCost?.Amount ?? 0),
        0,
      );
    },
    async getCostForecastUsd(start, end) {
      const raw = await ce.send(
        new GetCostForecastCommand({
          TimePeriod: { Start: start, End: end },
          Metric: "UNBLENDED_COST",
          Granularity: "MONTHLY",
        }),
      );
      return parseOrThrow("GetCostForecast", ForecastOut, raw).Total.Amount;
    },
    async describeBudgetUsd() {
      if (!opts.accountId || !opts.budgetName) return null;
      const raw = await budgets.send(
        new DescribeBudgetCommand({
          AccountId: opts.accountId,
          BudgetName: opts.budgetName,
        }),
      );
      const limit = parseOrThrow("DescribeBudget", BudgetOut, raw).Budget
        ?.BudgetLimit;
      return limit && limit.Unit === "USD" ? limit.Amount : null;
    },
  };
}

const AnomaliesOut = z.object({
  Anomalies: z.array(z.object({
    AnomalyId: z.string(),
    AnomalyStartDate: z.string().optional(),
    AnomalyEndDate: z.string().optional(),
    DimensionValue: z.string().optional(),
    RootCauses: z.array(z.object({
      Service: z.string().optional(),
      Region: z.string().optional(),
      UsageType: z.string().optional(),
      LinkedAccount: z.string().optional(),
    })).optional(),
    Impact: z.object({
      MaxImpact: z.number(),
      TotalImpact: z.number().optional(),
    }),
  })).default([]),
});

const RecommendationItem = z.object({
  recommendationId: z.string(),
  resourceId: z.string(),
  currentResourceType: z.string().optional(),
  actionType: z.string(),
  estimatedMonthlySavings: z.number().nonnegative(),
  region: z.string().optional(),
  accountId: z.string().optional(),
  implementationEffort: z.string().optional(),
});

const SummariesOut = z.object({
  recommendationSummaries: z.array(z.object({
    recommendationResourceType: z.string(),
    summaries: z.array(z.object({ name: z.string(), value: z.number() }))
      .optional(),
    savingsOpportunity: z.object({
      estimatedMonthlySavings: z.object({ value: z.number() }).optional(),
    }).optional(),
  })).default([]),
});

function toAnomaly(
  a: z.infer<typeof AnomaliesOut>["Anomalies"][number],
): Anomaly {
  const cause = a.RootCauses?.[0];
  return {
    id: a.AnomalyId,
    startDate: a.AnomalyStartDate ?? "",
    endDate: a.AnomalyEndDate,
    service: cause?.Service ?? a.DimensionValue,
    region: cause?.Region,
    usageType: cause?.UsageType,
    accountId: cause?.LinkedAccount,
    totalImpactUsd: a.Impact.TotalImpact ?? a.Impact.MaxImpact,
    maxImpactUsd: a.Impact.MaxImpact,
  };
}

function toRecommendations(raw: unknown): Recommendation[] {
  const items = (raw as { items?: unknown[] } | null)?.items ?? [];
  return items.flatMap((i) => {
    const r = RecommendationItem.safeParse(i);
    if (!r.success) return [];
    const d = r.data;
    return [{
      id: d.recommendationId,
      resourceId: d.resourceId,
      resourceType: d.currentResourceType,
      actionType: d.actionType,
      estimatedMonthlySavingsUsd: d.estimatedMonthlySavings,
      region: d.region,
      accountId: d.accountId,
      effort: d.implementationEffort,
    }];
  });
}

function toSummaries(raw: unknown): ComputeOptimizerSummary[] {
  return parseOrThrow("GetRecommendationSummaries", SummariesOut, raw)
    .recommendationSummaries
    .map((s) => ({
      resourceType: s.recommendationResourceType,
      estimatedMonthlySavingsUsd:
        s.savingsOpportunity?.estimatedMonthlySavings?.value ?? 0,
      findings: Object.fromEntries(
        (s.summaries ?? []).map((x) => [x.name, x.value]),
      ),
    }));
}

export function finOpsSourcesFrom(
  c: { ce: Sender; coh: Sender; co: Sender },
): FinOpsSources {
  return {
    async anomalies(startDate, endDate) {
      const raw = await c.ce.send(
        new GetAnomaliesCommand({
          DateInterval: { StartDate: startDate, EndDate: endDate },
          MaxResults: 100,
        }),
      );
      return parseOrThrow("GetAnomalies", AnomaliesOut, raw).Anomalies.map(
        toAnomaly,
      );
    },
    async recommendations(maxResults) {
      const raw = await c.coh.send(
        new ListRecommendationsCommand({
          maxResults,
          orderBy: { dimension: "EstimatedMonthlySavings", order: "Desc" },
        }),
      );
      return toRecommendations(raw);
    },
    async computeSummaries() {
      return toSummaries(
        await c.co.send(new GetRecommendationSummariesCommand({})),
      );
    },
  };
}

/* c8 ignore start -- constructs live SDK clients; exercised only with SWAMP_MOCK=false */
/** Live SDK clients. Cost Explorer, Budgets and Cost Optimization Hub are us-east-1 endpoints. */
export function createAwsSenders(
  region: string,
): { ce: Sender; budgets: Sender; coh: Sender; co: Sender } {
  return {
    ce: new CostExplorerClient({ region: "us-east-1" }) as unknown as Sender,
    budgets: new BudgetsClient({ region: "us-east-1" }) as unknown as Sender,
    coh: new CostOptimizationHubClient({
      region: "us-east-1",
    }) as unknown as Sender,
    co: new ComputeOptimizerClient({ region }) as unknown as Sender,
  };
}
/* c8 ignore stop */
