/** Mock-mode data for finops-report. Shapes match finops_types.ts. */
import type {
  Anomaly,
  ComputeOptimizerSummary,
  CostDriver,
  FinOpsFinding,
  Recommendation,
} from "../finops_types.ts";

export const MOCK_ANOMALIES: readonly Anomaly[] = [
  {
    id: "anomaly-mock-1",
    startDate: "2026-12-19",
    service: "AmazonCloudWatch",
    region: "us-east-1",
    usageType: "USE1-DataScanned-Bytes",
    accountId: "111122223333",
    totalImpactUsd: 142.5,
    maxImpactUsd: 61.2,
  },
  {
    id: "anomaly-mock-2",
    startDate: "2026-12-19",
    service: "AWS Secrets Manager",
    region: "us-east-1",
    totalImpactUsd: 4.1,
    maxImpactUsd: 2.3,
  },
];

export const MOCK_RECOMMENDATIONS: readonly Recommendation[] = [
  {
    id: "coh-mock-1",
    resourceId: "i-0abc123mock",
    resourceType: "Ec2Instance",
    actionType: "Rightsize",
    estimatedMonthlySavingsUsd: 38.4,
    region: "us-east-1",
    effort: "Medium",
  },
  {
    id: "coh-mock-2",
    resourceId: "vol-0def456mock",
    resourceType: "EbsVolume",
    actionType: "Delete",
    estimatedMonthlySavingsUsd: 8.0,
    region: "us-east-1",
    effort: "VeryLow",
  },
];

export const MOCK_COMPUTE_SUMMARIES: readonly ComputeOptimizerSummary[] = [
  {
    resourceType: "Ec2Instance",
    estimatedMonthlySavingsUsd: 52.1,
    findings: { Overprovisioned: 3, Optimized: 11, Underprovisioned: 0 },
  },
];

export const MOCK_FINOPS_FINDINGS: readonly FinOpsFinding[] = [
  {
    id: "finops-mock-1",
    kind: "anomaly-investigation",
    title: "CloudWatch Logs Insights spend up 4x",
    summary:
      "Mock investigation: health-logs query window widened from 15m to 24h on 2026-12-19.",
    impactUsd: 142.5,
    createdAt: "2026-12-19T18:00:00.000Z",
  },
];

export const MOCK_COST_DRIVERS: readonly CostDriver[] = [
  {
    service: "Amazon Elastic Compute Cloud - Compute",
    usageType: "BoxUsage:t3.large",
    amount: 121.4,
    unit: "USD",
  },
  {
    service: "AmazonCloudWatch",
    usageType: "USE1-DataScanned-Bytes",
    amount: 64.9,
    unit: "USD",
  },
];
