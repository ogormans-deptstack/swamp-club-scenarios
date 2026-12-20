// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * list-dns-records: every record set in the account's Route53 hosted zones
 * (or a chosen subset). Read-only: ListHostedZones + ListResourceRecordSets.
 * Zones are read one after another to stay under Route53's 5 req/s account limit.
 */
import { z } from "zod";
import {
  type HostedZone as R53Zone,
  ListHostedZonesCommand,
  type ListHostedZonesCommandInput,
  type ListHostedZonesCommandOutput,
  ListResourceRecordSetsCommand,
  type ListResourceRecordSetsCommandInput,
  type ListResourceRecordSetsCommandOutput,
  type ResourceRecordSet,
  Route53Client,
} from "npm:@aws-sdk/client-route-53@3.1185.0";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage, recordCall, type Usage } from "../_shared/usage.ts";
import { assertNextPage, awsError } from "./aws.ts";
import { MOCK_RECORDS, MOCK_ZONES } from "./fixtures.ts";
import {
  type AuditContext,
  BEHAVIOR_VERSION,
  type DnsRecord,
  type HostedZone,
  RecordsResourceSchema,
  TYPE_PREFIX,
} from "./types.ts";

const OP_ZONES = "route53:ListHostedZones";
const OP_RECORDS = "route53:ListResourceRecordSets";

/** The two Route53 calls this behavior makes; tests inject a stub. */
export interface Route53Port {
  listHostedZones(
    input: ListHostedZonesCommandInput,
  ): Promise<ListHostedZonesCommandOutput>;
  listResourceRecordSets(
    input: ListResourceRecordSetsCommandInput,
  ): Promise<ListResourceRecordSetsCommandOutput>;
}

function defaultPort(): Route53Port {
  // Route53 is global; its API endpoint lives in us-east-1.
  const client = new Route53Client({ region: "us-east-1" });
  return {
    listHostedZones: (input) => client.send(new ListHostedZonesCommand(input)),
    listResourceRecordSets: (input) =>
      client.send(new ListResourceRecordSetsCommand(input)),
  };
}

/** Route53 returns FQDNs with a trailing dot and octal escapes (\052 = *). */
export function normalizeName(name: string): string {
  return name.replace(/\\052/g, "*").replace(/\.$/, "").toLowerCase();
}

