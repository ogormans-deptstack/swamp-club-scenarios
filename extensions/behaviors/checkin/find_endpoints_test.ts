import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { AwsPort } from "./aws_port.ts";
import { behavior, findEndpoints } from "./find_endpoints.ts";
import type { Clock } from "./pace.ts";
import { SERVICE_NAMES } from "./types.ts";

const LAMBDA = "arn:aws:lambda:eu-west-1:111122223333:function:docs";
const GATEWAY =
  "arn:aws:bedrock-agentcore:eu-west-1:111122223333:gateway/crm-0123456789";
const BALANCER =
  "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/web/1";
const RUNTIME =
  "arn:aws:bedrock-agentcore:eu-west-1:111122223333:runtime/docs_mcp-0123456789";
const APPSYNC = "arn:aws:appsync:eu-west-1:111122223333:apis/";

/** A region with nothing in it. */
const EMPTY: AwsPort = {
  httpApis: () => Promise.resolve({}),
  restApis: () => Promise.resolve({ items: [] }),
  functions: () => Promise.resolve({}),
  functionUrls: () => Promise.resolve({}),
  functionTags: () => Promise.resolve({}),
  gateways: () => Promise.resolve({}),
  gateway: () => Promise.reject(new Error("not expected")),
  runtimes: () => Promise.resolve({}),
  agentCoreTags: () => Promise.resolve({}),
  loadBalancers: () => Promise.resolve({}),
  loadBalancerTags: () => Promise.reject(new Error("not expected")),
  graphqlApis: () => Promise.resolve({}),
  eventApis: () => Promise.resolve({}),
  eventApi: () => Promise.reject(new Error("not expected")),
};

const denied = () =>
  Promise.reject(
    Object.assign(new Error("not authorized"), { name: "AccessDenied" }),
  );

/** Nobody has to wait in a test. */
const instantly: Clock = { now: () => 0, wait: () => Promise.resolve() };

const find = (port: Partial<AwsPort>, regions = ["eu-west-1"]) =>
  findEndpoints(regions, () => ({ ...EMPTY, ...port }), instantly);

Deno.test("HTTP APIs: every page, with address, date and tags", async () => {
  const { endpoints, usage } = await find({
    httpApis: (token) =>
      Promise.resolve(
        token
          ? {
            items: [{
              ApiId: "b2",
              Name: "hidden",
              ApiEndpoint: "https://b2.example",
              DisableExecuteApiEndpoint: true,
              ProtocolType: "HTTP",
              RouteSelectionExpression: "",
            }],
          }
          : {
            items: [{
              ApiId: "a1",
              Name: "orders",
              ApiEndpoint: "https://a1.example",
              CreatedDate: new Date("2026-12-01T10:00:00Z"),
              Tags: { Owner: "me" },
              ProtocolType: "HTTP",
              RouteSelectionExpression: "",
            }],
            next: "page-2",
          },
      ),
  });
  assertEquals(endpoints, [{
    id: "arn:aws:apigateway:eu-west-1::/apis/a1",
    name: "orders",
    address: "https://a1.example",
    signIn: "unknown",
    internal: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    tags: { Owner: "me" },
    service: "http-api",
    region: "eu-west-1",
  }, {
    id: "arn:aws:apigateway:eu-west-1::/apis/b2",
    name: "hidden",
    address: null, // the default address is switched off
    signIn: "unknown",
    internal: false,
    createdAt: null,
    tags: {},
    service: "http-api",
    region: "eu-west-1",
  }]);
  assertEquals(usage.apiCalls["apigateway:GetApis"], 2);
});

Deno.test("REST APIs: the address follows from the id, private ones are internal", async () => {
  const { endpoints } = await find({
    restApis: () =>
      Promise.resolve({
        items: [{
          id: "r1",
          name: "legacy",
          endpointConfiguration: { types: ["PRIVATE"] },
        }],
      }),
  });
  assertEquals(endpoints[0].internal, true);
  assertEquals(
    endpoints[0].address,
    "https://r1.execute-api.eu-west-1.amazonaws.com",
  );
});

