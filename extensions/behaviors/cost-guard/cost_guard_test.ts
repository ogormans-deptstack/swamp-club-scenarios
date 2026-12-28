import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior } from "./cost_guard.ts";
import type { CostDataClient } from "./cost_data.ts";
import type { GuardContext, GuardDeps } from "./guard_args.ts";
import type { DataRecord } from "./runtime.ts";
import { VALID_CONFIG_YAML } from "./fixtures/config.ts";

const T0 = new Date("2026-12-20T10:00:00.000Z");
const minutes = (m: number) => new Date(T0.getTime() + m * 60_000);
const GLOBAL = { configPath: "config/cost-limits.yaml", region: "us-east-1" };

function counting(over: Partial<CostDataClient> = {}) {
  const state = { calls: 0 };
  const tick = (v: number) => {
    state.calls += 1;
    return Promise.resolve(v);
  };
  const client: CostDataClient = {
    getCostAndUsageUsd: () => tick(10),
    getCostForecastUsd: () => tick(20),
    describeBudgetUsd: () => tick(100),
    ...over,
  };
  return { client, state };
}

function harness(records: Record<string, DataRecord[]> = {}) {
  const t = createModelTestContext({ globalArgs: GLOBAL });
  const context = {
    ...t.context,
    readModelData: (name: string) => Promise.resolve(records[name] ?? []),
  } as unknown as GuardContext;
  const latest = (name: string) =>
    [...t.getWrittenResources()].reverse().find((r) => r.name === name)
      ?.data as Record<string, unknown>;
  return { context, latest, written: t.getWrittenResources };
}

function deps(
  now: Date,
  client: CostDataClient,
  yaml = VALID_CONFIG_YAML,
): Partial<GuardDeps> {
  return {
    now: () => now,
    mock: true,
    costClient: client,
    readText: () => Promise.resolve(yaml),
  };
}

const preflight = behavior.methods.preflight.execute;
const meter = behavior.methods.meter.execute;

Deno.test("preflight: allow writes decision, cache and ledger", async () => {
  const h = harness();
  const { client } = counting();
  await preflight({ workflow: "wf-a", _deps: deps(T0, client) }, h.context);
  const d = h.latest("decision-wf-a");
  assertEquals(d.decision, "allow");
  assertEquals(d.forecastUsd, 30);
  assertEquals(d.costDataSource, "live");
  assertExists(h.latest("cost-snapshot"));
  assertEquals((h.latest("mock-runs-wf-a").runs as string[]).length, 1);
});

Deno.test("preflight: cache hit makes 0 Cost Explorer calls within 1h, refetches after", async () => {
  const h = harness();
  const { client, state } = counting();
  await preflight({ workflow: "wf-a", _deps: deps(T0, client) }, h.context);
  assertEquals(state.calls, 3);
  await preflight(
    { workflow: "wf-a", _deps: deps(minutes(59), client) },
    h.context,
  );
  assertEquals(
    state.calls,
    3,
    "second run inside the TTL must not call Cost Explorer",
  );
  assertEquals(h.latest("decision-wf-a").costDataSource, "cache");
  await preflight(
    { workflow: "wf-a", _deps: deps(minutes(61), client) },
    h.context,
  );
  assertEquals(state.calls, 6, "expired cache refetches once");
});

Deno.test("preflight: fails closed on Cost Explorer error with no cache", async () => {
  const h = harness();
  const { client } = counting({
    getCostAndUsageUsd: () => Promise.reject(new Error("AccessDenied")),
  });
  await preflight({ workflow: "wf-a", _deps: deps(T0, client) }, h.context);
  const d = h.latest("decision-wf-a");
  assertEquals(d.decision, "block");
  assertEquals(d.costDataSource, "unavailable");
  assertEquals(d.costDataError, "AccessDenied");
  assertEquals(
    h.latest("mock-runs-wf-a"),
    undefined,
    "blocked runs are not admitted to the ledger",
  );
  assertEquals((d.slack as { mocked: boolean }).mocked, true);
});

