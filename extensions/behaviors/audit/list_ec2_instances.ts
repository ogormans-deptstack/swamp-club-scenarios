// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * list-ec2-instances: inventory EC2 instances across regions in one method
 * (fan-out inside the method, one behavior lock). Read-only: DescribeInstances only.
 */
import { z } from "zod";
import {
  DescribeInstancesCommand,
  type DescribeInstancesCommandInput,
  type DescribeInstancesCommandOutput,
  EC2Client,
  type Instance as Ec2Instance,
} from "npm:@aws-sdk/client-ec2@3.1185.0";
import { isMockMode } from "../_shared/mock.ts";
import {
  emptyUsage,
  mergeUsage,
  recordCall,
  type Usage,
} from "../_shared/usage.ts";
import { assertNextPage, awsError } from "./aws.ts";
import { MOCK_INSTANCES } from "./fixtures.ts";
import {
  type AuditContext,
  BEHAVIOR_VERSION,
  type Instance,
  InstancesResourceSchema,
  RegionSchema,
  TYPE_PREFIX,
} from "./types.ts";

const OP = "ec2:DescribeInstances";
export const DEFAULT_REGIONS = ["us-east-1", "us-west-2", "eu-west-1"];

/** The one EC2 call this behavior makes; tests inject a stub. */
export interface Ec2Port {
  describeInstances(
    input: DescribeInstancesCommandInput,
  ): Promise<DescribeInstancesCommandOutput>;
}
export type Ec2PortFactory = (region: string) => Ec2Port;

const defaultPortFactory: Ec2PortFactory = (region) => {
  const client = new EC2Client({ region });
  return {
    describeInstances: (input) =>
      client.send(new DescribeInstancesCommand(input)),
  };
};

/** Non-empty values of one field across every ENI, first-seen order, deduped. */
function eniIps(
  raw: Ec2Instance,
  pick: (
    eni: NonNullable<Ec2Instance["NetworkInterfaces"]>[number],
  ) => readonly (string | undefined)[],
): string[] {
  const all = (raw.NetworkInterfaces ?? []).flatMap(pick);
  return [...new Set(all.filter((ip): ip is string => !!ip))];
}

export function toInstance(raw: Ec2Instance, region: string): Instance {
  const tags = Object.fromEntries(
    (raw.Tags ?? []).filter((t) => t.Key !== undefined).map((
      t,
    ) => [t.Key as string, t.Value ?? ""]),
  );
  return {
    id: raw.InstanceId ?? "unknown",
    region,
    state: raw.State?.Name ?? "unknown",
    type: raw.InstanceType ?? "unknown",
    privateIp: raw.PrivateIpAddress ?? null,
    publicIp: raw.PublicIpAddress ?? null,
    ipv6Ips: eniIps(
      raw,
      (e) => (e.Ipv6Addresses ?? []).map((a) => a.Ipv6Address),
    ),
    privateIps: eniIps(
      raw,
      (e) => (e.PrivateIpAddresses ?? []).map((a) => a.PrivateIpAddress),
    ),
    tags,
    launchTime: raw.LaunchTime ? new Date(raw.LaunchTime).toISOString() : null,
  };
}

interface RegionResult {
  readonly instances: readonly Instance[];
  readonly usage: Usage;
}

async function describeRegion(
  port: Ec2Port,
  region: string,
  usage: Usage,
  token?: string,
  seen: ReadonlySet<string> = new Set(),
): Promise<RegionResult> {
  const out = await port.describeInstances({
    MaxResults: 1000,
    NextToken: token,
  })
    .catch((err) => Promise.reject(awsError(OP, region, err)));
  const instances = (out.Reservations ?? []).flatMap((r) => r.Instances ?? [])
    .map((i) => toInstance(i, region));
  const counted = recordCall(usage, OP);
  if (!out.NextToken) return { instances, usage: counted };
  assertNextPage(OP, region, seen, out.NextToken);
  const rest = await describeRegion(
    port,
    region,
    counted,
    out.NextToken,
    new Set([...seen, out.NextToken]),
  );
  return { instances: [...instances, ...rest.instances], usage: rest.usage };
}

/** Lists instances in every region in parallel; any region failing fails the whole call. */
export async function listInstances(
  regions: readonly string[],
  portFactory: Ec2PortFactory,
  mocked: boolean,
): Promise<RegionResult> {
  const results = await Promise.all(
    regions.map((r) => describeRegion(portFactory(r), r, emptyUsage(mocked))),
  );
  return {
    instances: results.flatMap((r) => r.instances),
    usage: results.map((r) => r.usage).reduce(mergeUsage, emptyUsage(mocked)),
  };
}

function mockInstances(regions: readonly string[]): RegionResult {
  const usage = regions.reduce((u) => recordCall(u, OP), emptyUsage(true));
  return {
    instances: MOCK_INSTANCES.filter((i) => regions.includes(i.region)),
    usage,
  };
}

const ListArgsSchema = z.object({
  regions: z.array(RegionSchema).min(1).default(DEFAULT_REGIONS)
    .transform((rs) => [...new Set(rs)])
    .describe("AWS regions to inventory, queried in parallel"),
}).strict();
type ListArgs = z.infer<typeof ListArgsSchema> & {
  _ec2PortFactory?: Ec2PortFactory;
};

export const behavior = {
  type: `${TYPE_PREFIX}/list-ec2-instances`,
  version: BEHAVIOR_VERSION,
  globalArguments: z.object({}),
  resources: {
    instances: {
      description: "EC2 instances across the requested regions, plus API usage",
      schema: InstancesResourceSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    list: {
      description:
        "List EC2 instances in every requested region (read-only, paginated)",
      arguments: ListArgsSchema,
      execute: async (
        args: ListArgs,
        context: AuditContext<Record<string, unknown>>,
      ) => {
        const mocked = isMockMode();
        const { instances, usage } = mocked
          ? mockInstances(args.regions)
          : await listInstances(
            args.regions,
            args._ec2PortFactory ?? defaultPortFactory,
            false,
          );
        context.logger.info(
          "Found {count} instances in {regions} (mock={mock})",
          {
            count: instances.length,
            regions: args.regions.join(","),
            mock: mocked,
          },
        );
        const handle = await context.writeResource("instances", "instances", {
          regions: args.regions,
          count: instances.length,
          instances,
          fetchedAt: new Date().toISOString(),
          usage,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
