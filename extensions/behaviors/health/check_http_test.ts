import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { createCheckHttpBehavior, probeHttp } from "./check_http.ts";
import { HttpResultSchema } from "./types.ts";

const SERVICES = [
  { service_name: "api", url: "https://api.example.test/health" },
  { service_name: "auth", url: "https://auth.example.test/health" },
  { service_name: "data", url: "https://data.example.test/health" },
];
const NOW = () => new Date("2026-12-20T00:00:00.000Z");

function ctx(extra: Record<string, unknown> = {}) {
  return createModelTestContext({
    globalArgs: {
      services: SERVICES,
      timeoutMs: 5000,
      expectedStatus: [200],
      mockScenario: "healthy" as const,
      ...extra,
    },
  });
}

Deno.test("check-http mock mode: deterministic fixtures, no network", async () => {
  let called = false;
  const b = createCheckHttpBehavior({
    mock: () => true,
    now: NOW,
    fetchFn: () => {
      called = true;
      return Promise.reject(new Error("no"));
    },
  });
  const t = ctx({ mockScenario: "degraded" });
  await b.methods.check.execute({}, t.context);
  const [w] = t.getWrittenResources();
  assertEquals([w.specName, w.name], ["result", "http"]);
  const data = HttpResultSchema.parse(w.data);
  assertEquals(called, false);
  assertEquals([data.downCount, data.upCount, data.mocked], [1, 2, true]);
  assertEquals(data.services[0].status, "DOWN");
  assertEquals(data.usage.apiCalls["http:GET"], 3);
  assertEquals(data.usage.bytesScanned, 0);
});

Deno.test("check-http real mode fans out with injected fetch", async () => {
  const seen: string[] = [];
  const b = createCheckHttpBehavior({
    mock: () => false,
    now: NOW,
    fetchFn: (url) => {
      seen.push(url);
      if (url.includes("auth")) {
        return Promise.resolve(new Response("x", { status: 503 }));
      }
      if (url.includes("data")) {
        return Promise.reject(new DOMException("timed out", "TimeoutError"));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    },
  });
  const t = ctx();
  await b.methods.check.execute({}, t.context);
  const data = HttpResultSchema.parse(t.getWrittenResources()[0].data);
  assertEquals(seen.length, 3);
  assertEquals(data.services.map((s) => s.status), ["UP", "DOWN", "DOWN"]);
  assertEquals(data.services[1].statusCode, 503);
  assertStringIncludes(data.services[2].error ?? "", "TimeoutError");
  assertEquals(data.mocked, false);
});

Deno.test("probeHttp passes a timeout signal and measures latency", async () => {
  let signal: AbortSignal | undefined;
  const ticks = [100, 142];
  const r = await probeHttp(SERVICES[0], {
    timeoutMs: 5000,
    expectedStatus: [200],
    timestamp: "t",
    clock: () => ticks.shift() ?? 0,
    fetchFn: (_u, init) => {
      signal = init?.signal ?? undefined;
      return Promise.resolve(new Response("ok"));
    },
  });
  assert(signal instanceof AbortSignal);
  assertEquals([r.status, r.latency_ms, r.statusCode], ["UP", 42, 200]);
});

Deno.test("check-http globalArguments reject bad input and cap timeout at 5s", () => {
  const schema = createCheckHttpBehavior().globalArguments;
  assert(!schema.safeParse({ services: [] }).success);
  assert(
    !schema.safeParse({ services: [{ service_name: "a", url: "not a url" }] })
      .success,
  );
  assert(!schema.safeParse({ services: SERVICES, timeoutMs: 6000 }).success);
  assertEquals(schema.parse({ services: SERVICES }).timeoutMs, 5000);
});
