/**
 * Shared schemas and context types for the cloud-resource-audit behaviors.
 * Helper module: it exports no `behavior`, so swamp does not load it as one.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";

export const BEHAVIOR_VERSION = "2026.12.20.1";
export const TYPE_PREFIX = "@swamp-club-scenarios/audit";

/** Instance states that no longer count as live resources. */
export const INACTIVE_STATES: ReadonlySet<string> = new Set([
  "terminated",
  "shutting-down",
]);

/** AWS region code, e.g. us-east-1, eu-west-2, us-gov-west-1, ap-southeast-4. */
export const RegionSchema = z.string().regex(
  /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d{1,2}$/,
  "must be an AWS region code such as us-east-1",
);

export const InstanceSchema = z.object({
  id: z.string(),
  region: z.string(),
  state: z.string(),
  type: z.string(),
  privateIp: z.string().nullable(),
  publicIp: z.string().nullable(),
  /** Every ENI's IPv6 addresses. Optional: older stored data lacks it. */
  ipv6Ips: z.array(z.string()).optional(),
  /** Every ENI's private IPv4s (primary + secondary). Optional for stored data. */
  privateIps: z.array(z.string()).optional(),
  tags: z.record(z.string(), z.string()),
  launchTime: z.string().nullable(),
});
export type Instance = z.infer<typeof InstanceSchema>;

export const DnsRecordSchema = z.object({
  zoneId: z.string(),
  zoneName: z.string(),
  privateZone: z.boolean(),
  name: z.string(),
  type: z.string(),
  ttl: z.number().int().nullable(),
  targets: z.array(z.string()),
  alias: z.boolean(),
});
export type DnsRecord = z.infer<typeof DnsRecordSchema>;

export const HostedZoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  privateZone: z.boolean(),
});
export type HostedZone = z.infer<typeof HostedZoneSchema>;

export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const TagFindingSchema = z.object({
  instanceId: z.string(),
  region: z.string(),
  missingTags: z.array(z.string()),
  severity: SeveritySchema,
});
export type TagFinding = z.infer<typeof TagFindingSchema>;

export const OrphanSchema = z.object({
  resourceId: z.string(),
  kind: z.enum(["dns-without-instance", "instance-without-dns"]),
  details: z.record(z.string(), z.unknown()),
});
export type Orphan = z.infer<typeof OrphanSchema>;

/** Resource written by list-ec2-instances (spec and data name "instances"). */
export const InstancesResourceSchema = z.object({
  regions: z.array(z.string()),
  count: z.number().int(),
  instances: z.array(InstanceSchema),
  fetchedAt: z.string(),
  usage: UsageSchema,
});
export type InstancesResource = z.infer<typeof InstancesResourceSchema>;

/** Resource written by list-dns-records (spec and data name "records"). */
export const RecordsResourceSchema = z.object({
  zones: z.array(HostedZoneSchema),
  count: z.number().int(),
  records: z.array(DnsRecordSchema),
  fetchedAt: z.string(),
  usage: UsageSchema,
});
export type RecordsResource = z.infer<typeof RecordsResourceSchema>;

/** Resource written by validate-tags (spec and data name "tagReport"). */
export const TagReportSchema = z.object({
  requiredTags: z.array(z.string()),
  checked: z.number().int(),
  missingTags: z.record(z.string(), TagFindingSchema),
  generatedAt: z.string(),
  usage: UsageSchema,
});
export type TagReport = z.infer<typeof TagReportSchema>;

/** Resource written by compare-dns (spec and data name "comparison"). */
export const ComparisonSchema = z.object({
  orphaned: z.array(OrphanSchema),
  dnsWithoutInstance: z.number().int(),
  instancesWithoutDns: z.number().int(),
  generatedAt: z.string(),
  usage: UsageSchema,
});
export type Comparison = z.infer<typeof ComparisonSchema>;

export interface Logger {
  info(msg: string, ...args: unknown[]): void;
}

export type WriteResource = (
  specName: string,
  name: string,
  data: Record<string, unknown>,
) => Promise<{ name: string }>;

export type ReadModelData = (
  modelName: string,
  specName?: string,
) => Promise<{ attributes: unknown }[]>;

/** Only the context fields the audit methods use. */
export interface AuditContext<G> {
  readonly globalArgs: G;
  readonly logger: Logger;
  readonly writeResource: WriteResource;
  readonly readModelData?: ReadModelData;
  readonly signal?: AbortSignal;
}

/**
 * Reads the latest record of one spec from another behavior and validates it.
 * Throws a clear error when the data is missing or malformed (fail fast).
 */
export async function readLatest<S extends z.ZodTypeAny>(
  read: ReadModelData | undefined,
  behaviorName: string,
  spec: string,
  schema: S,
): Promise<z.infer<S>> {
  if (!read) {
    throw new Error("context.readModelData is unavailable in this context");
  }
  const records = await read(behaviorName, spec);
  if (records.length === 0) {
    throw new Error(
      `No "${spec}" data found for behavior "${behaviorName}". Run it first (workflow cloud-resource-audit does this).`,
    );
  }
  const parsed = schema.safeParse(records[0].attributes);
  if (!parsed.success) {
    throw new Error(
      `"${spec}" data from behavior "${behaviorName}" is malformed: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}
