import { assertEquals, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { CorrelationSchema, createCorrelateBehavior } from "./correlate.ts";
import { mockDbChecks, mockHttpChecks, mockLogSources } from "./fixtures.ts";
import type { DataRecordLike, MockScenario } from "./types.ts";
import { emptyUsage } from "../_shared/usage.ts";

const NOW = new Date("2026-12-20T00:10:00.000Z");
const FRESH = "2026-12-20T00:09:00.000Z";
const STALE = "2026-12-19T00:00:00.000Z";
const usage = emptyUsage(true);
const SERVICES = ["a", "b", "c", "d"].map((n) => ({
  service_name: n,
  url: `https://${n}.test/`,
}));
const DBS = [{ db_name: "primary", role: "primary" as const }, {
  db_name: "replica",
  role: "replica" as const,
}];

function store(
  scenario: MockScenario,
  at = { http: FRESH, db: FRESH, logs: FRESH },
) {
  const services = mockHttpChecks(SERVICES, scenario, at.http);
  const databases = mockDbChecks(DBS, scenario, at.db);
  const sources = mockLogSources(["g1", "g2"], scenario);
  const rec = (
    name: string,
    attributes: Record<string, unknown>,
  ): DataRecordLike[] => [{ name, specName: "result", attributes }];
  return {
    "health-http": rec("http", {
      checkedAt: at.http,
      mocked: true,
      services,
      upCount: 0,
      downCount: 0,
      usage,
    }),
    "health-db": rec("database", {
      checkedAt: at.db,
      mocked: true,
      databases,
      downCount: 0,
      maxReplicationLag_ms: 0,
      usage,
    }),
    "health-logs": rec("logs", {
      checkedAt: at.logs,
      mocked: true,
      windowMinutes: 5,
      queriedLogGroups: ["g1", "g2"],
      skippedLogGroups: [],
      sources,
      errorCount: 0,
      maxErrorRate: 0,
      usage,
    }),
  } as Record<string, DataRecordLike[]>;
}

async function run(
  data: Record<string, DataRecordLike[]>,
  args: { includeLogs: boolean } = { includeLogs: true },
) {
  const b = createCorrelateBehavior({ now: () => NOW, mock: () => true });
  const t = createModelTestContext({
    globalArgs: {
      httpBehavior: "health-http",
      dbBehavior: "health-db",
      logsBehavior: "health-logs",
      maxAgeMs: 900_000,
    },
  });
  const reads: string[] = [];
  const readModelData = (name: string, spec?: string) => {
    reads.push(`${name}/${spec}`);
    return Promise.resolve(data[name] ?? []);
  };
  await b.methods.evaluate.execute(args, { ...t.context, readModelData });
  const [w] = t.getWrittenResources();
  return { w, out: CorrelationSchema.parse(w.data), reads };
}

Deno.test("correlate maps each mock scenario to its severity", async () => {
  const expected: Record<MockScenario, string> = {
    healthy: "LOW",
    lagging: "MEDIUM",
    degraded: "HIGH",
    outage: "CRITICAL",
  };
  for (const [scenario, sev] of Object.entries(expected)) {
    const { out } = await run(store(scenario as MockScenario));
    assertEquals(out.severity, sev, scenario);
  }
});

Deno.test("correlate reads the three check behaviors' result spec and writes correlation", async () => {
  const { w, out, reads } = await run(store("degraded"));
  assertEquals([w.specName, w.name], ["correlation", "correlation"]);
  assertEquals(reads, [
    "health-http/result",
    "health-db/result",
    "health-logs/result",
  ]);
  assertEquals(out.ruleId, "high_mixed_failure");
  assertEquals(out.details.downServices, ["a"]);
  assertEquals(out.details.downDatabases, ["primary"]);
  assertEquals(out.inputs, { http: "fresh", database: "fresh", logs: "fresh" });
  assertEquals(out.usage.apiCalls, {});
});

Deno.test("correlate excludes logs when includeLogs=false (throttled run)", async () => {
  const { out } = await run(store("degraded"), { includeLogs: false });
  assertEquals(out.inputs.logs, "excluded");
  // httpDown=1, dbDown=true -> still HIGH without logs
  assertEquals(out.severity, "HIGH");
  assertEquals(out.metrics.errorRate, 0);
});

Deno.test("correlate ignores stale log data instead of reusing an old run", async () => {
  const data = store("outage", { http: FRESH, db: FRESH, logs: STALE });
  const healthyHttp = store("healthy");
  const { out } = await run({
    ...data,
    "health-http": healthyHttp["health-http"],
  });
  assertEquals(out.inputs.logs, "stale");
  assertEquals(out.metrics.errorRate, 0);
});

Deno.test("correlate fails fast when neither HTTP nor DB data is fresh", async () => {
  await assertRejects(() => run({}), Error, "No fresh HTTP or database");
  const stale = store("healthy", { http: STALE, db: STALE, logs: FRESH });
  await assertRejects(() => run(stale), Error, "No fresh HTTP or database");
});

Deno.test("correlate skips records that fail schema validation", async () => {
  const data = store("healthy");
  const { out } = await run({
    ...data,
    "health-db": [{ name: "database", attributes: { junk: true } }],
  });
  assertEquals(out.inputs.database, "missing");
  assertEquals(out.severity, "LOW");
});