Deno.test("preflight: runs-per-hour limit blocks the 5th run in an hour", async () => {
  const h = harness();
  const { client } = counting();
  for (const m of [0, 10, 20, 30]) {
    await preflight(
      { workflow: "wf-a", _deps: deps(minutes(m), client) },
      h.context,
    );
  }
  assertEquals(
    h.latest("decision-wf-a").decision,
    "throttle",
    "4th run hits the soft limit (3)",
  );
  await preflight(
    { workflow: "wf-a", _deps: deps(minutes(40), client) },
    h.context,
  );
  const d = h.latest("decision-wf-a");
  assertEquals(d.decision, "block");
  assertEquals(d.runsInLastHour, 4);
  await preflight(
    { workflow: "wf-a", _deps: deps(minutes(71), client) },
    h.context,
  );
  assertEquals(h.latest("decision-wf-a").runsInLastHour, 2, "window slides");
});

Deno.test("preflight: mock runs never use up a real run's limits", async () => {
  const h = harness();
  const { client } = counting();
  const run = (m: number, mock: boolean) =>
    preflight(
      { workflow: "wf-a", _deps: { ...deps(minutes(m), client), mock } },
      h.context,
    );
  for (const m of [0, 1, 2, 3]) await run(m, true);
  await run(4, true);
  assertEquals(h.latest("decision-wf-a").decision, "block", "mock limit used");
  await run(5, false);
  const d = h.latest("decision-wf-a");
  assertEquals(d.decision, "allow");
  assertEquals(d.runsInLastHour, 0);
  assertEquals((h.latest("runs-wf-a").runs as string[]).length, 1);
});

