/** Reads every FinOps source independently; one failing source never sinks the report. */
import { z } from "zod";
import { emptyUsage, recordCall, type Usage } from "../_shared/usage.ts";
import type { ReportConfig } from "./config.ts";
import {
  type FinOpsAgentClient,
  FinOpsAgentUnavailableError,
} from "./finops_agent.ts";
import type { CostDriver, FinOpsSources } from "./finops_types.ts";
import {
  type FinOpsItem,
  itemsFromAnomalies,
  itemsFromComputeSummaries,
  itemsFromFindings,
  itemsFromRecommendations,
  type SectionStatus,
  type SourceName,
} from "./finops_summary.ts";
import {
  MOCK_ANOMALIES,
  MOCK_COMPUTE_SUMMARIES,
  MOCK_COST_DRIVERS,
  MOCK_RECOMMENDATIONS,
} from "./fixtures/finops.ts";
import type { DataRecord } from "./runtime.ts";

export const RECOMMENDATIONS_PAGE = 50;

export function createMockFinOpsSources(): FinOpsSources {
  return {
    anomalies: () => Promise.resolve([...MOCK_ANOMALIES]),
    recommendations: () => Promise.resolve([...MOCK_RECOMMENDATIONS]),
    computeSummaries: () => Promise.resolve([...MOCK_COMPUTE_SUMMARIES]),
  };
}

interface Section {
  readonly items: FinOpsItem[];
  readonly status: SectionStatus;
}

async function section(
  source: SourceName,
  load: () => Promise<FinOpsItem[]>,
): Promise<Section> {
  try {
    const items = await load();
    return { items, status: { source, status: "ok", count: items.length } };
  } catch (err) {
    const status = err instanceof FinOpsAgentUnavailableError
      ? "unavailable"
      : "error";
    return {
      items: [],
      status: { source, status, count: 0, error: (err as Error).message },
    };
  }
}

export interface CollectInput {
  readonly sources: FinOpsSources;
  readonly agent: FinOpsAgentClient;
  readonly report: ReportConfig;
  readonly now: Date;
  readonly mocked: boolean;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Runs all API-backed sections in parallel and records billable calls. */
export async function collectSections(
  input: CollectInput,
): Promise<{ sections: Section[]; usage: Usage }> {
  const { sources, agent, report, now } = input;
  const since = new Date(
    now.getTime() - report.anomalyLookbackHours * 3_600_000,
  );
  const sections = await Promise.all([
    section(
      "finops-agent",
      async () => itemsFromFindings(await agent.listFindings(since), report),
    ),
    section(
      "anomaly-detection",
      async () =>
        itemsFromAnomalies(
          await sources.anomalies(ymd(since), ymd(now)),
          report,
        ),
    ),
    section(
      "cost-optimization-hub",
      async () =>
        itemsFromRecommendations(
          await sources.recommendations(RECOMMENDATIONS_PAGE),
          report,
        ),
    ),
    section(
      "compute-optimizer",
      async () =>
        itemsFromComputeSummaries(await sources.computeSummaries(), report),
    ),
  ]);
  const usage = [
    "ce:GetAnomalies",
    "cost-optimization-hub:ListRecommendations",
    "compute-optimizer:GetRecommendationSummaries",
  ].reduce((u, op) => recordCall(u, op), emptyUsage(input.mocked));
  return { sections, usage };
}

const CostDriversSchema = z.object({
  drivers: z.array(z.object({
    service: z.string(),
    usageType: z.string(),
    amount: z.number(),
    unit: z.string(),
  })),
  fetchedAt: z.iso.datetime(),
});

/**
 * Reads the newest `costDrivers` record written by @webframp/aws/cost-explorer
 * get_top_cost_drivers (CLAUDE.md rule 3: reuse data, don't re-query).
 */
export function costDriversFrom(
  records: readonly DataRecord[],
  now: Date,
  maxAgeHours: number,
  mocked: boolean,
): { drivers: CostDriver[]; status: SectionStatus } {
  const parsed = records.flatMap((r) => {
    const p = CostDriversSchema.safeParse(r.attributes);
    return p.success ? [p.data] : [];
  }).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
  const newest = parsed[0];
  if (!newest) {
    return mocked
      ? {
        drivers: [...MOCK_COST_DRIVERS],
        status: {
          source: "cost-explorer",
          status: "ok",
          count: MOCK_COST_DRIVERS.length,
        },
      }
      : {
        drivers: [],
        status: {
          source: "cost-explorer",
          status: "unavailable",
          count: 0,
          error: "no costDrivers data",
        },
      };
  }
  const ageH = (now.getTime() - Date.parse(newest.fetchedAt)) / 3_600_000;
  const status = ageH > maxAgeHours ? "stale" : "ok";
  const error = status === "stale"
    ? `costDrivers is ${ageH.toFixed(1)}h old`
    : undefined;
  return {
    drivers: newest.drivers,
    status: {
      source: "cost-explorer",
      status,
      count: newest.drivers.length,
      error,
    },
  };
}