const stripZonePrefix = (id: string) => id.replace(/^\/hostedzone\//, "");

function toZone(z: R53Zone): HostedZone {
  return {
    id: stripZonePrefix(z.Id ?? ""),
    name: normalizeName(z.Name ?? ""),
    privateZone: z.Config?.PrivateZone ?? false,
  };
}

export function toRecord(rr: ResourceRecordSet, zone: HostedZone): DnsRecord {
  const alias = rr.AliasTarget?.DNSName !== undefined;
  const targets = alias
    ? [normalizeName(rr.AliasTarget?.DNSName ?? "")]
    : (rr.ResourceRecords ?? []).map((r) => r.Value ?? "").filter((v) =>
      v !== ""
    );
  return {
    zoneId: zone.id,
    zoneName: zone.name,
    privateZone: zone.privateZone,
    name: normalizeName(rr.Name ?? ""),
    type: rr.Type ?? "unknown",
    ttl: rr.TTL ?? null,
    targets,
    alias,
  };
}

interface Paged<T> {
  readonly items: readonly T[];
  readonly usage: Usage;
}

async function listZones(
  port: Route53Port,
  usage: Usage,
  marker?: string,
  seen: ReadonlySet<string> = new Set(),
): Promise<Paged<HostedZone>> {
  const out = await port.listHostedZones({ Marker: marker, MaxItems: 100 })
    .catch((err) => Promise.reject(awsError(OP_ZONES, "account", err)));
  const items = (out.HostedZones ?? []).map(toZone);
  const counted = recordCall(usage, OP_ZONES);
  if (!out.IsTruncated || !out.NextMarker) return { items, usage: counted };
  assertNextPage(OP_ZONES, "account", seen, out.NextMarker);
  const rest = await listZones(
    port,
    counted,
    out.NextMarker,
    new Set([...seen, out.NextMarker]),
  );
  return { items: [...items, ...rest.items], usage: rest.usage };
}

type RecordCursor = Pick<
  ListResourceRecordSetsCommandInput,
  "StartRecordName" | "StartRecordType" | "StartRecordIdentifier"
>;

async function listZoneRecords(
  port: Route53Port,
  zone: HostedZone,
  usage: Usage,
  cursor: RecordCursor = {},
  seen: ReadonlySet<string> = new Set(),
): Promise<Paged<DnsRecord>> {
  const out = await port.listResourceRecordSets({
    HostedZoneId: zone.id,
    MaxItems: 300,
    ...cursor,
  })
    .catch((err) =>
      Promise.reject(awsError(OP_RECORDS, `zone ${zone.id}`, err))
    );
  const items = (out.ResourceRecordSets ?? []).map((rr) => toRecord(rr, zone));
  const counted = recordCall(usage, OP_RECORDS);
  if (!out.IsTruncated || !out.NextRecordName) return { items, usage: counted };
  const next = {
    StartRecordName: out.NextRecordName,
    StartRecordType: out.NextRecordType,
    StartRecordIdentifier: out.NextRecordIdentifier,
  };
  const key = JSON.stringify(next);
  assertNextPage(OP_RECORDS, `zone ${zone.id}`, seen, key);
  const rest = await listZoneRecords(
    port,
    zone,
    counted,
    next,
    new Set([...seen, key]),
  );
  return { items: [...items, ...rest.items], usage: rest.usage };
}

function selectZones(
  all: readonly HostedZone[],
  wanted?: readonly string[],
): readonly HostedZone[] {
  if (!wanted) return all;
  const missing = wanted.filter((id) => !all.some((z) => z.id === id));
  if (missing.length > 0) {
    throw new Error(
      `Hosted zone(s) not found in this account: ${missing.join(", ")}`,
    );
  }
  return all.filter((z) => wanted.includes(z.id));
}

export interface DnsResult {
  readonly zones: readonly HostedZone[];
  readonly records: readonly DnsRecord[];
  readonly usage: Usage;
}

/** Lists zones then each selected zone's records, sequentially. */
export async function listRecords(
  port: Route53Port,
  hostedZoneIds: readonly string[] | undefined,
  mocked: boolean,
): Promise<DnsResult> {
  const zoneList = await listZones(port, emptyUsage(mocked));
  const zones = selectZones(zoneList.items, hostedZoneIds);
  const start: Paged<DnsRecord> = { items: [], usage: zoneList.usage };
  const all = await zones.reduce(async (accP, zone) => {
    const acc = await accP;
    const page = await listZoneRecords(port, zone, acc.usage);
    return { items: [...acc.items, ...page.items], usage: page.usage };
  }, Promise.resolve(start));
  return { zones, records: all.items, usage: all.usage };
}

function mockRecords(hostedZoneIds?: readonly string[]): DnsResult {
  const zones = selectZones(MOCK_ZONES, hostedZoneIds);
  const usage = zones.reduce(
    (u) => recordCall(u, OP_RECORDS),
    recordCall(emptyUsage(true), OP_ZONES),
  );
  const records = MOCK_RECORDS.filter((r) =>
    zones.some((z) => z.id === r.zoneId)
  );
  return { zones, records, usage };
}

const ListArgsSchema = z.object({
  hostedZoneIds: z.array(
    z.string().transform(stripZonePrefix).pipe(
      z.string().regex(/^Z[A-Z0-9]+$/, "must be a Route53 hosted zone id"),
    ),
  ).min(1).optional().describe(
    "Only these hosted zones (default: every zone in the account)",
  ),
}).strict();
type ListArgs = z.infer<typeof ListArgsSchema> & { _route53Port?: Route53Port };

export const behavior = {
  type: `${TYPE_PREFIX}/list-dns-records`,
  version: BEHAVIOR_VERSION,
  globalArguments: z.object({}),
  resources: {
    records: {
      description: "Route53 hosted zones and their record sets, plus API usage",
      schema: RecordsResourceSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List Route53 record sets across hosted zones (read-only, paginated)",
      arguments: ListArgsSchema,
      execute: async (
        args: ListArgs,
        context: AuditContext<Record<string, unknown>>,
      ) => {
        const mocked = isMockMode();
        const { zones, records, usage } = mocked
          ? mockRecords(args.hostedZoneIds)
          : await listRecords(
            args._route53Port ?? defaultPort(),
            args.hostedZoneIds,
            false,
          );
        context.logger.info(
          "Found {count} records in {zones} zones (mock={mock})",
          {
            count: records.length,
            zones: zones.length,
            mock: mocked,
          },
        );
        const handle = await context.writeResource("records", "records", {
          zones,
          count: records.length,
          records,
          fetchedAt: new Date().toISOString(),
          usage,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