Deno.test("function URLs: only functions that have one, tags from the function, not the alias", async () => {
  const asked: string[] = [];
  const { endpoints } = await find({
    functions: () =>
      Promise.resolve({
        items: [{ FunctionName: "docs" }, { FunctionName: "no-url" }],
      }),
    functionUrls: (name) =>
      Promise.resolve({
        items: name === "docs"
          ? [{
            FunctionUrl: "https://x.lambda-url.eu-west-1.on.aws/",
            FunctionArn: `${LAMBDA}:live`,
            AuthType: "NONE" as const,
            CreationTime: "2026-12-01T10:00:00.000Z",
            LastModifiedTime: "2026-12-01T10:00:00.000Z",
          }]
          : [],
      }),
    functionTags: (arn) => {
      asked.push(arn);
      return Promise.resolve({ Kind: "mcp" });
    },
  });
  assertEquals(endpoints.length, 1);
  assertEquals(endpoints[0].id, `${LAMBDA}:live`);
  assertEquals(endpoints[0].name, "docs:live");
  assertEquals(endpoints[0].signIn, "none");
  assertEquals(endpoints[0].tags, { Kind: "mcp" });
  assertEquals(asked, [LAMBDA]);
});

Deno.test("AgentCore gateways: address and tags take a call each", async () => {
  const { endpoints, usage } = await find({
    gateways: () =>
      Promise.resolve({
        items: [{
          gatewayId: "crm-0123456789",
          name: "crm",
          status: "READY" as const,
          authorizerType: "CUSTOM_JWT" as const,
          createdAt: new Date("2026-12-01T10:00:00Z"),
          updatedAt: new Date("2026-12-01T10:00:00Z"),
        }],
      }),
    gateway: () =>
      Promise.resolve({
        gatewayArn: GATEWAY,
        gatewayUrl: "https://crm.example/mcp",
        authorizerType: "CUSTOM_JWT",
        // deno-lint-ignore no-explicit-any -- only the fields that are read
      } as any),
    agentCoreTags: (arn) => Promise.resolve({ arn }),
  });
  assertEquals(endpoints[0].address, "https://crm.example/mcp");
  assertEquals(endpoints[0].signIn, "required");
  assertEquals(endpoints[0].tags, { arn: GATEWAY });
  assertEquals(usage.apiCalls["bedrock-agentcore:GetGateway"], 1);
});

Deno.test("load balancers: tags come 20 at a time, gateway ones are left out", async () => {
  const sizes: number[] = [];
  const { endpoints } = await find({
    loadBalancers: () =>
      Promise.resolve({
        items: [
          ...Array.from({ length: 21 }, (_, i) => ({
            LoadBalancerArn: `${BALANCER}${i}`,
            LoadBalancerName: `web-${i}`,
            Type: "application" as const,
            Scheme: "internal" as const,
          })),
          { LoadBalancerArn: "firewall", Type: "gateway" as const },
        ],
      }),
    loadBalancerTags: (arns) => {
      sizes.push(arns.length);
      return Promise.resolve(arns.map((ResourceArn) => ({
        ResourceArn,
        Tags: [{ Key: "Owner", Value: ResourceArn }],
      })));
    },
  });
  assertEquals(sizes, [20, 1]);
  assertEquals(endpoints.length, 21);
  assertEquals(endpoints[20].tags, { Owner: `${BALANCER}20` });
  assertEquals(endpoints[0].internal, true);
});

