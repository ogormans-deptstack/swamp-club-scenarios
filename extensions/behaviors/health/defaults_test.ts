/**
 * Smoke tests for the exported `behavior` objects with their default deps,
 * and for the CloudWatch SDK wrapper with a fake sender. No network: default
 * mode is mock unless SWAMP_MOCK is exactly "false".
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior as http } from "./check_http.ts";
import { behavior as db } from "./check_database.ts";
import { behavior as logs } from "./check_logs.ts";
import { behavior as correlate } from "./correlate.ts";
import { behavior as routeAlert } from "./route_alert.ts";
import {
  type CloudWatchSender,
  createCloudWatchInsightsClient,
} from "./cloudwatch_client.ts";
import { MOCK_ENV_VAR } from "../_shared/mock.ts";

Deno.test("default exports run end-to-end in mock mode (healthy -> LOW, no alert channels)", async () => {
  const previous = Deno.env.get(MOCK_ENV_VAR);
  Deno.env.delete(MOCK_ENV_VAR);
  try {
    const store: Record<
      string,
      { name: string; specName: string; attributes: Record<string, unknown> }[]
    > = {};
    const runCheck = async (
      name: string,
      b: typeof http | typeof db | typeof logs,
      globalArgs: Record<string, unknown>,
    ) => {
      const t = createModelTestContext({
        globalArgs: b.globalArguments.parse(globalArgs),
      });
      // deno-lint-ignore no-explicit-any
      await b.methods.check.execute({}, t.context as any);
      store[name] = t.getWrittenResources().map((w) => ({
        name: w.name,
        specName: w.specName,
        attributes: w.data,
      }));
    };
    await runCheck("health-http", http, {
      services: [{ service_name: "a", url: "https://a.test/" }],
    });
    await runCheck("health-db", db, {
      databases: [{ db_name: "d", connectionString: "postgresql://u:p@h/db" }],
    });
    await runCheck("health-logs", logs, { logGroups: ["/g"] });
    const c = createModelTestContext({
      globalArgs: correlate.globalArguments.parse({}),
    });
    const readModelData = (n: string) => Promise.resolve(store[n] ?? []);
    await correlate.methods.evaluate.execute({ includeLogs: true }, {
      ...c.context,
      readModelData,
    });
    const verdict = c.getWrittenResources()[0].data;
    assertEquals(verdict.severity, "LOW");
    const r = createModelTestContext({
      globalArgs: routeAlert.globalArguments.parse({}),
    });
    await routeAlert.methods.route.execute(
      { severity: "LOW", reason: String(verdict.reason), details: {} },
      r.context,
    );
    assertEquals(r.getWrittenResources()[0].data.channels, []);
  } finally {
    if (previous !== undefined) Deno.env.set(MOCK_ENV_VAR, previous);
  }
});

Deno.test("CloudWatch client maps SDK responses and forwards commands", async () => {
  const sent: string[] = [];
  const replies: unknown[] = [
    { queryId: "q-9" },
    {
      status: "Complete",
      results: [[{ field: "@log", value: "1:/g" }, {
        field: "total",
        value: "4",
      }, {}]],
      statistics: { bytesScanned: 10.6 },
    },
    {},
    {},
  ];
  const sdk: CloudWatchSender = {
    send: (cmd) => {
      sent.push((cmd as { constructor: { name: string } }).constructor.name);
      return Promise.resolve(replies.shift());
    },
  };
  const client = createCloudWatchInsightsClient("us-east-1", sdk);
  assertEquals(
    await client.startQuery({
      logGroupNames: ["/g"],
      startTime: 0,
      endTime: 300,
      queryString: "q",
      limit: 1,
    }),
    "q-9",
  );
  const res = await client.getQueryResults("q-9");
  assertEquals(res, {
    status: "Complete",
    rows: [{ "@log": "1:/g", total: "4", "": "" }],
    bytesScanned: 11,
  });
  await client.stopQuery("q-9");
  assertEquals(sent, [
    "StartQueryCommand",
    "GetQueryResultsCommand",
    "StopQueryCommand",
  ]);
  const empty = await client.getQueryResults("q-9");
  assertEquals(empty, { status: "Unknown", rows: [], bytesScanned: 0 });
  await assertRejects(
    () =>
      client.startQuery({
        logGroupNames: [],
        startTime: 0,
        endTime: 1,
        queryString: "q",
        limit: 1,
      }),
    Error,
    "queryId",
  );
  assert(createCloudWatchInsightsClient("us-east-1"));
});
