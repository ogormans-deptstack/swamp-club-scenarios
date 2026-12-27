/**
 * Shared schemas of the environment check-in: which APIs and MCP servers exist
 * in an AWS account, and which of them have an owner and a purpose.
 * Helper module: it exports no `behavior`, so swamp does not load it as one.
 */
import { z } from "zod";
import { UsageSchema } from "../_shared/usage.ts";

/** Where the check looks, with the name each place gets on the page. */
export const SERVICES = {
  "http-api": "HTTP API",
  "rest-api": "REST API",
  "function-url": "Lambda function URL",
  "agentcore-gateway": "AgentCore gateway",
  "load-balancer": "load balancer",
  "appsync": "AppSync API",
  "agentcore-runtime": "AgentCore runtime",
} as const;
export type Service = keyof typeof SERVICES;
export const SERVICE_NAMES = Object.keys(SERVICES) as [Service, ...Service[]];
const ServiceSchema = z.enum(SERVICE_NAMES);

/**
 * What a check looked for. Records written before 2026.12.27 don't say: those
 * checks looked for these five. Without this, a service that a later version
 * adds would show up as "new", however old its APIs are.
 */
const LookedForSchema = z.array(ServiceSchema).default([
  "http-api",
  "rest-api",
  "function-url",
  "agentcore-gateway",
  "load-balancer",
]);

/** One API or MCP server, as AWS describes it. */
export const EndpointSchema = z.object({
  /** The ARN. */
  id: z.string(),
  service: ServiceSchema,
  region: z.string(),
  name: z.string(),
  address: z.string().nullable(),
  /**
   * "key": an API key is enough, at least for part of it. "unknown" where AWS
   * sets sign-in per route instead of per API.
   */
  signIn: z.enum(["required", "key", "none", "unknown"]),
  /** True when the internet cannot reach it. */
  internal: z.boolean(),
  createdAt: z.string().nullable(),
  tags: z.record(z.string(), z.string()),
});
export type Endpoint = z.infer<typeof EndpointSchema>;

/** A place that could not be read, so nobody knows what runs there. */
export const GapSchema = z.object({
  service: ServiceSchema,
  region: z.string(),
  reason: z.string(),
});
export type Gap = z.infer<typeof GapSchema>;

/** Resource written by find-endpoints (spec and data name "endpoints"). */
export const EndpointsResourceSchema = z.object({
  regions: z.array(z.string()),
  services: LookedForSchema,
  count: z.number().int(),
  endpoints: z.array(EndpointSchema),
  gaps: z.array(GapSchema),
  fetchedAt: z.string(),
  usage: UsageSchema,
});
export type EndpointsResource = z.infer<typeof EndpointsResourceSchema>;

/** An endpoint plus what its tags say about it. */
export const ItemSchema = EndpointSchema.omit({ tags: true }).extend({
  kind: z.enum(["api", "mcp", "unknown"]),
  owner: z.string().nullable(),
  purpose: z.string().nullable(),
  docs: z.string().nullable(),
  /** Has an owner and a purpose. */
  checkedIn: z.boolean(),
});
export type Item = z.infer<typeof ItemSchema>;

/** Resource written by report: "check", or "check-mock" for mock data. */
export const CheckSchema = z.object({
  checkedAt: z.string(),
  /** When the check it was compared with ran; null for the first one. */
  comparedWith: z.string().nullable(),
  regions: z.array(z.string()),
  services: LookedForSchema,
  totals: z.object({
    found: z.number().int(),
    checkedIn: z.number().int(),
    notCheckedIn: z.number().int(),
    added: z.number().int(),
    gone: z.number().int(),
    openToAnyone: z.number().int(),
  }),
  items: z.array(ItemSchema),
  added: z.array(ItemSchema),
  gone: z.array(ItemSchema),
  gaps: z.array(GapSchema),
  /** The page agents read before they start, in Markdown. */
  page: z.string(),
  sourceUsage: UsageSchema,
  usage: UsageSchema,
});
export type Check = z.infer<typeof CheckSchema>;

/** Mock and real results are kept apart, so they are never compared. */
export const checkName = (mocked: boolean) => mocked ? "check-mock" : "check";
