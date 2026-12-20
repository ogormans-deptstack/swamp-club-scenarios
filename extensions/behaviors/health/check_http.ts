/**
 * @swamp-club-scenarios/health/check-http
 * Fan-out HTTP health check: one method call probes every service in
 * globalArguments.services and writes a single `result` resource.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import type { FetchFn } from "../_shared/slack.ts";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { mockHttpChecks } from "./fixtures.ts";
import {
  BEHAVIOR_VERSION,
  errorMessage,
  type HealthLogger,
  type HttpCheck,
  type HttpResult,
  HttpResultSchema,
  INSTANCE,
  mapLimit,
  MockScenarioSchema,
  TYPE_PREFIX,
  type WriteResourceFn,
} from "./types.ts";

export const MAX_TIMEOUT_MS = 5_000;
const CONCURRENCY = 10;

const ServiceSchema = z.object({
  service_name: z.string().min(1),
  url: z.string().url().refine(
    (u) => /^https?:\/\//.test(u),
    "url must be http(s)",
  ),
});
type Service = z.infer<typeof ServiceSchema>;

export const CheckHttpGlobalArgsSchema = z.object({
  services: z.array(ServiceSchema).min(1).max(100),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).default(
    MAX_TIMEOUT_MS,
  ),
  expectedStatus: z.array(z.number().int().min(100).max(599)).min(1).default([
    200,
    204,
  ]),
  mockScenario: MockScenarioSchema,
});
type GlobalArgs = z.infer<typeof CheckHttpGlobalArgsSchema>;

export interface HttpDeps {
  readonly fetchFn: FetchFn;
  readonly now: () => Date;
  readonly mock: () => boolean;
  readonly clock: () => number;
}

const DEFAULT_DEPS: HttpDeps = {
  fetchFn: (input, init) => fetch(input, init),
  now: () => new Date(),
  mock: () => isMockMode(),
  clock: () => performance.now(),
};

export async function probeHttp(
  service: Service,
  opts: {
    readonly timeoutMs: number;
    readonly expectedStatus: readonly number[];
    readonly timestamp: string;
    readonly fetchFn: FetchFn;
    readonly clock: () => number;
  },
): Promise<HttpCheck> {
  const start = opts.clock();
  const base = {
    service_name: service.service_name,
    url: service.url,
    timestamp: opts.timestamp,
  };
  try {
    const res = await opts.fetchFn(service.url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.body?.cancel();
    const latency_ms = Math.max(0, Math.round(opts.clock() - start));
    const up = opts.expectedStatus.includes(res.status);
    return {
      ...base,
      status: up ? "UP" : "DOWN",
      latency_ms,
      statusCode: res.status,
      error: up ? null : `Unexpected status ${res.status}`,
    };
  } catch (err) {
    const latency_ms = Math.max(0, Math.round(opts.clock() - start));
    return {
      ...base,
      status: "DOWN",
      latency_ms,
      statusCode: null,
      error: errorMessage(err),
    };
  }
}

async function runChecks(g: GlobalArgs, deps: HttpDeps): Promise<HttpResult> {
  const mocked = deps.mock();
  const checkedAt = deps.now().toISOString();
  const services = mocked
    ? mockHttpChecks(g.services, g.mockScenario, checkedAt)
    : await mapLimit(
      g.services,
      CONCURRENCY,
      (s) =>
        probeHttp(s, {
          timeoutMs: g.timeoutMs,
          expectedStatus: g.expectedStatus,
          timestamp: checkedAt,
          fetchFn: deps.fetchFn,
          clock: deps.clock,
        }),
    );
  const downCount = services.filter((s) => s.status === "DOWN").length;
  return {
    checkedAt,
    mocked,
    services,
    upCount: services.length - downCount,
    downCount,
    usage: recordCall(emptyUsage(mocked), "http:GET", services.length),
  };
}

export function createCheckHttpBehavior(overrides: Partial<HttpDeps> = {}) {
  const deps: HttpDeps = { ...DEFAULT_DEPS, ...overrides };
  return {
    type: `${TYPE_PREFIX}/check-http`,
    version: BEHAVIOR_VERSION,
    globalArguments: CheckHttpGlobalArgsSchema,
    resources: {
      result: {
        description: "UP/DOWN and latency_ms for every configured HTTP service",
        schema: HttpResultSchema,
        lifetime: "7d",
        garbageCollection: 50,
      },
    },
    methods: {
      check: {
        description:
          "Probe every service URL (GET, 5s timeout) and record UP/DOWN + latency_ms",
        arguments: z.object({}),
        execute: async (
          _args: Record<string, never>,
          context: {
            globalArgs: GlobalArgs;
            logger: HealthLogger;
            writeResource: WriteResourceFn;
          },
        ) => {
          const result = await runChecks(context.globalArgs, deps);
          context.logger.info(
            "HTTP checks: {down}/{total} down (mocked={mocked})",
            {
              down: result.downCount,
              total: result.services.length,
              mocked: result.mocked,
            },
          );
          const handle = await context.writeResource(
            "result",
            INSTANCE.http,
            result,
          );
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

export const behavior = createCheckHttpBehavior();
