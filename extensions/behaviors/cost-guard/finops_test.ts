import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior } from "./finops_report.ts";
import type { ReportDeps } from "./finops_report.ts";
import {
  createMockFinOpsAgentClient,
  createUnconfirmedFinOpsAgentClient,
} from "./finops_agent.ts";
import { costDriversFrom, createMockFinOpsSources } from "./finops_collect.ts";
import {
  type FinOpsItem,
  formatSummary,
  prioritize,
  severityFor,
} from "./finops_summary.ts";
import type { FinOpsSources } from "./finops_types.ts";
import type { DataRecord } from "./runtime.ts";
import { parseCostLimits } from "./config.ts";
import { VALID_CONFIG_YAML } from "./fixtures/config.ts";

const NOW = new Date("2026-12-20T10:00:00.000Z");
const report = parseCostLimits(VALID_CONFIG_YAML).report;

const item = (over: Partial<FinOpsItem>): FinOpsItem => ({
  source: "anomaly-detection",
  kind: "anomaly",
  id: "x",
  title: "t",
  impactUsd: 1,
  severity: "low",
  ...over,
});

Deno.test("severityFor: thresholds are inclusive", () => {
  assertEquals(severityFor(100, report), "high");
  assertEquals(severityFor(99.99, report), "medium");
  assertEquals(severityFor(10, report), "medium");
  assertEquals(severityFor(9.99, report), "low");
});

Deno.test("prioritize: severity, then anomalies before savings, then impact; capped", () => {
  const out = prioritize([
    item({
      id: "save-high",
      kind: "savings",
      severity: "high",
      impactUsd: 500,
    }),
    item({
      id: "anom-high",
      kind: "anomaly",
      severity: "high",
      impactUsd: 150,
    }),
    item({ id: "low", severity: "low", impactUsd: 1 }),
    item({ id: "med", severity: "medium", impactUsd: 50 }),
  ], 3);
  assertEquals(out.map((i) => i.id), ["anom-high", "save-high", "med"]);
});

Deno.test("costDriversFrom: newest valid record, stale detection, mock fallback", () => {
  const rec = (fetchedAt: string, amount: number): DataRecord => ({
    name: "30d",
    version: 1,
    attributes: {
      drivers: [{ service: "EC2", usageType: "Box", amount, unit: "USD" }],
      fetchedAt,
    },
  });
  const fresh = costDriversFrom(
    [rec("2026-12-19T10:00:00.000Z", 1), rec("2026-12-20T09:00:00.000Z", 2)],
    NOW,
    26,
    false,
  );
  assertEquals(fresh.drivers[0].amount, 2);
  assertEquals(fresh.status.status, "ok");
  const stale = costDriversFrom(
    [rec("2026-12-17T00:00:00.000Z", 1)],
    NOW,
    26,
    false,
  );
  assertEquals(stale.status.status, "stale");
  assertEquals(
    costDriversFrom([], NOW, 26, false).status.status,
    "unavailable",
  );
  assertEquals(costDriversFrom([], NOW, 26, true).status.status, "ok");
});

Deno.test("unconfirmed FinOps agent client reports unavailable rather than guessing", async () => {
  const c = createUnconfirmedFinOpsAgentClient();
  let name = "";
  await c.listFindings(NOW).catch((e) => (name = e.name));
  assertEquals(name, "FinOpsAgentUnavailableError");
});

function harness(records: Record<string, DataRecord[]> = {}) {
  const t = createModelTestContext({
    globalArgs: {
      configPath: "config/cost-limits.yaml",
      region: "us-east-1",
      costExplorerBehavior: "cost-explorer",
      costDriversMaxAgeHours: 26,
    },
  });
  const context = {
    ...t.context,
    readModelData: (n: string) => Promise.resolve(records[n] ?? []),
  };
  return { context, written: t.getWrittenResources };
}

const deps = (over: Partial<ReportDeps> = {}): Partial<ReportDeps> => ({
  now: () => NOW,
  mock: true,
  readText: () => Promise.resolve(VALID_CONFIG_YAML),
  ...over,
});

const summarize = behavior.methods.summarize.execute;
type Ctx = Parameters<typeof summarize>[1];

Deno.test("finops-report: mock mode merges all sources and posts (mocked) to Slack", async () => {
  const h = harness();
  await summarize(
    { postToSlack: true, _deps: deps() },
    h.context as unknown as Ctx,
  );
  const s = h.written()[0].data as Record<string, unknown>;
  const items = s.items as FinOpsItem[];
  assertEquals(items[0].severity, "high");
  assertEquals(items[0].kind, "anomaly");
  assertEquals((s.totalItems as number) >= 5, true);
  assertEquals(
    (s.usage as { apiCalls: Record<string, number> })
      .apiCalls["ce:GetAnomalies"],
    1,
  );
  assert((s.slack as { mocked: boolean }).mocked);
  assertStringIncludes(s.text as string, "Top cost drivers (account-wide)");
  assertStringIncludes(s.text as string, "account-wide, informational");
});

Deno.test("finops-report: one failing source is isolated and reported", async () => {
  const h = harness();
  const sources: FinOpsSources = {
    ...createMockFinOpsSources(),
    anomalies: () => Promise.reject(new Error("ce throttled")),
  };
  await summarize({
    postToSlack: false,
    _deps: deps({ sources, agent: createUnconfirmedFinOpsAgentClient() }),
  }, h.context as unknown as Ctx);
  const s = h.written()[0].data as Record<string, unknown>;
  const sections = s.sections as { source: string; status: string }[];
  assertEquals(
    sections.find((x) => x.source === "anomaly-detection")?.status,
    "error",
  );
  assertEquals(
    sections.find((x) => x.source === "finops-agent")?.status,
    "unavailable",
  );
  assertEquals(s.slack, null);
  assertStringIncludes(s.text as string, "Sources not fully read");
  assert((s.items as FinOpsItem[]).length > 0, "other sources still reported");
});

Deno.test("finops-report: uses cost-explorer behavior data when present", async () => {
  const h = harness({
    "cost-explorer": [{
      name: "30d",
      version: 3,
      attributes: {
        drivers: [{
          service: "S3",
          usageType: "Requests",
          amount: 9.5,
          unit: "USD",
        }],
        fetchedAt: NOW.toISOString(),
      },
    }],
  });
  await summarize({
    postToSlack: false,
    _deps: deps({ agent: createMockFinOpsAgentClient([]) }),
  }, h.context as unknown as Ctx);
  const s = h.written()[0].data as { costDrivers: { service: string }[] };
  assertEquals(s.costDrivers[0].service, "S3");
});

Deno.test("formatSummary: empty summary says so", () => {
  const text = formatSummary({
    generatedAt: NOW.toISOString(),
    items: [],
    totalItems: 0,
    costDrivers: [],
    sections: [],
    mocked: false,
  });
  assertStringIncludes(text, "No anomalies");
});
