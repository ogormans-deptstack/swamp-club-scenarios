/** Normalised, source-independent shapes used by the finops-report behavior. */

export interface Anomaly {
  readonly id: string;
  readonly startDate: string;
  readonly endDate?: string;
  readonly service?: string;
  readonly region?: string;
  readonly usageType?: string;
  readonly accountId?: string;
  readonly totalImpactUsd: number;
  readonly maxImpactUsd: number;
}

export interface Recommendation {
  readonly id: string;
  readonly resourceId: string;
  readonly resourceType?: string;
  readonly actionType: string;
  readonly estimatedMonthlySavingsUsd: number;
  readonly region?: string;
  readonly accountId?: string;
  readonly effort?: string;
}

export interface ComputeOptimizerSummary {
  readonly resourceType: string;
  readonly estimatedMonthlySavingsUsd: number;
  readonly findings: Readonly<Record<string, number>>;
}

/** A finding from AWS Ops Agent for FinOps (preview). Shape is ours, not AWS's. */
export interface FinOpsFinding {
  readonly id: string;
  readonly kind:
    | "anomaly-investigation"
    | "recommendation"
    | "report"
    | "other";
  readonly title: string;
  readonly summary: string;
  readonly impactUsd?: number;
  readonly createdAt: string;
}

/** costDrivers resource written by @webframp/aws/cost-explorer get_top_cost_drivers. */
export interface CostDriver {
  readonly service: string;
  readonly usageType: string;
  readonly amount: number;
  readonly unit: string;
}

/** Read-only AWS cost-management sources (Cost Anomaly Detection, COH, Compute Optimizer). */
export interface FinOpsSources {
  anomalies(startDate: string, endDate: string): Promise<Anomaly[]>;
  recommendations(maxResults: number): Promise<Recommendation[]>;
  computeSummaries(): Promise<ComputeOptimizerSummary[]>;
}
