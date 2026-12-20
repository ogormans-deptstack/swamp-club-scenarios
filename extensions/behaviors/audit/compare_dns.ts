/**
 * compare-dns: joins the EC2 inventory with Route53 records in code (not CEL)
 * to find A/AAAA records pointing at IPs (IPv4 or IPv6, primary or secondary)
 * no live instance owns, and live
 * instances with a public IP that no record points at. No AWS calls.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage } from "../_shared/usage.ts";
import {
  type AuditContext,
  BEHAVIOR_VERSION,
  ComparisonSchema,
  type DnsRecord,
  INACTIVE_STATES,
  type Instance,
  InstancesResourceSchema,
  type Orphan,
  readLatest,
  RecordsResourceSchema,
  TYPE_PREFIX,
} from "./types.ts";

const IP_RECORD_TYPES = new Set(["A", "AAAA"]);

const GlobalArgsSchema = z.object({
  ec2Behavior: z.string().min(1).default("audit-ec2").describe(
    "list-ec2-instances behavior instance to read",
  ),
  dnsBehavior: z.string().min(1).default("audit-dns").describe(
    "list-dns-records behavior instance to read",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Every address an instance owns: public/primary IPv4, all ENI private IPv4s and IPv6s. */
const ipsOf = (i: Instance): string[] => [
  ...[i.publicIp, i.privateIp].filter((ip): ip is string => ip !== null),
  ...(i.privateIps ?? []),
  ...(i.ipv6Ips ?? []),
];

function danglingRecords(
  liveIps: ReadonlySet<string>,
  ipRecords: readonly DnsRecord[],
): Orphan[] {
  return ipRecords
    .filter((r) => !r.targets.some((t) => liveIps.has(t)))
    .map((r) => ({
      resourceId: r.name,
      kind: "dns-without-instance" as const,
      details: {
        type: r.type,
        zoneId: r.zoneId,
        zoneName: r.zoneName,
        privateZone: r.privateZone,
        targets: r.targets,
      },
    }));
}

function unnamedInstances(
  live: readonly Instance[],
  referenced: ReadonlySet<string>,
): Orphan[] {
  return live
    .filter((i) => i.state === "running" && i.publicIp !== null)
    .filter((i) => !ipsOf(i).some((ip) => referenced.has(ip)))
    .map((i) => ({
      resourceId: i.id,
      kind: "instance-without-dns" as const,
      details: {
        region: i.region,
        name: i.tags.Name ?? null,
        publicIp: i.publicIp,
        privateIp: i.privateIp,
      },
    }));
}

/** Pure join: both orphan kinds, dangling DNS first. Never mutates its inputs. */
export function compareDns(
  instances: readonly Instance[],
  records: readonly DnsRecord[],
): Orphan[] {
  const live = instances.filter((i) => !INACTIVE_STATES.has(i.state));
  const liveIps = new Set(live.flatMap(ipsOf));
  const ipRecords = records.filter((r) =>
    !r.alias && IP_RECORD_TYPES.has(r.type)
  );
  const referenced = new Set(ipRecords.flatMap((r) => r.targets));
  return [
    ...danglingRecords(liveIps, ipRecords),
    ...unnamedInstances(live, referenced),
  ];
}

export const behavior = {
  type: `${TYPE_PREFIX}/compare-dns`,
  version: BEHAVIOR_VERSION,
  globalArguments: GlobalArgsSchema,
  resources: {
    comparison: {
      description: "Orphaned DNS records and instances without DNS",
      schema: ComparisonSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    compare: {
      description:
        "Cross-reference the latest EC2 inventory with the latest DNS records",
      arguments: z.object({}), // swamp passes globalArgs through method args; unknown keys are stripped, never used
      execute: async (
        _args: Record<string, never>,
        context: AuditContext<GlobalArgs>,
      ) => {
        const { ec2Behavior, dnsBehavior } = context.globalArgs;
        const [ec2, dns] = await Promise.all([
          readLatest(
            context.readModelData,
            ec2Behavior,
            "instances",
            InstancesResourceSchema,
          ),
          readLatest(
            context.readModelData,
            dnsBehavior,
            "records",
            RecordsResourceSchema,
          ),
        ]);
        const orphaned = compareDns(ec2.instances, dns.records);
        const dnsWithoutInstance =
          orphaned.filter((o) => o.kind === "dns-without-instance").length;
        context.logger.info(
          "{dangling} dangling DNS records, {bare} instances without DNS",
          {
            dangling: dnsWithoutInstance,
            bare: orphaned.length - dnsWithoutInstance,
          },
        );
        const handle = await context.writeResource("comparison", "comparison", {
          orphaned,
          dnsWithoutInstance,
          instancesWithoutDns: orphaned.length - dnsWithoutInstance,
          generatedAt: new Date().toISOString(),
          usage: emptyUsage(isMockMode()),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