Deno.test("AppSync: every page of the GraphQL, merged and Event APIs, each API once", async () => {
  const graphql = (id: string) => ({
    arn: APPSYNC + id,
    apiId: id,
    name: `${id}-api`,
  });
  const asked: string[] = [];
  const { endpoints, usage } = await find({
    graphqlApis: (type, token) =>
      Promise.resolve(
        type === "MERGED"
          ? { items: [{ ...graphql("merged"), visibility: "PRIVATE" }] }
          : token
          ? { items: [graphql("page-2")] }
          : {
            items: [{
              ...graphql("prices"),
              visibility: "GLOBAL",
              uris: {
                GRAPHQL: "https://prices.example/graphql",
                REALTIME: "wss://prices.example/graphql",
              },
              tags: { Owner: "me" },
            }],
            next: "more",
          },
      ),
    // This list may hold the GraphQL APIs too, and may leave out details.
    eventApis: (token) =>
      Promise.resolve(
        token
          ? { items: [{ apiId: "chat" }] }
          : { items: [{ apiId: "prices" }, { apiId: "merged" }], next: "more" },
      ),
    eventApi: (id) => {
      asked.push(id);
      return Promise.resolve({
        apiArn: APPSYNC + id,
        apiId: id,
        name: `${id}-api`,
        dns: { HTTP: "chat.example", REALTIME: "chat-live.example" },
        created: new Date("2026-12-01T10:00:00Z"),
        tags: { Owner: "you" },
      });
    },
  });
  assertEquals(
    endpoints.map((e) => [e.id, e.name, e.address, e.internal, e.createdAt]),
    [
      [
        `${APPSYNC}prices`,
        "prices-api",
        "https://prices.example/graphql",
        false,
        null,
      ],
      [`${APPSYNC}page-2`, "page-2-api", null, false, null],
      [`${APPSYNC}merged`, "merged-api", null, true, null],
      [
        `${APPSYNC}chat`,
        "chat-api",
        "https://chat.example/event",
        false,
        "2026-12-01T10:00:00.000Z",
      ],
    ],
  );
  assertEquals(endpoints.map((e) => e.tags.Owner), [
    "me",
    undefined,
    undefined,
    "you",
  ]);
  assertEquals(asked, ["chat"]);
  assertEquals(usage.apiCalls["appsync:ListGraphqlApis"], 3);
  assertEquals(usage.apiCalls["appsync:ListApis"], 2);
  assertEquals(usage.apiCalls["appsync:GetApi"], 1);
});

Deno.test("AppSync: an API that takes a key doesn't count as one with a sign-in", async () => {
  const { endpoints } = await find({
    graphqlApis: (type) =>
      Promise.resolve({
        items: type === "MERGED" ? [] : [
          { name: "key", authenticationType: "API_KEY" },
          { name: "iam", authenticationType: "AWS_IAM" },
          { name: "silent" },
          {
            name: "iam-and-key",
            authenticationType: "AWS_IAM",
            additionalAuthenticationProviders: [
              { authenticationType: "AWS_LAMBDA" },
              { authenticationType: "API_KEY" },
            ],
          },
        ],
      }),
    eventApis: () =>
      Promise.resolve({
        items: [{ apiId: "key" }, { apiId: "iam" }, { apiId: "silent" }],
      }),
    eventApi: (name) =>
      Promise.resolve({
        name: `events-${name}`,
        eventConfig: name === "silent" ? undefined : {
          authProviders: [
            { authType: "AWS_IAM" },
            ...(name === "key" ? [{ authType: "API_KEY" as const }] : []),
          ],
          connectionAuthModes: [],
          defaultPublishAuthModes: [],
          defaultSubscribeAuthModes: [],
        },
      }),
  });
  assertEquals(endpoints.map((e) => [e.name, e.signIn]), [
    ["key", "key"],
    ["iam", "required"],
    ["silent", "unknown"],
    ["iam-and-key", "key"],
    ["events-key", "key"],
    ["events-iam", "required"],
    ["events-silent", "unknown"],
  ]);
});

Deno.test("AppSync: one refused call makes one gap", async () => {
  const { endpoints, gaps } = await find({
    graphqlApis: () => Promise.resolve({ items: [{ name: "prices" }] }),
    eventApis: denied,
  });
  assertEquals(endpoints, []);
  assertEquals(gaps.map((g) => g.service), ["appsync"]);
  assertStringIncludes(gaps[0].reason, "appsync:ListApis");
});

