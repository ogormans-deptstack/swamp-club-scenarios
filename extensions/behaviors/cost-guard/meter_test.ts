import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertFalse,
} from "@std/assert";
import {
  analyzeRun,
  appendRun,
  bytesOnDay,
  collectUsage,
  estimateCost,
  formatAlert,
  monthCostUsd,
  parseMeterState,
  priceFor,
  type RunRecord,
  sourcesFromRecords,
} from "./meter.ts";
import { appendLedger, countSince, parseLedger } from "./ledger.ts";
import { limitsFor, parseCostLimits } from "./config.ts";
import { VALID_CONFIG_YAML } from "./fixtures/config.ts";

const cfg = parseCostLimits(VALID_CONFIG_YAML);
const NOW = new Date("2026-12-20T10:00:00.000Z");

function run(
  costUsd: number,
  runAt = "2026-12-19T10:00:00.000Z",
  bytes = 0,
): RunRecord {
  return {
    runAt,
    costUsd,
    bytesScanned: bytes,
    apiCalls: {},
    unpricedOps: [],
    sourceCount: 1,
    mocked: false,
  };
}

const usage = (apiCalls: Record<string, number>, bytesScanned = 0) => ({
  usage: { apiCalls, bytesScanned, mocked: true },
});

Deno.test("priceFor: exact op beats service wildcard; unknown is undefined", () => {
  assertEquals(priceFor("ce:GetCostForecast", cfg.pricing), 0.01);
  assertEquals(priceFor("secretsmanager:GetRandomPassword", cfg.pricing), 0);
  assertEquals(
    priceFor("secretsmanager:PutSecretValue", cfg.pricing),
    0.000005,
  );
  assertEquals(priceFor("lambda:Invoke", cfg.pricing), undefined);
});

Deno.test("estimateCost: calls plus bytes scanned, unpriced ops listed", () => {
  const est = estimateCost(
    {
      apiCalls: { "ce:GetCostAndUsage": 3, "lambda:Invoke": 2 },
      bytesScanned: 2 * 1024 ** 3,
      mocked: true,
    },
    cfg.pricing,
  );
  assertAlmostEquals(est.callsUsd, 0.03, 1e-12);
  assertAlmostEquals(est.bytesUsd, 0.01, 1e-12);
  assertAlmostEquals(est.totalUsd, 0.04, 1e-12);
  assertEquals(est.unpricedOps, ["lambda:Invoke"]);
});

Deno.test("sourcesFromRecords: reads usage, flags invalid usage, uses externalUsage", () => {
  const recs = [
    { name: "a", version: 2, attributes: usage({ "ce:GetCostAndUsage": 1 }) },
    { name: "b", version: 1, attributes: { usage: { apiCalls: { x: -1 } } } },
    { name: "c", version: 1, attributes: { nothing: true } },
  ];
  const out = sourcesFromRecords("beh-one", recs, undefined);
  assertEquals(out.sources.map((s) => s.key), ["beh-one/a"]);
  assertEquals(out.invalid, ["beh-one/b"]);
  const ext = sourcesFromRecords("cost-explorer", [recs[2]], {
    "ce:GetCostAndUsage": 1,
  });
  assertEquals(ext.sources[0].usage.apiCalls, { "ce:GetCostAndUsage": 1 });
  assertFalse(ext.sources[0].usage.mocked);
});

/** What swamp itself writes under a behavior's name on every method call. */
const METHOD_REPORTS = [
  {
    name: "report-swamp-method-summary",
    version: 1,
    dataType: "report",
    attributes: {},
  },
  {
    name: "report-swamp-method-summary-json",
    version: 1,
    dataType: "report",
    attributes: {},
  },
];
const EXTERNAL = { "ce:GetCostAndUsage": 1 };

Deno.test("sourcesFromRecords: swamp's own method reports are not billable calls", () => {
  const failed = sourcesFromRecords("cost-explorer", METHOD_REPORTS, EXTERNAL);
  assertEquals(failed.sources, [], "a failed call writes only reports");
  const drivers = {
    name: "cost-drivers",
    version: 1,
    dataType: "resource",
    attributes: { drivers: [] },
  };
  const succeeded = sourcesFromRecords(
    "cost-explorer",
    [...METHOD_REPORTS, drivers],
    EXTERNAL,
  );
  assertEquals(
    succeeded.sources.map((s) => s.key),
    ["cost-explorer/cost-drivers"],
    "one successful call is charged once",
  );
});