Deno.test("preflight: invalid config is rejected (step fails => workflow fails closed)", async () => {
  const h = harness();
  const { client } = counting();
  await assertRejects(
    () =>
      preflight(
        { workflow: "wf-a", _deps: deps(T0, client, "version: 2") },
        h.context,
      ),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("preflight: rejects a malformed workflow name", async () => {
  const h = harness();
  const { client } = counting();
  await assertRejects(() =>
    preflight({ workflow: "../etc", _deps: deps(T0, client) }, h.context)
  );
});

Deno.test("preflight: default mock mode uses fixtures, no injected client", async () => {
  const h = harness();
  await preflight({
    workflow: "wf-a",
    _deps: {
      now: () => T0,
      mock: true,
      readText: () => Promise.resolve(VALID_CONFIG_YAML),
    },
  }, h.context);
  const d = h.latest("decision-wf-a");
  assertEquals(d.budgetUsd, 500);
  assert((d.usage as { mocked: boolean }).mocked);
});

const usageRec = (
  name: string,
  version: number,
  ce: number,
  mocked = true,
): DataRecord => ({
  name,
  version,
  attributes: {
    usage: {
      apiCalls: { "ce:GetCostAndUsage": ce },
      bytesScanned: 0,
      mocked,
    },
  },
});

Deno.test("meter: prices new usage once and includes own preflight usage", async () => {
  const h = harness({ "beh-one": [usageRec("x", 1, 2)], "beh-two": [] });
  const { client } = counting();
  await preflight({ workflow: "wf-a", _deps: deps(T0, client) }, h.context);
  await meter({ workflow: "wf-a", _deps: deps(minutes(1), client) }, h.context);
  const m = h.latest("meter-wf-a");
  const latest = m.latest as { costUsd: number; sourceCount: number };
  assertEquals(latest.sourceCount, 2);
  assertEquals(
    Math.round(latest.costUsd * 100),
    4,
    "2 behavior CE calls + 2 preflight CE calls",
  );
  await meter({ workflow: "wf-a", _deps: deps(minutes(2), client) }, h.context);
  assertEquals(
    (h.latest("meter-wf-a").latest as { costUsd: number }).costUsd,
    0,
    "no double counting",
  );
});

Deno.test("meter: alerts Slack when run cost > 2x rolling average", async () => {
  const records: Record<string, DataRecord[]> = { "beh-one": [] };
  const h = harness(records);
  const { client } = counting();
  for (let i = 1; i <= 3; i++) {
    records["beh-one"] = [usageRec("x", i, 1)];
    await meter(
      { workflow: "wf-a", _deps: deps(minutes(i), client) },
      h.context,
    );
  }
  assertEquals(h.latest("meter-wf-a").slack, null);
  records["beh-one"] = [usageRec("x", 4, 5)];
  await meter({ workflow: "wf-a", _deps: deps(minutes(4), client) }, h.context);
  const m = h.latest("meter-wf-a");
  assert((m.analysis as { spike: boolean }).spike);
  const slack = m.slack as { text: string; mocked: boolean };
  assert(slack.mocked);
  assert(slack.text.includes("5.0x"));
});

Deno.test("meter: fails loudly when readModelData is unavailable", async () => {
  const t = createModelTestContext({ globalArgs: GLOBAL });
  const ctx = {
    ...t.context,
    readModelData: undefined,
  } as unknown as GuardContext;
  const { client } = counting();
  await assertRejects(
    () => meter({ workflow: "wf-a", _deps: deps(T0, client) }, ctx),
    Error,
    "readModelData is unavailable",
  );
});

const METERED_YAML = VALID_CONFIG_YAML.replace(
  "monthlyUsd: 100",
  "monthlyUsd: 100\n  source: metered",
);

const meterRunAt = (runAt: string, costUsd: number) => ({
  runAt,
  costUsd,
  bytesScanned: 0,
  apiCalls: {},
  unpricedOps: [],
  sourceCount: 1,
  mocked: false, // real runs: mock runs never count toward metered spend
});

Deno.test("preflight metered: judges swamp spend from meter ledgers, 0 Cost Explorer calls", async () => {
  const h = harness({ "beh-one": [usageRec("x", 1, 100, false)] });
  const { client, state } = counting();
  // Real mode: mock runs never count toward metered spend.
  const d = (now: Date) => ({
    ...deps(now, client, METERED_YAML),
    mock: false,
  });
  await preflight({ workflow: "wf-a", _deps: d(T0) }, h.context);
  await meter({ workflow: "wf-a", _deps: d(minutes(1)) }, h.context);
  await h.context.writeResource("meterRun", "meter-wf-daily", {
    workflow: "wf-daily",
    runs: [meterRunAt("2026-12-02T00:00:00.000Z", 4)],
    seen: {},
  });
  await preflight({ workflow: "wf-daily", _deps: d(minutes(2)) }, h.context);
  assertEquals(
    state.calls,
    0,
    "metered mode never calls Cost Explorer/Budgets",
  );
  const rec = h.latest("decision-wf-daily");
  assertEquals(rec.spendSource, "metered");
  assertEquals(rec.costDataSource, "live");
  assertEquals(rec.monthToDateUsd, 5, "$1 metered wf-a run + $4 wf-daily");
  assertEquals(rec.budgetUsd, 100);
  assertEquals((rec.usage as { apiCalls: object }).apiCalls, {});
  assertEquals(h.latest("cost-snapshot").source, "metered");
});

Deno.test("preflight metered: over-budget swamp spend blocks with a metered reason", async () => {
  const h = harness();
  const { client } = counting();
  await h.context.writeResource("meterRun", "meter-wf-a", {
    workflow: "wf-a",
    runs: [meterRunAt("2026-12-10T00:00:00.000Z", 96)],
    seen: {},
  });
  await preflight(
    { workflow: "wf-a", _deps: deps(T0, client, METERED_YAML) },
    h.context,
  );
  const rec = h.latest("decision-wf-a");
  assertEquals(rec.decision, "block");
  assert(
    (rec.reasons as string[]).includes(
      "swamp metered spend month-to-date $96.00 >= hard cap $95.00",
    ),
  );
});

Deno.test("preflight metered: corrupt meter ledger fails closed (essential throttles)", async () => {
  const h = harness();
  const { client } = counting();
  await h.context.writeResource("meterRun", "meter-wf-a", {
    workflow: "wf-a",
    runs: "garbage",
  });
  const run = (wf: string) =>
    preflight(
      { workflow: wf, _deps: deps(T0, client, METERED_YAML) },
      h.context,
    );
  await run("wf-a");
  const rec = h.latest("decision-wf-a");
  assertEquals(rec.decision, "block");
  assertEquals(rec.costDataSource, "unavailable");
  assert(String(rec.costDataError).includes("meter-wf-a"));
  await run("wf-essential");
  assertEquals(h.latest("decision-wf-essential").decision, "throttle");
});
