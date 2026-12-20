import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import {
  fetchMeteredSnapshot,
  meteredForecastUsd,
  meteredMonthToDateUsd,
} from "./metered_spend.ts";
import type { RunRecord } from "./meter.ts";

const NOW = new Date("2026-12-20T10:00:00.000Z");

const run = (costUsd: number, runAt: string): RunRecord => ({
  runAt,
  costUsd,
  bytesScanned: 0,
  apiCalls: {},
  unpricedOps: [],
  sourceCount: 1,
  mocked: false, // real runs: mock runs never count toward metered spend
});

const state = (runs: RunRecord[], extra: Record<string, unknown> = {}) => ({
  workflow: "x",
  runs,
  seen: {},
  ...extra,
});

function reader(records: Record<string, unknown>) {
  const asked: string[] = [];
  const read = (wf: string) => {
    asked.push(wf);
    const r = records[wf];
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve((r ?? null) as Record<string, unknown> | null);
  };
  return { read, asked };
}

Deno.test("meteredMonthToDateUsd: sums this UTC month only, across workflows", async () => {
  const { read, asked } = reader({
    "wf-a": state([
      run(1, "2026-11-30T23:59:59.000Z"),
      run(0.25, "2026-12-01T00:00:00.000Z"),
      run(0.5, "2026-12-20T09:00:00.000Z"),
    ]),
    "wf-b": state([run(2, "2026-12-10T00:00:00.000Z")]),
  });
  const mtd = await meteredMonthToDateUsd(read, ["wf-a", "wf-b", "wf-c"], NOW);
  assertAlmostEquals(mtd, 2.75);
  assertEquals(asked, ["wf-a", "wf-b", "wf-c"]);
});

Deno.test("meteredMonthToDateUsd: prefers the meter's month total (history may be trimmed)", async () => {
  const { read } = reader({
    "wf-a": state([run(1, "2026-12-20T09:00:00.000Z")], {
      month: { month: "2026-12", costUsd: 7 },
    }),
    "wf-b": state([run(2, "2026-12-10T00:00:00.000Z")], {
      month: { month: "2026-11", costUsd: 99 },
    }),
  });
  assertAlmostEquals(
    await meteredMonthToDateUsd(read, ["wf-a", "wf-b"], NOW),
    9,
  );
});

Deno.test("meteredMonthToDateUsd: no ledger yet is $0", async () => {
  const { read } = reader({});
  assertEquals(await meteredMonthToDateUsd(read, ["wf-a"], NOW), 0);
});

Deno.test("meteredForecastUsd: linear projection incl. today; day 1 guarded", () => {
  assertAlmostEquals(meteredForecastUsd(10, NOW), (10 / 20) * 31);
  const day1 = new Date("2026-02-01T00:05:00.000Z");
  assertEquals(meteredForecastUsd(2, day1), 2 * 28);
  assertEquals(meteredForecastUsd(0, day1), 0);
});

Deno.test("fetchMeteredSnapshot: metered snapshot, zero billable calls", async () => {
  const { read } = reader({
    "wf-a": state([run(4, "2026-12-05T00:00:00.000Z")]),
  });
  const out = await fetchMeteredSnapshot({
    read,
    workflows: ["wf-a"],
    now: NOW,
    budgetUsd: 25,
    mocked: true,
  });
  assertEquals(out.error, undefined);
  assertEquals(out.snapshot?.source, "metered");
  assertEquals(out.snapshot?.budgetSource, "config");
  assertEquals(out.snapshot?.forecastSource, "linear");
  assertEquals(out.snapshot?.monthToDateUsd, 4);
  assertAlmostEquals(out.snapshot!.forecastUsd, 4 / 20 * 31);
  assertEquals(out.snapshot?.budgetUsd, 25);
  assertEquals(out.usage.apiCalls, {});
});

Deno.test("fetchMeteredSnapshot: corrupt ledger is an error (fail closed), never $0", async () => {
  const { read } = reader({
    "wf-a": state([run(4, "2026-12-05T00:00:00.000Z")]),
    "wf-b": { workflow: "wf-b", runs: [{ costUsd: "lots" }] },
  });
  const out = await fetchMeteredSnapshot({
    read,
    workflows: ["wf-a", "wf-b"],
    now: NOW,
    budgetUsd: 25,
    mocked: false,
  });
  assertEquals(out.snapshot, undefined);
  assert(out.error?.includes("meter-wf-b"), out.error);
});

Deno.test("fetchMeteredSnapshot: unreadable ledger is an error", async () => {
  const { read } = reader({ "wf-a": new Error("datastore offline") });
  const out = await fetchMeteredSnapshot({
    read,
    workflows: ["wf-a"],
    now: NOW,
    budgetUsd: 25,
    mocked: false,
  });
  assertEquals(out.snapshot, undefined);
  assert(out.error?.includes("datastore offline"), out.error);
});
