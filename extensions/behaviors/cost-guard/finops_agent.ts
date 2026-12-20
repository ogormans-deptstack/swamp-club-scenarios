/**
 * AWS Ops Agent for FinOps (preview, formerly AWS FinOps Agent) integration seam.
 *
 * As of 2026-12-20 there is NO published AWS SDK client for this service
 * (no @aws-sdk/client-finops-agent on npm) and no public API reference.
 * Confirmed: IAM service prefix `finops-agent`, service principal
 * `finops-agent.amazonaws.com`, resource ARN `arn:aws:finops-agent:*:*:agentspace/*`,
 * region us-east-1 only. The IAM setup guide lists operator actions such as
 * ListTasks / GetTask / ListArtifacts / GetArtifactContent / ListRecords /
 * ListAutomations — their request/response shapes are UNCONFIRMED.
 * See docs/cost-guard.md "AWS Ops Agent for FinOps (preview)".
 */
import type { FinOpsFinding } from "./finops_types.ts";
import { MOCK_FINOPS_FINDINGS } from "./fixtures/finops.ts";

export interface FinOpsAgentClient {
  /** Findings (anomaly investigations, recommendations, reports) since `since`. */
  listFindings(since: Date): Promise<FinOpsFinding[]>;
}

export class FinOpsAgentUnavailableError extends Error {
  override readonly name = "FinOpsAgentUnavailableError";
}

/** Mock: fixture findings, no network. */
export function createMockFinOpsAgentClient(
  findings: readonly FinOpsFinding[] = MOCK_FINOPS_FINDINGS,
): FinOpsAgentClient {
  return { listFindings: () => Promise.resolve([...findings]) };
}

/**
 * TODO(finops-agent-sdk): replace once AWS publishes an SDK client / API
 * reference for `finops-agent`. Expected shape (UNCONFIRMED): list recent tasks
 * or artifacts in an agent space (finops-agent:ListTasks / ListArtifacts) and
 * map each to a FinOpsFinding. Until then live mode reports the source as
 * "unavailable" instead of guessing at an API.
 */
export function createUnconfirmedFinOpsAgentClient(
  agentSpaceArn?: string,
): FinOpsAgentClient {
  return {
    listFindings: () =>
      Promise.reject(
        new FinOpsAgentUnavailableError(
          "AWS Ops Agent for FinOps has no public SDK/API yet (preview); " +
            `agent space ${agentSpaceArn ?? "(not configured)"} not queried`,
        ),
      ),
  };
}
