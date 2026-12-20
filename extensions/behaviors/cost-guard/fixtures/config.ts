/** Small, self-contained cost-limits config used by unit tests. */
export const VALID_CONFIG_YAML = `
version: 1
budget:
  monthlyUsd: 100
  hardCapMtdUsd: 95
  throttleForecastPct: 80
  blockForecastPct: 100
failMode: closed
pricing:
  perCallUsd:
    "ce:*": 0.01
    "secretsmanager:*": 0.000005
    "secretsmanager:GetRandomPassword": 0
  perGbScannedUsd: 0.005
defaults:
  maxRunsPerHour: 6
workflows:
  wf-a:
    maxRunsPerHour: 4
    softRunsPerHour: 3
    maxLogsBytesPerDay: 1000
    behaviors: [beh-one, beh-two]
  wf-essential:
    essential: true
    maxRunsPerHour: 2
  wf-daily:
    maxRunsPerDay: 2
`;
