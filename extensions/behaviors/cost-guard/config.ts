/**
 * cost-limits.yaml schema. Validated with zod at load; any problem throws so
 * the calling workflow step fails (fail closed).
 */
import { z } from "zod";
// deno-lint-ignore no-import-prefix -- pinned inline per swamp bundler rule 7; deno.json is not ours to edit
import { parse as parseYaml } from "jsr:@std/yaml@1.3.0";

const PosInt = z.number().int().positive();
const PRICE_KEY = /^[a-z0-9-]+:(\*|[A-Za-z0-9]+)$/;
const WORKFLOW_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const WorkflowLimitsSchema = z.object({
  essential: z.boolean().default(false),
  maxRunsPerHour: PosInt.optional(),
  softRunsPerHour: PosInt.optional(),
  maxRunsPerDay: PosInt.optional(),
  maxLogsBytesPerDay: PosInt.optional(),
  behaviors: z.array(z.string().regex(WORKFLOW_KEY)).default([]),
}).strict().refine(
  (w) =>
    w.softRunsPerHour === undefined || w.maxRunsPerHour === undefined ||
    w.softRunsPerHour <= w.maxRunsPerHour,
  {
    message: "softRunsPerHour must be <= maxRunsPerHour",
    path: ["softRunsPerHour"],
  },
);

/**
 * What the budget is compared with:
 *   account — account-wide Cost Explorer month-to-date + forecast (dedicated accounts).
 *   metered — swamp's own run costs recorded by `meter` (shared accounts).
 */
export const BudgetSourceSchema = z.enum(["account", "metered"]);
export type BudgetSource = z.infer<typeof BudgetSourceSchema>;

const BudgetSchema = z.object({
  source: BudgetSourceSchema.default("account"),
  monthlyUsd: z.number().positive(),
  name: z.string().min(1).max(100).optional(),
  hardCapMtdUsd: z.number().positive(),
  throttleForecastPct: z.number().positive().default(80),
  blockForecastPct: z.number().positive().default(100),
}).strict().refine((b) => b.throttleForecastPct < b.blockForecastPct, {
  message: "throttleForecastPct must be < blockForecastPct",
  path: ["throttleForecastPct"],
});

const MeterSchema = z.object({
  baselineRuns: PosInt.default(10),
  minBaselineRuns: PosInt.default(3),
  spikeMultiplier: z.number().gt(1).default(2),
  minAlertUsd: z.number().nonnegative().default(0.01),
  historyLimit: PosInt.max(1000).default(200),
}).strict();

const ReportSchema = z.object({
  anomalyLookbackHours: PosInt.max(24 * 14).default(24),
  highImpactUsd: z.number().nonnegative().default(100),
  mediumImpactUsd: z.number().nonnegative().default(10),
  topN: PosInt.max(50).default(10),
}).strict();

export const CostLimitsSchema = z.object({
  version: z.literal(1),
  budget: BudgetSchema,
  cache: z.object({ ttlMinutes: PosInt.max(24 * 60).default(60) }).strict()
    .default({ ttlMinutes: 60 }),
  failMode: z.enum(["closed", "open"]).default("closed"),
  meter: MeterSchema.default(MeterSchema.parse({})),
  report: ReportSchema.default(ReportSchema.parse({})),
  pricing: z.object({
    perCallUsd: z.record(z.string().regex(PRICE_KEY), z.number().nonnegative()),
    perGbScannedUsd: z.number().nonnegative(),
  }).strict(),
  /**
   * Billable calls per new data version for behaviors that do not write a
   * `usage` object (e.g. the registry @webframp/aws/cost-explorer behavior).
   */
  externalUsage: z.record(
    z.string().regex(WORKFLOW_KEY),
    z.record(z.string().regex(PRICE_KEY), z.number().int().nonnegative()),
  ).default({}),
  defaults: WorkflowLimitsSchema,
  workflows: z.record(z.string().regex(WORKFLOW_KEY), WorkflowLimitsSchema),
}).strict();

export type CostLimits = z.infer<typeof CostLimitsSchema>;
export type BudgetConfig = CostLimits["budget"];
export type MeterConfig = CostLimits["meter"];
export type ReportConfig = CostLimits["report"];
export type PricingConfig = CostLimits["pricing"];
export type WorkflowLimits = z.infer<typeof WorkflowLimitsSchema> & {
  readonly workflow: string;
  readonly known: boolean;
};

/** Parses and validates YAML text. Throws a readable Error on any problem. */
export function parseCostLimits(text: string): CostLimits {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new Error(
      `cost-limits config is not valid YAML: ${(err as Error).message}`,
    );
  }
  const result = CostLimitsSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new Error(
      `cost-limits config is invalid:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data;
}

export type ReadText = (path: string) => Promise<string>;

export async function loadCostLimits(
  path: string,
  readText: ReadText = Deno.readTextFile,
): Promise<CostLimits> {
  let text: string;
  try {
    text = await readText(path);
  } catch (err) {
    throw new Error(
      `cannot read cost-limits config ${path}: ${(err as Error).message}`,
    );
  }
  return parseCostLimits(text);
}

/** Limits for one workflow, falling back to `defaults` for unlisted ones. */
export function limitsFor(
  config: CostLimits,
  workflow: string,
): WorkflowLimits {
  const listed = config.workflows[workflow];
  return {
    ...(listed ?? config.defaults),
    workflow,
    known: listed !== undefined,
  };
}
