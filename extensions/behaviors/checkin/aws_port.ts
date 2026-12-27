// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * The AWS calls behind find-endpoints. All of them only list or describe.
 * Helper module: no `behavior` export.
 */
import {
  APIGatewayClient,
  GetRestApisCommand,
  type RestApi,
} from "npm:@aws-sdk/client-api-gateway@3.1185.0";
import {
  type Api,
  ApiGatewayV2Client,
  GetApisCommand,
} from "npm:@aws-sdk/client-apigatewayv2@3.1185.0";
import {
  type Api as AppSyncApi,
  AppSyncClient,
  GetApiCommand,
  type GraphqlApi,
  type GraphQLApiType,
  ListApisCommand,
  ListGraphqlApisCommand,
} from "npm:@aws-sdk/client-appsync@3.1185.0";
import {
  type AgentRuntime,
  BedrockAgentCoreControlClient,
  type GatewaySummary,
  GetGatewayCommand,
  type GetGatewayResponse,
  ListAgentRuntimesCommand,
  ListGatewaysCommand,
  ListTagsForResourceCommand,
} from "npm:@aws-sdk/client-bedrock-agentcore-control@3.1185.0";
import {
  DescribeLoadBalancersCommand,
  DescribeTagsCommand,
  ElasticLoadBalancingV2Client,
  type LoadBalancer,
  type TagDescription,
} from "npm:@aws-sdk/client-elastic-load-balancing-v2@3.1185.0";
import {
  type FunctionConfiguration,
  type FunctionUrlConfig,
  LambdaClient,
  ListFunctionsCommand,
  ListFunctionUrlConfigsCommand,
  ListTagsCommand,
} from "npm:@aws-sdk/client-lambda@3.1185.0";

export interface Page<T> {
  readonly items?: T[];
  readonly next?: string;
}
type List<T> = (token?: string) => Promise<Page<T>>;
type Tags = Record<string, string>;

/** Every call find-endpoints can make in one region; tests inject a stub. */
export interface AwsPort {
  httpApis: List<Api>;
  restApis: List<RestApi>;
  functions: List<FunctionConfiguration>;
  functionUrls(name: string, token?: string): Promise<Page<FunctionUrlConfig>>;
  functionTags(arn: string): Promise<Tags>;
  gateways: List<GatewaySummary>;
  gateway(id: string): Promise<GetGatewayResponse>;
  runtimes: List<AgentRuntime>;
  /** The tags of a gateway or a runtime. */
  agentCoreTags(arn: string): Promise<Tags>;
  loadBalancers: List<LoadBalancer>;
  loadBalancerTags(arns: string[]): Promise<TagDescription[]>;
  graphqlApis(type: GraphQLApiType, token?: string): Promise<Page<GraphqlApi>>;
  eventApis: List<AppSyncApi>;
  eventApi(id: string): Promise<AppSyncApi>;
}
export type AwsPortFactory = (region: string) => AwsPort;

export const defaultPortFactory: AwsPortFactory = (region) => {
  const http = new ApiGatewayV2Client({ region });
  const rest = new APIGatewayClient({ region });
  const lambda = new LambdaClient({ region });
  const agentCore = new BedrockAgentCoreControlClient({ region });
  const elb = new ElasticLoadBalancingV2Client({ region });
  const appSync = new AppSyncClient({ region });
  return {
    httpApis: async (NextToken) => {
      const out = await http.send(new GetApisCommand({ NextToken }));
      return { items: out.Items, next: out.NextToken };
    },
    restApis: async (position) => {
      const out = await rest.send(
        new GetRestApisCommand({ position, limit: 500 }),
      );
      return { items: out.items, next: out.position };
    },
    functions: async (Marker) => {
      const out = await lambda.send(new ListFunctionsCommand({ Marker }));
      return { items: out.Functions, next: out.NextMarker };
    },
    functionUrls: async (FunctionName, Marker) => {
      const out = await lambda.send(
        new ListFunctionUrlConfigsCommand({ FunctionName, Marker }),
      );
      return { items: out.FunctionUrlConfigs, next: out.NextMarker };
    },
    functionTags: async (Resource) =>
      (await lambda.send(new ListTagsCommand({ Resource }))).Tags ?? {},
    gateways: async (nextToken) => {
      const out = await agentCore.send(new ListGatewaysCommand({ nextToken }));
      return { items: out.items, next: out.nextToken };
    },
    gateway: (gatewayIdentifier) =>
      agentCore.send(new GetGatewayCommand({ gatewayIdentifier })),
    runtimes: async (nextToken) => {
      const out = await agentCore.send(
        new ListAgentRuntimesCommand({ nextToken }),
      );
      return { items: out.agentRuntimes, next: out.nextToken };
    },
    agentCoreTags: async (resourceArn) =>
      (await agentCore.send(new ListTagsForResourceCommand({ resourceArn })))
        .tags ?? {},
    loadBalancers: async (Marker) => {
      const out = await elb.send(new DescribeLoadBalancersCommand({ Marker }));
      return { items: out.LoadBalancers, next: out.NextMarker };
    },
    loadBalancerTags: async (ResourceArns) =>
      (await elb.send(new DescribeTagsCommand({ ResourceArns })))
        .TagDescriptions ?? [],
    graphqlApis: async (apiType, nextToken) => {
      const out = await appSync.send(
        new ListGraphqlApisCommand({
          apiType,
          owner: "CURRENT_ACCOUNT",
          nextToken,
        }),
      );
      return { items: out.graphqlApis, next: out.nextToken };
    },
    eventApis: async (nextToken) => {
      const out = await appSync.send(new ListApisCommand({ nextToken }));
      return { items: out.apis, next: out.nextToken };
    },
    eventApi: async (apiId) =>
      (await appSync.send(new GetApiCommand({ apiId }))).api ?? {},
  };
};
