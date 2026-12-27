/**
 * Mock endpoints for SWAMP_MOCK mode. All names, ids and addresses are made up.
 * Helper module: no `behavior` export.
 */
import type { Endpoint } from "./types.ts";

export const MOCK_ENDPOINTS: readonly Endpoint[] = [
  {
    id: "arn:aws:apigateway:eu-west-1::/apis/mock0orders",
    service: "http-api",
    region: "eu-west-1",
    name: "orders-api",
    address: "https://mock0orders.execute-api.eu-west-1.amazonaws.com",
    signIn: "unknown",
    internal: false,
    createdAt: "2026-09-14T08:12:00.000Z",
    tags: {
      Owner: "team-orders",
      Purpose: "Order history for the shop",
      Docs: "https://docs.example.com/orders",
    },
  },
  {
    id: "arn:aws:lambda:eu-west-1:111122223333:function:docs-search",
    service: "function-url",
    region: "eu-west-1",
    name: "docs-search",
    address: "https://mock0docs.lambda-url.eu-west-1.on.aws/",
    signIn: "required",
    internal: false,
    createdAt: "2026-11-02T15:40:00.000Z",
    tags: {
      Owner: "platform",
      Purpose: "Searches the product documentation",
      Kind: "mcp",
    },
  },
  {
    id:
      "arn:aws:elasticloadbalancing:eu-west-1:111122223333:loadbalancer/app/stock/mock",
    service: "load-balancer",
    region: "eu-west-1",
    name: "stock",
    address: "internal-stock-mock.eu-west-1.elb.amazonaws.com",
    signIn: "unknown",
    internal: true,
    createdAt: "2026-06-30T09:00:00.000Z",
    tags: { Owner: "team-warehouse", Purpose: "Stock levels", Kind: "api" },
  },
  {
    id: "arn:aws:appsync:eu-west-1:111122223333:apis/mock0prices",
    service: "appsync",
    region: "eu-west-1",
    name: "prices",
    address: "https://mock0prices.appsync-api.eu-west-1.amazonaws.com/graphql",
    signIn: "key",
    internal: false,
    createdAt: null,
    tags: { Owner: "team-shop", Purpose: "Prices and discounts" },
  },
  {
    id: "arn:aws:bedrock-agentcore:us-east-1:111122223333:gateway/crm-mock",
    service: "agentcore-gateway",
    region: "us-east-1",
    name: "crm-tools",
    address:
      "https://crm-mock.gateway.bedrock-agentcore.us-east-1.amazonaws.com/mcp",
    signIn: "required",
    internal: false,
    createdAt: "2026-12-01T11:05:00.000Z",
    tags: { Owner: "team-crm" }, // no purpose
  },
  {
    id:
      "arn:aws:bedrock-agentcore:us-east-1:111122223333:runtime/invoices_mcp-mock",
    service: "agentcore-runtime",
    region: "us-east-1",
    name: "invoices_mcp",
    address:
      "https://bedrock-agentcore.us-east-1.amazonaws.com/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aus-east-1%3A111122223333%3Aruntime%2Finvoices_mcp-mock/invocations",
    signIn: "required",
    internal: false,
    createdAt: null,
    tags: { Owner: "team-finance", Purpose: "Looks up invoices", Kind: "mcp" },
  },
  {
    id: "arn:aws:lambda:us-east-1:111122223333:function:webhook-tmp",
    service: "function-url",
    region: "us-east-1",
    name: "webhook-tmp",
    address: "https://mock0hook.lambda-url.us-east-1.on.aws/",
    signIn: "none",
    internal: false,
    createdAt: "2026-12-22T17:31:00.000Z",
    tags: {},
  },
];