Deno.test("AgentCore runtimes: every page, the address holds the encoded ARN", async () => {
  const runtime = (agentRuntimeArn: string, agentRuntimeName: string) => ({
    agentRuntimeArn,
    agentRuntimeName,
    agentRuntimeId: "",
    agentRuntimeVersion: "1",
    description: "",
    lastUpdatedAt: new Date("2026-12-01T10:00:00Z"),
    status: "READY" as const,
  });
  const { endpoints, usage } = await find({
    runtimes: (token) =>
      Promise.resolve(
        token
          ? { items: [runtime(`${RUNTIME}b`, "second")] }
          : { items: [runtime(RUNTIME, "docs_mcp")], next: "more" },
      ),
    agentCoreTags: (arn) => Promise.resolve({ arn }),
  });
  assertEquals(endpoints, [
    {
      id: RUNTIME,
      name: "docs_mcp",
      address:
        "https://bedrock-agentcore.eu-west-1.amazonaws.com/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aeu-west-1%3A111122223333%3Aruntime%2Fdocs_mcp-0123456789/invocations",
      signIn: "required",
      internal: false,
      createdAt: null, // AWS only says when it was last updated
      tags: { arn: RUNTIME },
      service: "agentcore-runtime",
      region: "eu-west-1",
    },
    { ...endpoints[1], id: `${RUNTIME}b`, tags: { arn: `${RUNTIME}b` } },
  ]);
  assertEquals(usage.apiCalls["bedrock-agentcore:ListAgentRuntimes"], 2);
});

Deno.test("a place that cannot be read is a gap, and the rest still counts", async () => {
  const { endpoints, gaps } = await find({
    httpApis: () =>
      Promise.resolve({
        items: [{
          ApiId: "a1",
          Name: "orders",
          ProtocolType: "HTTP",
          RouteSelectionExpression: "",
        }],
      }),
    gateways: denied,
  });
  assertEquals(endpoints.length, 1);
  assertEquals(gaps.length, 1);
  assertEquals(gaps[0].service, "agentcore-gateway");
  assertStringIncludes(gaps[0].reason, "bedrock-agentcore:ListGateways");
  assertStringIncludes(gaps[0].reason, "AccessDenied");
});

Deno.test("fails when nothing could be read, instead of reporting an empty account", async () => {
  await assertRejects(
    () =>
      find({
        httpApis: denied,
        restApis: denied,
        functions: denied,
        gateways: denied,
        loadBalancers: denied,
        graphqlApis: denied,
        runtimes: denied,
      }),
    Error,
    "Nothing could be read. apigateway:GetApis failed in eu-west-1",
  );
});

Deno.test("a repeated page token becomes a gap, not an endless loop", async () => {
  const { gaps } = await find({
    functions: () => Promise.resolve({ items: [], next: "same" }),
  });
  assertStringIncludes(gaps[0].reason, "pagination did not terminate");
});

Deno.test("every call waits its turn, per AWS service and region", async () => {
  const waits: number[] = [];
  const items = Array.from({ length: 10 }, (_, i) => ({
    FunctionName: `function-${i}`,
  }));
  const { usage } = await findEndpoints(
    ["eu-west-1", "us-east-1"],
    () => ({ ...EMPTY, functions: () => Promise.resolve({ items }) }),
    {
      now: () => 0,
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    },
  );
  const calls = Object.values(usage.apiCalls).reduce((a, b) => a + b, 0);
  // Five AWS services in two regions: only the first call to each doesn't wait.
  assertEquals(waits.length, calls - 5 * 2);
  // Lambda gets 11 calls in each region, a fifth of a second apart.
  assertEquals(Math.max(...waits), 2000);
});

Deno.test("mock mode calls nothing and keeps to the regions asked for", async () => {
  Deno.env.set("SWAMP_MOCK", "true");
  try {
    const written: Record<string, unknown>[] = [];
    await behavior.methods.find.execute({
      regions: ["us-east-1"],
      _awsPortFactory: () => {
        throw new Error("no AWS calls in mock mode");
      },
    }, {
      globalArgs: {},
      logger: { info: () => {} },
      writeResource: (_spec, name, data) => {
        written.push(data);
        return Promise.resolve({ name });
      },
    });
    const data = behavior.resources.endpoints.schema.parse(written[0]);
    assertEquals(data.services, [...SERVICE_NAMES]);
    assertEquals(data.endpoints.map((e) => e.name), [
      "crm-tools",
      "invoices_mcp",
      "webhook-tmp",
    ]);
    assertEquals(data.usage.mocked, true);
  } finally {
    Deno.env.delete("SWAMP_MOCK");
  }
});
