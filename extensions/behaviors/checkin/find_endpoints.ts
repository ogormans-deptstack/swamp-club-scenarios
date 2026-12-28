/**
 * find-endpoints: lists the APIs and MCP servers in an AWS account, across
 * services and regions in one method (fan-out inside the method, one behavior
 * lock). Read-only: list and describe calls.
 *
 * The closest community extension is @webframp/aws/inventory. It reads one
 * region per run, and its main source, AWS Resource Explorer, lists neither
 * function URLs nor AgentCore gateways, and gives no addresses.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { emptyUsage, recordCall, type Usage } from "../_shared/usage.ts";
import { assertNextPage, awsError } from "../audit/aws.ts";
import { type AuditContext, RegionSchema } from "../audit/types.ts";
import {
  type AwsPort,
  type AwsPortFactory,
  defaultPortFactory,
  type Page,
} from "./aws_port.ts";
import { MOCK_ENDPOINTS } from "./fixtures.ts";
import { type Clock, pacer, realClock } from "./pace.ts";
import {
  type Endpoint,
  EndpointsResourceSchema,
  type Gap,
  type Service,
  SERVICE_NAMES,
} from "./types.ts";

/** Where to look when a run names no regions. */
export const DEFAULT_REGIONS = ["us-east-1", "us-west-2", "eu-west-1"];

/** Calls go out in batches of this size, so that a refused one stops the rest. */
const PARALLEL_CALLS = 5;
/** The most load balancers DescribeTags takes at once. */
const TAGS_PER_CALL = 20;

/** Makes one AWS call: counts it, waits its turn, and names it if it fails. */
type Call = <T>(operation: string, run: () => Promise<T>) => Promise<T>;
type Found = Omit<Endpoint, "service" | "region">;
type Finder = (aws: AwsPort, call: Call, region: string) => Promise<Found[]>;

async function allPages<T>(
  operation: string,
  region: string,
  call: Call,
  list: (token?: string) => Promise<Page<T>>,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  do {
    const page = await call(operation, () => list(token));
    items.push(...(page.items ?? []));
    token = page.next || undefined;
    if (token) {
      assertNextPage(operation, region, seen, token);
      seen.add(token);
    }
  } while (token);
  return items;
}

async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  run: (batch: T[]) => Promise<R[]>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    results.push(...await run(items.slice(i, i + size)));
  }
  return results;
}

/** Runs `run` for every item, a few at a time. */
const forEach = <T, R>(items: readonly T[], run: (item: T) => Promise<R>) =>
  inBatches(items, PARALLEL_CALLS, (batch) => Promise.all(batch.map(run)));

