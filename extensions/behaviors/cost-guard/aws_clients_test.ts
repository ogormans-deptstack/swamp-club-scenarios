import { assertEquals, assertRejects } from "@std/assert";
import {
  costDataClientFrom,
  finOpsSourcesFrom,
  type Sender,
} from "./aws_clients.ts";

interface Sent {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

function stubSender(
  responses: Record<string, unknown>,
): Sender & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    send(command: unknown) {
      const c = command as {
        constructor: { name: string };
        input: Record<string, unknown>;
      };
      sent.push({ name: c.constructor.name, input: c.input });
      const r = responses[c.constructor.name];
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
  };
}

Deno.test("costDataClientFrom: GetCostAndUsage sums monthly totals", async () => {
  const ce = stubSender({
    GetCostAndUsageCommand: {
      ResultsByTime: [{
        Total: { UnblendedCost: { Amount: "12.5", Unit: "USD" } },
      }, {
        Total: { UnblendedCost: { Amount: "0.5", Unit: "USD" } },
      }],
    },
  });
  const client = costDataClientFrom(ce, stubSender({}), {});
  assertEquals(await client.getCostAndUsageUsd("2026-12-01", "2026-12-20"), 13);
  assertEquals(ce.sent[0].input, {
    TimePeriod: { Start: "2026-12-01", End: "2026-12-20" },
    Granularity: "MONTHLY",
    Metrics: ["UnblendedCost"],
  });
});

Deno.test("costDataClientFrom: GetCostForecast returns total", async () => {
  const ce = stubSender({
    GetCostForecastCommand: { Total: { Amount: "88.10", Unit: "USD" } },
  });
  const client = costDataClientFrom(ce, stubSender({}), {});
  assertEquals(
    await client.getCostForecastUsd("2026-12-20", "2027-01-01"),
    88.1,
  );
  assertEquals(ce.sent[0].input.Metric, "UNBLENDED_COST");
});

Deno.test("costDataClientFrom: malformed Cost Explorer response is rejected", async () => {
  const ce = stubSender({
    GetCostForecastCommand: { Total: { Amount: "lots" } },
  });
  await assertRejects(
    () =>
      costDataClientFrom(ce, stubSender({}), {}).getCostForecastUsd("a", "b"),
    Error,
    "GetCostForecast",
  );
});

Deno.test("costDataClientFrom: DescribeBudget only when account and name are set", async () => {
  const budgets = stubSender({
    DescribeBudgetCommand: {
      Budget: { BudgetLimit: { Amount: "750", Unit: "USD" } },
    },
  });
  assertEquals(
    await costDataClientFrom(stubSender({}), budgets, {}).describeBudgetUsd(),
    null,
  );
  const client = costDataClientFrom(stubSender({}), budgets, {
    accountId: "111122223333",
    budgetName: "monthly-total",
  });
  assertEquals(await client.describeBudgetUsd(), 750);
  assertEquals(budgets.sent[0].input, {
    AccountId: "111122223333",
    BudgetName: "monthly-total",
  });
});

Deno.test("costDataClientFrom: non-USD budget is ignored", async () => {
  const budgets = stubSender({
    DescribeBudgetCommand: {
      Budget: { BudgetLimit: { Amount: "750", Unit: "EUR" } },
    },
  });
  const client = costDataClientFrom(stubSender({}), budgets, {
    accountId: "1",
    budgetName: "b",
  });
  assertEquals(await client.describeBudgetUsd(), null);
});

Deno.test("finOpsSourcesFrom: anomalies are normalised", async () => {
  const ce = stubSender({
    GetAnomaliesCommand: {
      Anomalies: [{
        AnomalyId: "a1",
        AnomalyStartDate: "2026-12-19",
        DimensionValue: "AmazonCloudWatch",
        RootCauses: [{
          Service: "AmazonCloudWatch",
          Region: "us-east-1",
          UsageType: "X",
        }],
        Impact: { MaxImpact: 10, TotalImpact: 25.5 },
      }],
    },
  });
  const src = finOpsSourcesFrom({
    ce,
    coh: stubSender({}),
    co: stubSender({}),
  });
  const out = await src.anomalies("2026-12-19", "2026-12-20");
  assertEquals(out[0], {
    id: "a1",
    startDate: "2026-12-19",
    endDate: undefined,
    service: "AmazonCloudWatch",
    region: "us-east-1",
    usageType: "X",
    accountId: undefined,
    totalImpactUsd: 25.5,
    maxImpactUsd: 10,
  });
  assertEquals(ce.sent[0].input.DateInterval, {
    StartDate: "2026-12-19",
    EndDate: "2026-12-20",
  });
});

Deno.test("finOpsSourcesFrom: Cost Optimization Hub recommendations", async () => {
  const coh = stubSender({
    ListRecommendationsCommand: {
      items: [{
        recommendationId: "r1",
        resourceId: "i-1",
        currentResourceType: "Ec2Instance",
        actionType: "Rightsize",
        estimatedMonthlySavings: 12.25,
        region: "us-east-1",
        implementationEffort: "Low",
      }, { recommendationId: "bad" }],
    },
  });
  const src = finOpsSourcesFrom({
    ce: stubSender({}),
    coh,
    co: stubSender({}),
  });
  const out = await src.recommendations(25);
  assertEquals(out.length, 1);
  assertEquals(out[0].estimatedMonthlySavingsUsd, 12.25);
  assertEquals(coh.sent[0].input.maxResults, 25);
});

Deno.test("finOpsSourcesFrom: Compute Optimizer summaries", async () => {
  const co = stubSender({
    GetRecommendationSummariesCommand: {
      recommendationSummaries: [{
        recommendationResourceType: "Ec2Instance",
        summaries: [{ name: "OVER_PROVISIONED", value: 3 }],
        savingsOpportunity: {
          estimatedMonthlySavings: { currency: "USD", value: 40 },
        },
      }],
    },
  });
  const src = finOpsSourcesFrom({
    ce: stubSender({}),
    coh: stubSender({}),
    co,
  });
  assertEquals(await src.computeSummaries(), [{
    resourceType: "Ec2Instance",
    estimatedMonthlySavingsUsd: 40,
    findings: { OVER_PROVISIONED: 3 },
  }]);
});
