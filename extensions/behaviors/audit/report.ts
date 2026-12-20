/**
 * report: compiles the audit summary (totals, missing tags, orphans, findings,
 * recommendations, compliance score) from the four upstream behaviors' data.
 * No AWS calls; `sourceUsage` rolls up the API calls the fetch steps made.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage, mergeUsage, UsageSchema } from "../_shared/usage.ts";
import {
  type AuditContext,
  BEHAVIOR_VERSION,
  type Comparison,
  ComparisonSchema,
  INACTIVE_STATES,
  type InstancesResource,
  InstancesResourceSchema,
  OrphanSchema,
  readLatest,
  type RecordsResource,
  RecordsResourceSchema,
  SeveritySchema,
  TagFindingSchema,
  type TagReport,
  TagReportSchema,
  TYPE_PREFIX,
} from "./types.ts";

const FindingSchema = z.object({
  finding: z.string(),
  severity: SeveritySchema,
  recommendation: z.string(),
  resourceIds: z.array(z.string()),
});
type Finding = z.infer<typeof FindingSchema>;

const SummarySchema = z.object({
  totals: z.object({
    instances: z.number().int(),
    liveInstances: z.number().int(),
    dnsRecords: z.number().int(),
    hostedZones: z.number().int(),
    instancesWithMissingTags: z.number().int(),
    orphaned: z.number().int(),
    dnsWithoutInstance: z.number().int(),
    instancesWithoutDns: z.number().int(),
  }),
  complianceScore: z.number().min(0).max(100),
  regions: z.array(z.string()),
  missingTags: z.record(z.string(), TagFindingSchema),
  orphaned: z.array(OrphanSchema),
  findings: z.array(FindingSchema),
  recommendations: z.array(z.string()),
  sourceUsage: UsageSchema,
  generatedAt: z.string(),
  usage: UsageSchema,
});
export type Summary = z.infer<typeof SummarySchema>;

const GlobalArgsSchema = z.object({
  ec2Behavior: z.string().min(1).default("audit-ec2"),
  dnsBehavior: z.string().min(1).default("audit-dns"),
  tagsBehavior: z.string().min(1).default("audit-tags"),
  compareBehavior: z.string().min(1).default("audit-compare"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

export interface AuditInputs {
  readonly ec2: InstancesResource;
  readonly dns: RecordsResource;
  readonly tags: TagReport;
  readonly comparison: Comparison;
}

function tagFindings(tags: TagReport): Finding[] {
  const findings = Object.values(tags.missingTags);
  const required = tags.requiredTags.join(", ");
  return (["high", "medium"] as const)
    .map((severity) => ({
      severity,
      ids: findings.filter((f) => f.severity === severity).map((f) =>
        f.instanceId
      ),
    }))
    .filter((g) => g.ids.length > 0)
    .map(({ severity, ids }) => ({
      finding: `${ids.length} instance(s) ${
        severity === "high" ? "have none" : "are missing some"
      } of the required tags (${required})`,
      severity,
      recommendation: `Tag ${
        ids.join(", ")
      } with ${required}; enforce via IaC default tags or an AWS Organizations tag policy.`,
      resourceIds: ids,
    }));
}

function orphanFindings(cmp: Comparison): Finding[] {
  const dangling = cmp.orphaned.filter((o) =>
    o.kind === "dns-without-instance"
  );
  const byZone = (priv: boolean) =>
    dangling.filter((o) => o.details.privateZone === priv).map((o) =>
      o.resourceId
    );
  const bare = cmp.orphaned.filter((o) => o.kind === "instance-without-dns")
    .map((o) => o.resourceId);
  const candidates: Finding[] = [
    {
      finding: `${
        byZone(false).length
      } public DNS record(s) point at IPs no instance owns`,
      severity: "high",
      recommendation: `Delete or repoint ${
        byZone(false).join(", ")
      }: a dangling public record risks subdomain takeover.`,
      resourceIds: byZone(false),
    },
    {
      finding: `${
        byZone(true).length
      } private DNS record(s) point at IPs no instance owns`,
      severity: "medium",
      recommendation:
        `Confirm the target is not RDS/ELB/ENI-owned, then delete ${
          byZone(true).join(", ")
        }.`,
      resourceIds: byZone(true),
    },
    {
      finding:
        `${bare.length} running instance(s) have a public IP but no DNS record`,
      severity: "low",
      recommendation: `Add DNS for ${
        bare.join(", ")
      } or remove the public IP if it is not needed.`,
      resourceIds: bare,
    },
  ];
  return candidates.filter((f) => f.resourceIds.length > 0);
}

function complianceScore(inputs: AuditInputs, liveInstances: number): number {
  const ipRecords =
    inputs.dns.records.filter((r) =>
      !r.alias && (r.type === "A" || r.type === "AAAA")
    ).length;
  const checks = liveInstances + ipRecords;
  const issues = Object.keys(inputs.tags.missingTags).length +
    inputs.comparison.orphaned.length;
  if (checks === 0) return 100;
  return Math.max(0, Math.round(1000 * (1 - issues / checks)) / 10);
}

/** Pure: builds the summary from upstream data. Never mutates its inputs. */
export function buildSummary(inputs: AuditInputs): Summary {
  const { ec2, dns, tags, comparison } = inputs;
  const liveInstances =
    ec2.instances.filter((i) => !INACTIVE_STATES.has(i.state)).length;
  const findings = [...tagFindings(tags), ...orphanFindings(comparison)];
  return {
    totals: {
      instances: ec2.instances.length,
      liveInstances,
      dnsRecords: dns.records.length,
      hostedZones: dns.zones.length,
      instancesWithMissingTags: Object.keys(tags.missingTags).length,
      orphaned: comparison.orphaned.length,
      dnsWithoutInstance: comparison.dnsWithoutInstance,
      instancesWithoutDns: comparison.instancesWithoutDns,
    },
    complianceScore: complianceScore(inputs, liveInstances),
    regions: ec2.regions,
    missingTags: tags.missingTags,
    orphaned: comparison.orphaned,
    findings,
    recommendations: findings.map((f) => f.recommendation),
    sourceUsage: [ec2.usage, dns.usage, tags.usage, comparison.usage].reduce(
      mergeUsage,
    ),
    generatedAt: new Date().toISOString(),
    usage: emptyUsage(isMockMode()),
  };
}

