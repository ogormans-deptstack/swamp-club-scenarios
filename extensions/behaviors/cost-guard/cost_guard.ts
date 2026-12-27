/**
 * @swamp-club-scenarios/cost-guard/cost-guard
 *
 * Layer 1 cost control for every workflow:
 *   preflight — job 0: allow / throttle / block from budget, forecast and run rate.
 *   meter     — last job: price the run from `usage` data, alert on spikes.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";
import { CostSnapshotSchema } from "./cost_data.ts";
import { GuardGlobalArgsSchema, WorkflowArgSchema } from "./guard_args.ts";
import { meter } from "./guard_meter.ts";
import { preflight } from "./guard_preflight.ts";
import { RunRecordSchema } from "./meter.ts";

const Num = z.number().nullable();

const DecisionSchema = z.object({
  workflow: z.string(),
  decision: z.enum(["allow", "throttle", "block"]),
  reasons: z.array(z.string()),
  monthToDateUsd: Num,
  forecastUsd: Num,
  budgetUsd: Num,
  runsInLastHour: z.number(),
  runsToday: z.number(),
  bytesToday: z.number(),
  checkedAt: z.string(),
  costDataSource: z.enum(["cache", "live", "unavailable"]),
  spendSource: z.enum(["account", "metered"]).optional(),
  usage: UsageSchema,
}).passthrough();

export const behavior = {
  type: "@swamp-club-scenarios/cost-guard/cost-guard",
  version: "2026.12.20.1",
  description:
    "Pre-run budget/rate guard and post-run cost meter for swamp workflows",
  globalArguments: GuardGlobalArgsSchema,
  resources: {
    decision: {
      description:
        "Latest preflight decision for one workflow (instance decision-<workflow>)",
      schema: DecisionSchema,
      lifetime: "30d" as const,
      garbageCollection: 50,
    },
    costCache: {
      description:
        "Cached spend snapshot, account (Cost Explorer + Budgets) or swamp metered (instance cost-snapshot)",
      schema: CostSnapshotSchema,
      lifetime: "7d" as const,
      garbageCollection: 24,
    },
    runLedger: {
      description:
        "Admitted run timestamps for one workflow (instance runs-<workflow>, or mock-runs-<workflow> in mock mode)",
      schema: z.object({ workflow: z.string(), runs: z.array(z.string()) }),
      lifetime: "7d" as const,
      garbageCollection: 5,
    },
    meterRun: {
      description:
        "Metered run history for one workflow (instance meter-<workflow>)",
      schema: z.object({
        workflow: z.string(),
        runs: z.array(RunRecordSchema),
        latest: RunRecordSchema,
      }).passthrough(),
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    preflight: {
      description:
        "Decide allow / throttle / block for a workflow run (run as job 0)",
      arguments: WorkflowArgSchema,
      execute: preflight,
    },
    meter: {
      description:
        "Price the workflow run from behaviors' usage data and alert on spikes (run last)",
      arguments: WorkflowArgSchema,
      execute: meter,
    },
  },
};
