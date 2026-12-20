import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { createCheckLogsBehavior } from "./check_logs.ts";
import {
  buildQueryString,
  type InsightsQuery,
  type InsightsResults,
  logGroupFromLogField,
  type LogsInsightsClient,
  LogsQueryError,
  rowsToSources,
  runInsightsQuery,
} from "./logs_query.ts";
import { LogResultSchema } from "./types.ts";
import { emptyUsage } from "../_shared/usage.ts";

const NOW = () => new Date("2026-12-20T00:10:00.000Z");
const GROUPS = ["/aws/lambda/api", "/aws/lambda/auth", "/ecs/data"];
const ctx = (extra: Record<string, unknown> = {}) =>
  createModelTestContext({
    globalArgs: {
      region: "us-east-1",
      source: "CloudWatch" as const,
      logGroups: GROUPS,
      maxLogGroups: 5,
      lookbackMinutes: 5,
      queryLimit: 100,
      errorPattern: "ERROR",
      pollIntervalMs: 0,
      maxPolls: 3,
      mockScenario: "healthy" as const,
      ...extra,
    },
  });

function fakeClient(results: InsightsResults[]) {
  const started: InsightsQuery[] = [];
  const stopped: string[] = [];
  const client: LogsInsightsClient = {
    startQuery: (q) => {
      started.push(q);
      return Promise.resolve("q-1");
    },
    getQueryResults: () =>
      Promise.resolve(
        results.shift() ?? { status: "Running", rows: [], bytesScanned: 0 },
      ),
    stopQuery: (id) => {
      stopped.push(id);
      return Promise.resolve();
    },
  };
  return { client, started, stopped };
}
const noSleep = () => Promise.resolve();

Deno.test("check-logs mock mode: deterministic rates and bytesScanned, no client", async () => {
  const b = createCheckLogsBehavior({
    mock: () => true,
    now: NOW,
    clientFactory: () => {
      throw new Error("no client in mock mode");
    },
  });
  const t = ctx({ mockScenario: "degraded" });
  await b.methods.check.execute({}, t.context);
  const [w] = t.getWrittenResources();
  assertEquals([w.specName, w.name], ["result", "logs"]);
  const data = LogResultSchema.parse(w.data);
  assertEquals(data.maxErrorRate, 12.5);
  assertEquals(data.sources.length, 3);
  assertEquals(data.usage.bytesScanned, 3 * 1_048_576);
  assertEquals(data.usage.apiCalls["logs:StartQuery"], 1);
});

Deno.test("check-logs real mode: 5-minute window, capped groups, hard limit, bytes metered", async () => {
  const { client, started } = fakeClient([
    { status: "Running", rows: [], bytesScanned: 0 },
    {
      status: "Complete",
      bytesScanned: 52_428.4,
      rows: [{
        "@log": "123456789012:/aws/lambda/api",
        total: "200",
        errors: "30",
      }],
    },
  ]);
  const b = createCheckLogsBehavior({
    mock: () => false,
    now: NOW,
    clientFactory: () => client,
    sleep: noSleep,
  });
  const t = ctx({ maxLogGroups: 2, queryLimit: 50 });
  await b.methods.check.execute({}, t.context);
  const data = LogResultSchema.parse(t.getWrittenResources()[0].data);
  const q = started[0];
  assertEquals(q.endTime - q.startTime, 300);
  assertEquals(q.endTime, Date.parse("2026-12-20T00:10:00.000Z") / 1000);
  assertEquals(q.logGroupNames, GROUPS.slice(0, 2));
  assertEquals(q.limit, 50);
  assertStringIncludes(q.queryString, "limit 50");
  assertEquals(data.skippedLogGroups, ["/ecs/data"]);
  assertEquals(data.sources[0], {
    source: "/aws/lambda/api",
    backend: "CloudWatch",
    totalCount: 200,
    errorCount: 30,
    errorRate: 15,
  });
  assertEquals(data.usage.apiCalls, {
    "logs:StartQuery": 1,
    "logs:GetQueryResults": 2,
  });
  assertEquals(data.usage.bytesScanned, 52_428);
  assertEquals(data.mocked, false);
});

Deno.test("check-logs real mode rejects Loki (mock-only backend)", async () => {
  const b = createCheckLogsBehavior({ mock: () => false, now: NOW });
  await assertRejects(
    () => b.methods.check.execute({}, ctx({ source: "Loki" }).context),
    Error,
    "Loki",
  );
});

Deno.test("runInsightsQuery stops the query when polling is exhausted", async () => {
  const { client, stopped } = fakeClient([]);
  const q = {
    logGroupNames: ["g"],
    startTime: 0,
    endTime: 300,
    queryString: "x",
    limit: 1,
  };
  await assertRejects(
    () =>
      runInsightsQuery(client, q, {
        pollIntervalMs: 0,
        maxPolls: 2,
        sleep: noSleep,
      }, emptyUsage(false)),
    Error,
    "stopped to cap cost",
  );
  assertEquals(stopped, ["q-1"]);
});

Deno.test("runInsightsQuery fails fast on terminal failure status", async () => {
  const { client } = fakeClient([{
    status: "Failed",
    rows: [],
    bytesScanned: 10,
  }]);
  const q = {
    logGroupNames: ["g"],
    startTime: 0,
    endTime: 300,
    queryString: "x",
    limit: 1,
  };
  await assertRejects(
    () =>
      runInsightsQuery(client, q, {
        pollIntervalMs: 0,
        maxPolls: 2,
        sleep: noSleep,
      }, emptyUsage(false)),
    Error,
    "Failed",
  );
});