export const behavior = {
  type: `${TYPE_PREFIX}/report`,
  version: BEHAVIOR_VERSION,
  globalArguments: GlobalArgsSchema,
  resources: {
    summary: {
      description:
        "Cloud resource audit summary with findings and recommendations",
      schema: SummarySchema,
      lifetime: "infinite",
      garbageCollection: 30,
    },
  },
  methods: {
    generate: {
      description:
        "Compile the audit summary from the latest inventory, DNS, tag and comparison data",
      arguments: z.object({}), // swamp passes globalArgs through method args; unknown keys are stripped, never used
      execute: async (
        _args: Record<string, never>,
        context: AuditContext<GlobalArgs>,
      ) => {
        const g = context.globalArgs;
        const read = context.readModelData;
        const [ec2, dns, tags, comparison] = await Promise.all([
          readLatest(read, g.ec2Behavior, "instances", InstancesResourceSchema),
          readLatest(read, g.dnsBehavior, "records", RecordsResourceSchema),
          readLatest(read, g.tagsBehavior, "tagReport", TagReportSchema),
          readLatest(read, g.compareBehavior, "comparison", ComparisonSchema),
        ]);
        const summary = buildSummary({ ec2, dns, tags, comparison });
        context.logger.info("Audit complete: score {score}, {count} findings", {
          score: summary.complianceScore,
          count: summary.findings.length,
        });
        const handle = await context.writeResource(
          "summary",
          "summary",
          summary,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
