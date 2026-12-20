/** Arguments and dependency resolution for the cost-guard behavior. */
import { z } from "zod";
import type { CostLimits } from "./config.ts";
import { type CostDataClient, createMockCostClient } from "./cost_data.ts";
import { costDataClientFrom, createAwsSenders } from "./aws_clients.ts";
import {
  type BaseDeps,
  baseDeps,
  ConfigPath,
  type MethodContext,
  Region,
  SlackWebhook,
  WORKFLOW_NAME,
} from "./runtime.ts";

export const GuardGlobalArgsSchema = z.object({
  configPath: ConfigPath,
  region: Region,
  accountId: z.string().regex(/^\d{12}$/).optional()
    .describe(
      "Account owning the AWS Budgets budget named in cost-limits.yaml",
    ),
  slackWebhookUrl: SlackWebhook.describe(
    "Use a vault expression, never a literal",
  ),
});
export type GuardGlobalArgs = z.infer<typeof GuardGlobalArgsSchema>;

export const WorkflowArgSchema = z.object({
  workflow: z.string().regex(WORKFLOW_NAME).describe(
    "Calling workflow name, a key in cost-limits.yaml",
  ),
});

export interface GuardDeps extends BaseDeps {
  /** Overrides the cost client (tests). Otherwise mock fixtures or live AWS. */
  readonly costClient?: CostDataClient;
}

export type GuardArgs = z.infer<typeof WorkflowArgSchema> & {
  readonly _deps?: Partial<GuardDeps>;
};
export type GuardContext = MethodContext<GuardGlobalArgs>;

export function guardDeps(over: Partial<GuardDeps> | undefined): GuardDeps {
  return { ...baseDeps(over), costClient: over?.costClient };
}

/** Mock fixtures in mock mode; live SDK clients (default credential chain) otherwise. */
export function costClientFor(
  deps: GuardDeps,
  g: GuardGlobalArgs,
  cfg: CostLimits,
): CostDataClient {
  if (deps.costClient) return deps.costClient;
  if (deps.mock) return createMockCostClient();
  /* c8 ignore next 2 -- live AWS only */
  const s = createAwsSenders(g.region);
  return costDataClientFrom(s.ce, s.budgets, {
    accountId: g.accountId,
    budgetName: cfg.budget.name,
  });
}

/** Validates the workflow argument (defence in depth: swamp also validates). */
export function parseWorkflow(args: GuardArgs): string {
  return WorkflowArgSchema.parse({ workflow: args.workflow }).workflow;
}