const Q = {
  logGroupNames: ["g"],
  startTime: 0,
  endTime: 300,
  queryString: "x",
  limit: 1,
};
const POLL = { pollIntervalMs: 0, maxPolls: 2, sleep: noSleep };

Deno.test("runInsightsQuery attaches partial usage to a terminal-failure error", async () => {
  const { client, stopped } = fakeClient([
    { status: "Running", rows: [], bytesScanned: 4 },
    { status: "Failed", rows: [], bytesScanned: 10.4 },
  ]);
  const err = await assertRejects(
    () => runInsightsQuery(client, Q, POLL, emptyUsage(false)),
    LogsQueryError,
    "Failed",
  );
  assertEquals(err.usage.bytesScanned, 10);
  assertEquals(err.usage.apiCalls, {
    "logs:StartQuery": 1,
    "logs:GetQueryResults": 2,
  });
  assertEquals(err.status, "Failed");
  assertEquals(stopped, [], "an ended query is not stopped again");
});

Deno.test("runInsightsQuery records bytes seen before maxPolls ran out", async () => {
  const { client, stopped } = fakeClient([
    { status: "Running", rows: [], bytesScanned: 7 },
    { status: "Running", rows: [], bytesScanned: 99 },
  ]);
  const err = await assertRejects(
    () => runInsightsQuery(client, Q, POLL, emptyUsage(false)),
    LogsQueryError,
    "stopped to cap cost",
  );
  assertEquals(err.usage.bytesScanned, 99);
  assertEquals(stopped, ["q-1"]);
});

Deno.test("runInsightsQuery stops the query when getQueryResults throws", async () => {
  const { client, stopped } = fakeClient([
    { status: "Running", rows: [], bytesScanned: 5 },
  ]);
  const calls = { n: 0 };
  const flaky: LogsInsightsClient = {
    ...client,
    getQueryResults: (id) =>
      ++calls.n === 1
        ? client.getQueryResults(id)
        : Promise.reject(new Error("throttled")),
  };
  const err = await assertRejects(
    () => runInsightsQuery(flaky, Q, POLL, emptyUsage(false)),
    LogsQueryError,
    "throttled",
  );
  assertEquals(stopped, ["q-1"]);
  assertEquals(err.usage.bytesScanned, 5);
  assertEquals(err.usage.apiCalls["logs:GetQueryResults"], 1);
});

Deno.test("runInsightsQuery swallows and reports a stopQuery failure", async () => {
  const { client } = fakeClient([]);
  const stopErrors: unknown[] = [];
  const failingStop: LogsInsightsClient = {
    ...client,
    stopQuery: () => Promise.reject(new Error("stop denied")),
  };
  await assertRejects(
    () =>
      runInsightsQuery(failingStop, Q, {
        ...POLL,
        onStopError: (e) => stopErrors.push(e),
      }, emptyUsage(false)),
    LogsQueryError,
    "stopped to cap cost",
  );
  assertEquals(stopErrors.length, 1);
});

Deno.test("check-logs records partial usage when the query fails, then rethrows", async () => {
  const { client } = fakeClient([
    { status: "Timeout", rows: [], bytesScanned: 2_048 },
  ]);
  const b = createCheckLogsBehavior({
    mock: () => false,
    now: NOW,
    clientFactory: () => client,
    sleep: noSleep,
  });
  const t = ctx();
  const err = await assertRejects(
    () => b.methods.check.execute({}, t.context),
    LogsQueryError,
    "Timeout",
  );
  assertEquals(err.usage.bytesScanned, 2_048);
  const [w] = t.getWrittenResources();
  assertEquals([w.specName, w.name], ["failure", "logs-failure"]);
  const data = w.data as {
    usage: { bytesScanned: number };
    status: string;
    checkedAt: string;
  };
  assertEquals(data.usage.bytesScanned, 2_048);
  assertEquals(data.status, "Timeout");
  assertEquals(data.checkedAt, NOW().toISOString());
});

Deno.test("query helpers: query string, @log parsing, defensive row parsing", () => {
  const qs = buildQueryString("ERROR", 100);
  assertStringIncludes(qs, 'strcontains(@message, "ERROR")');
  assertStringIncludes(qs, "by @log");
  assertEquals(logGroupFromLogField("123:/a/b"), "/a/b");
  assertEquals(logGroupFromLogField("/plain"), "/plain");
  assertEquals(rowsToSources([{ total: "0" }])[0], {
    source: "unknown",
    backend: "CloudWatch",
    totalCount: 0,
    errorCount: 0,
    errorRate: 0,
  });
  assertEquals(
    rowsToSources([{ "@log": "g", total: "10", errors: "99" }])[0].errorCount,
    10,
  );
});

Deno.test("check-logs globalArguments cap the window, groups, limit and pattern", () => {
  const s = createCheckLogsBehavior().globalArguments;
  const ok = { logGroups: ["g"] };
  assert(s.safeParse(ok).success);
  assertEquals(s.parse(ok).lookbackMinutes, 5);
  assert(!s.safeParse({ ...ok, lookbackMinutes: 6 }).success);
  assert(!s.safeParse({ ...ok, queryLimit: 10_001 }).success);
  assert(!s.safeParse({ ...ok, maxLogGroups: 11 }).success);
  assert(!s.safeParse({ ...ok, errorPattern: 'x" | delete' }).success);
});