Deno.test("collectUsage: a mock run whose cost-explorer call failed stays mocked", () => {
  const summary = {
    name: "finops-summary",
    version: 1,
    attributes: usage({ "ce:GetAnomalies": 1 }),
  };
  const sources = [
    ...sourcesFromRecords("finops-report", [summary], undefined).sources,
    ...sourcesFromRecords("cost-explorer", METHOD_REPORTS, EXTERNAL).sources,
  ];
  const total = collectUsage(sources, {});
  assertEquals(total.usage.apiCalls, { "ce:GetAnomalies": 1 });
  assert(total.usage.mocked, "a mocked run never counts as metered spend");
});

Deno.test("collectUsage: counts only versions not seen before", () => {
  const { sources } = sourcesFromRecords("beh-one", [
    {
      name: "a",
      version: 2,
      attributes: usage({ "ce:GetCostAndUsage": 1 }, 10),
    },
    {
      name: "b",
      version: 5,
      attributes: usage({ "ce:GetCostAndUsage": 2 }, 5),
    },
  ], undefined);
  const first = collectUsage(sources, {});
  assertEquals(first.counted, 2);
  assertEquals(first.usage.apiCalls["ce:GetCostAndUsage"], 3);
  assertEquals(first.usage.bytesScanned, 15);
  const again = collectUsage(sources, first.seen);
  assertEquals(again.counted, 0);
  assertEquals(again.usage.apiCalls, {});
});

Deno.test("analyzeRun: spike when cost > 2x rolling average", () => {
  const history = [run(0.02), run(0.02), run(0.02)];
  const limits = limitsFor(cfg, "wf-a");
  const ok = analyzeRun(
    run(0.04, NOW.toISOString()),
    history,
    cfg.meter,
    limits,
  );
  assertFalse(ok.spike, "exactly 2x is not a spike");
  const spike = analyzeRun(
    run(0.05, NOW.toISOString()),
    history,
    cfg.meter,
    limits,
  );
  assert(spike.spike);
  assertAlmostEquals(spike.baselineUsd!, 0.02, 1e-12);
  assert(spike.alerts[0].includes("2.5x"));
});

Deno.test("analyzeRun: no spike alerts before minBaselineRuns or below minAlertUsd", () => {
  const limits = limitsFor(cfg, "wf-a");
  assertFalse(
    analyzeRun(run(5), [run(0.01), run(0.01)], cfg.meter, limits).spike,
  );
  assertFalse(
    analyzeRun(run(0.005), [run(0), run(0), run(0)], cfg.meter, limits).spike,
  );
  assert(
    analyzeRun(run(0.02), [run(0), run(0), run(0)], cfg.meter, limits).spike,
  );
});

Deno.test("analyzeRun: baseline uses only the last N runs", () => {
  const meter = { ...cfg.meter, baselineRuns: 3 };
  const history = [run(100), run(1), run(1), run(1)];
  const out = analyzeRun(run(3), history, meter, limitsFor(cfg, "wf-a"));
  assertEquals(out.baselineUsd, 1);
  assert(out.spike);
});

Deno.test("analyzeRun: daily bytes cap exceeded alerts", () => {
  const today = NOW.toISOString();
  const history = [
    run(0, "2026-12-20T01:00:00.000Z", 600),
    run(0, "2026-12-19T23:00:00.000Z", 900),
  ];
  const out = analyzeRun(
    run(0, today, 500),
    history,
    cfg.meter,
    limitsFor(cfg, "wf-a"),
  );
  assertEquals(out.bytesToday, 1100);
  assert(out.bytesCapExceeded);
  assertEquals(out.alerts.length, 1);
  assertFalse(
    analyzeRun(
      run(0, today, 500),
      history,
      cfg.meter,
      limitsFor(cfg, "wf-daily"),
    ).bytesCapExceeded,
  );
});