function isoDate(value: Date | string | undefined): string | null {
  const time = value === undefined ? NaN : new Date(value).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** One API can have several modes. AWS calls the one with a key unauthenticated. */
function appSyncSignIn(
  modes: readonly (string | undefined)[],
): Endpoint["signIn"] {
  if (modes.includes("API_KEY")) return "key";
  return modes.some(Boolean) ? "required" : "unknown";
}

const FINDERS: Record<Service, Finder> = {
  "http-api": async (aws, call, region) => {
    const apis = await allPages(
      "apigateway:GetApis",
      region,
      call,
      aws.httpApis,
    );
    return apis.map((api) => ({
      id: `arn:aws:apigateway:${region}::/apis/${api.ApiId}`,
      name: api.Name ?? api.ApiId ?? "unknown",
      address: api.DisableExecuteApiEndpoint ? null : api.ApiEndpoint ?? null,
      signIn: "unknown",
      internal: false,
      createdAt: isoDate(api.CreatedDate),
      tags: api.Tags ?? {},
    }));
  },

  "rest-api": async (aws, call, region) => {
    const apis = await allPages(
      "apigateway:GetRestApis",
      region,
      call,
      aws.restApis,
    );
    return apis.map((api) => ({
      id: `arn:aws:apigateway:${region}::/restapis/${api.id}`,
      name: api.name ?? api.id ?? "unknown",
      address: api.disableExecuteApiEndpoint
        ? null
        : `https://${api.id}.execute-api.${region}.amazonaws.com`,
      signIn: "unknown",
      internal: api.endpointConfiguration?.types?.includes("PRIVATE") ?? false,
      createdAt: isoDate(api.createdDate),
      tags: api.tags ?? {},
    }));
  },

  "function-url": async (aws, call, region) => {
    const functions = await allPages(
      "lambda:ListFunctions",
      region,
      call,
      aws.functions,
    );
    const urls = (await forEach(functions, (fn) =>
      allPages(
        "lambda:ListFunctionUrlConfigs",
        region,
        call,
        (token) => aws.functionUrls(fn.FunctionName ?? "", token),
      ))).flat();
    return forEach(urls, async (url) => {
      const id = url.FunctionArn ?? "";
      // arn:aws:lambda:<region>:<account>:function:<name>, then maybe an alias
      const parts = id.split(":");
      return {
        id,
        name: parts.slice(6).join(":"),
        address: url.FunctionUrl ?? null,
        signIn: url.AuthType === "NONE" ? "none" : "required",
        internal: false,
        createdAt: isoDate(url.CreationTime),
        tags: await call(
          "lambda:ListTags",
          () => aws.functionTags(parts.slice(0, 7).join(":")),
        ),
      } as const;
    });
  },

  "agentcore-gateway": async (aws, call, region) => {
    const gateways = await allPages(
      "bedrock-agentcore:ListGateways",
      region,
      call,
      aws.gateways,
    );
    return forEach(gateways, async (summary) => {
      const gateway = await call(
        "bedrock-agentcore:GetGateway",
        () => aws.gateway(summary.gatewayId ?? ""),
      );
      const id = gateway.gatewayArn ?? "";
      return {
        id,
        name: summary.name ?? summary.gatewayId ?? "unknown",
        address: gateway.gatewayUrl ?? null,
        signIn: gateway.authorizerType === "NONE" ? "none" : "required",
        internal: false,
        createdAt: isoDate(summary.createdAt),
        tags: await call(
          "bedrock-agentcore:ListTagsForResource",
          () => aws.agentCoreTags(id),
        ),
      } as const;
    });
  },

  "load-balancer": async (aws, call, region) => {
    const all = await allPages(
      "elasticloadbalancing:DescribeLoadBalancers",
      region,
      call,
      aws.loadBalancers,
    );
    // The gateway type sends traffic to firewalls: nothing calls it.
    const balancers = all.filter((lb) => lb.Type !== "gateway");
    const described = await inBatches(balancers, TAGS_PER_CALL, (batch) =>
      call(
        "elasticloadbalancing:DescribeTags",
        () => aws.loadBalancerTags(batch.map((lb) => lb.LoadBalancerArn ?? "")),
      ));
    const tagsOf = new Map(described.map((d) => [
      d.ResourceArn,
      Object.fromEntries((d.Tags ?? []).map((t) => [t.Key, t.Value ?? ""])),
    ]));
    return balancers.map((lb) => ({
      id: lb.LoadBalancerArn ?? "",
      name: lb.LoadBalancerName ?? "unknown",
      address: lb.DNSName ?? null,
      signIn: "unknown",
      internal: lb.Scheme === "internal",
      createdAt: isoDate(lb.CreatedTime),
      tags: tagsOf.get(lb.LoadBalancerArn) ?? {},
    }));
  },

  "appsync": async (aws, call, region) => {
    const lists = await forEach(
      ["GRAPHQL", "MERGED"] as const,
      (type) =>
        allPages(
          "appsync:ListGraphqlApis",
          region,
          call,
          (token) => aws.graphqlApis(type, token),
        ),
    );
    const graphqlApis = lists.flat();
    // AWS doesn't say whether the next list has the GraphQL APIs in it too.
    const known = new Set(graphqlApis.map((api) => api.apiId));
    const eventApis = (await allPages(
      "appsync:ListApis",
      region,
      call,
      aws.eventApis,
    )).filter((api) => !known.has(api.apiId));
    return [
      ...graphqlApis.map((api) => ({
        id: api.arn ?? "",
        name: api.name ?? api.apiId ?? "unknown",
        address: api.uris?.GRAPHQL ?? null,
        signIn: appSyncSignIn([
          api.authenticationType,
          ...(api.additionalAuthenticationProviders ?? [])
            .map((p) => p.authenticationType),
        ]),
        internal: api.visibility === "PRIVATE",
        createdAt: null, // AWS doesn't say
        tags: api.tags ?? {},
      })),
      // That list only has "high level API details", so ask for the rest.
      ...await forEach(eventApis, async ({ apiId }) => {
        const api = await call(
          "appsync:GetApi",
          () => aws.eventApi(apiId ?? ""),
        );
        return {
          id: api.apiArn ?? "",
          name: api.name ?? apiId ?? "unknown",
          address: api.dns?.HTTP ? `https://${api.dns.HTTP}/event` : null,
          signIn: appSyncSignIn(
            (api.eventConfig?.authProviders ?? []).map((p) => p.authType),
          ),
          internal: false,
          createdAt: isoDate(api.created),
          tags: api.tags ?? {},
        };
      }),
    ];
  },

  // GetAgentRuntime would say which runtimes are MCP servers. It also returns
  // their environment variables, so it is left out here, and not allowed.
  "agentcore-runtime": async (aws, call, region) => {
    const runtimes = await allPages(
      "bedrock-agentcore:ListAgentRuntimes",
      region,
      call,
      aws.runtimes,
    );
    return forEach(runtimes, async (runtime) => {
      const id = runtime.agentRuntimeArn ?? "";
      return {
        id,
        name: runtime.agentRuntimeName ?? "unknown",
        address: `https://bedrock-agentcore.${region}.amazonaws.com/runtimes/${
          encodeURIComponent(id)
        }/invocations`,
        signIn: "required", // AWS or a token, nothing else
        internal: false,
        createdAt: null, // not in the answer
        tags: await call(
          "bedrock-agentcore:ListTagsForResource",
          () => aws.agentCoreTags(id),
        ),
      } as const;
    });
  },
};

interface Look {
  readonly endpoints: readonly Endpoint[];
  readonly gaps: readonly Gap[];
  readonly calls: readonly string[];
}

/** One service in one region. A failure becomes a gap, never an empty result. */
async function look(
  service: Service,
  region: string,
  aws: AwsPort,
  turn: (awsService: string) => Promise<void>,
): Promise<Look> {
  const calls: string[] = [];
  const call: Call = async (operation, run) => {
    calls.push(operation);
    await turn(operation.split(":")[0]);
    try {
      return await run();
    } catch (err) {
      throw awsError(operation, region, err);
    }
  };
  try {
    const found = await FINDERS[service](aws, call, region);
    return {
      endpoints: found.map((f) => ({ ...f, service, region })),
      gaps: [],
      calls,
    };
  } catch (err) {
    const reason = (err as Error).message;
    return { endpoints: [], gaps: [{ service, region, reason }], calls };
  }
}

/** Fails only when nothing at all could be read, for example without a sign-in. */
export async function findEndpoints(
  regions: readonly string[],
  portFactory: AwsPortFactory,
  clock: Clock = realClock,
): Promise<{ endpoints: Endpoint[]; gaps: Gap[]; usage: Usage }> {
  const looks = await Promise.all(regions.flatMap((region) => {
    const aws = portFactory(region);
    const turn = pacer(clock);
    return SERVICE_NAMES.map((service) => look(service, region, aws, turn));
  }));
  const gaps = looks.flatMap((l) => l.gaps);
  if (gaps.length === looks.length) {
    throw new Error(`Nothing could be read. ${gaps[0].reason}`);
  }
  return {
    endpoints: looks.flatMap((l) => l.endpoints),
    gaps,
    usage: looks.flatMap((l) => l.calls)
      .reduce((usage, call) => recordCall(usage, call), emptyUsage(false)),
  };
}

function mockEndpoints(regions: readonly string[]) {
  return {
    endpoints: MOCK_ENDPOINTS.filter((e) => regions.includes(e.region)),
    gaps: [],
    usage: emptyUsage(true),
  };
}

const FindArgsSchema = z.object({
  regions: z.array(RegionSchema).min(1).default(DEFAULT_REGIONS)
    .transform((rs) => [...new Set(rs)])
    .describe("AWS regions to look in, read in parallel"),
}).strict();
type FindArgs = z.infer<typeof FindArgsSchema> & {
  _awsPortFactory?: AwsPortFactory;
};

/** Lists what exists. It reads AWS and never changes it. */
export const behavior = {
  type: "@swamp-club-scenarios/checkin/find-endpoints",
  version: "2026.12.23.1",
  globalArguments: z.object({}),
  resources: {
    endpoints: {
      description:
        "APIs and MCP servers in the requested regions, plus what could not be read",
      schema: EndpointsResourceSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
  },
  methods: {
    find: {
      description:
        "List API Gateway and AppSync APIs, Lambda function URLs, AgentCore gateways and runtimes, and load balancers (read-only, paginated)",
      arguments: FindArgsSchema,
      execute: async (
        args: FindArgs,
        context: AuditContext<Record<string, unknown>>,
      ) => {
        const mocked = isMockMode();
        const { endpoints, gaps, usage } = mocked
          ? mockEndpoints(args.regions)
          : await findEndpoints(
            args.regions,
            args._awsPortFactory ?? defaultPortFactory,
          );
        context.logger.info(
          "Found {count} APIs and MCP servers in {regions} with {calls} calls to AWS (mock={mock})",
          {
            count: endpoints.length,
            regions: args.regions.join(","),
            calls: Object.values(usage.apiCalls).reduce((a, b) => a + b, 0),
            mock: mocked,
          },
        );
        for (const gap of gaps) {
          context.logger.info("Could not look: {reason}", {
            reason: gap.reason,
          });
        }
        const handle = await context.writeResource("endpoints", "endpoints", {
          regions: args.regions,
          services: SERVICE_NAMES,
          count: endpoints.length,
          endpoints,
          gaps,
          fetchedAt: new Date().toISOString(),
          usage,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