Deno.test("analyzeRun: mock runs are no baseline for a real run, and use none of its bytes", () => {
  const mock = (bytes: number): RunRecord => ({
    ...run(0, "2026-12-20T01:00:00.000Z", bytes),
    mocked: true,
  });
  const out = analyzeRun(
    run(0.02, NOW.toISOString(), 500),
    [mock(600), mock(600), mock(600)],
    cfg.meter,
    limitsFor(cfg, "wf-a"),
  );
  assertEquals(out.baselineUsd, null);
  assertEquals(out.bytesToday, 500);
  assertEquals(out.alerts, []);
});

Deno.test("bytesOnDay sums the UTC day only", () => {
  assertEquals(
    bytesOnDay([
      run(0, "2026-12-20T00:00:00.000Z", 7),
      run(0, "2026-12-19T23:59:59.000Z", 9),
    ], "2026-12-20"),
    7,
  );
});

Deno.test("parseMeterState / appendRun: tolerant parse, bounded immutable append", () => {
  assertEquals(parseMeterState(null), { runs: [], seen: {} });
  assertEquals(parseMeterState({ runs: [], seen: {}, month: "bad" }), {
    runs: [],
    seen: {},
  });
  assertEquals(parseMeterState({ runs: "nope" }), { runs: [], seen: {} });
  const s0 = parseMeterState({ runs: [run(1)], seen: { "x/a": "1" } });
  const s1 = appendRun(s0, run(2), { "x/a": "2" }, 1);
  assertEquals(s1.runs.length, 1);
  assertEquals(s1.runs[0].costUsd, 2);
  assertEquals(s1.seen["x/a"], "2");
  assertEquals(s0.runs[0].costUsd, 1, "input not mutated");
});

Deno.test("formatAlert names the workflow and the alerts", () => {
  const text = formatAlert("wf-a", run(0.5), ["spike!"]);
  assert(text.includes("wf-a"));
  assert(text.includes("spike!"));
  assert(text.includes("$0.5000"));
});

Deno.test("ledger: counts runs in window, prunes old entries, tolerates garbage", () => {
  assertEquals(parseLedger({ runs: [1, "x"] }), []);
  const l = parseLedger({
    runs: ["2026-12-20T09:30:00.000Z", "2026-12-20T08:00:00.000Z"],
  });
  assertEquals(countSince(l, NOW, 60 * 60_000), 1);
  const next = appendLedger(
    ["2026-12-18T00:00:00.000Z", ...l],
    NOW,
    25 * 60 * 60_000,
  );
  assertEquals(next.length, 3);
  assertEquals(next[2], NOW.toISOString());
});

Deno.test("appendRun: keeps a UTC-month cost total that survives history trimming", () => {
  const s0 = parseMeterState({
    runs: [
      run(1, "2026-11-30T23:00:00.000Z"),
      run(2, "2026-12-01T01:00:00.000Z"),
    ],
    seen: {},
  });
  const s1 = appendRun(s0, run(3, "2026-12-02T00:00:00.000Z"), {}, 1);
  assertEquals(s1.runs.length, 1);
  assertEquals(s1.month, { month: "2026-12", costUsd: 5 }, "seeded from runs");
  const s2 = appendRun(s1, run(4, "2026-12-03T00:00:00.000Z"), {}, 1);
  assertEquals(s2.month, { month: "2026-12", costUsd: 9 });
  const s3 = appendRun(s2, run(0.5, "2027-01-01T00:00:00.000Z"), {}, 1);
  assertEquals(s3.month, { month: "2027-01", costUsd: 0.5 }, "resets monthly");
  assertEquals(s2.month?.costUsd, 9, "input not mutated");
});

Deno.test("mock runs never count toward metered month spend", () => {
  const run = (runAt: string, costUsd: number, mocked: boolean): RunRecord => ({
    runAt,
    costUsd,
    bytesScanned: 0,
    apiCalls: {},
    unpricedOps: [],
    sourceCount: 1,
    mocked,
  });
  const empty = { runs: [] as RunRecord[], seen: {} };
  const s1 = appendRun(
    empty,
    run("2026-12-20T10:00:00.000Z", 1.5, true),
    {},
    200,
  );
  const s2 = appendRun(
    s1,
    run("2026-12-20T11:00:00.000Z", 0.25, false),
    {},
    200,
  );
  assertEquals(monthCostUsd(s2, "2026-12"), 0.25);
  // Fallback path (no running total, e.g. records written before it existed).
  assertEquals(monthCostUsd({ runs: s2.runs, seen: {} }, "2026-12"), 0.25);
});
