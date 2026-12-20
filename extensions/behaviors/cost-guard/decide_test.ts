import { assertArrayIncludes, assertEquals } from "@std/assert";
import { decide, type DecideInput } from "./decide.ts";
import { limitsFor, parseCostLimits } from "./config.ts";
import { VALID_CONFIG_YAML } from "./fixtures/config.ts";

const cfg = parseCostLimits(VALID_CONFIG_YAML);

function input(over: Partial<DecideInput> = {}): DecideInput {
  return {
    limits: limitsFor(cfg, "wf-a"),
    budget: cfg.budget,
    failMode: cfg.failMode,
    snapshot: {
      monthToDateUsd: 10,
      forecastUsd: 50,
      budgetUsd: 100,
      budgetSource: "config",
      fetchedAt: "2026-12-20T00:00:00.000Z",
      mocked: true,
    },
    runsInLastHour: 0,
    runsToday: 0,
    bytesToday: 0,
    ...over,
  };
}

function withSpend(
  monthToDateUsd: number,
  forecastUsd: number,
): Partial<DecideInput> {
  return { snapshot: { ...input().snapshot!, monthToDateUsd, forecastUsd } };
}

Deno.test("decide: allow when well under budget", () => {
  const d = decide(input());
  assertEquals(d.decision, "allow");
  assertEquals(d.reasons, []);
});

Deno.test("decide: forecast 79.99% allows, 80% throttles (boundary)", () => {
  assertEquals(decide(input(withSpend(10, 79.99))).decision, "allow");
  const d = decide(input(withSpend(10, 80)));
  assertEquals(d.decision, "throttle");
  assertArrayIncludes(d.reasons, [
    "account spend forecast 80.0% of budget >= throttle 80%",
  ]);
});

Deno.test("decide: forecast 99.99% throttles, 100% blocks (boundary)", () => {
  assertEquals(decide(input(withSpend(10, 99.99))).decision, "throttle");
  const d = decide(input(withSpend(10, 100)));
  assertEquals(d.decision, "block");
  assertArrayIncludes(d.reasons, [
    "account spend forecast 100.0% of budget >= block 100%",
  ]);
});

Deno.test("decide: month-to-date at the hard cap blocks", () => {
  assertEquals(decide(input(withSpend(94.99, 99))).decision, "throttle");
  const d = decide(input(withSpend(95, 99)));
  assertEquals(d.decision, "block");
  assertArrayIncludes(d.reasons, [
    "account spend month-to-date $95.00 >= hard cap $95.00",
  ]);
});

Deno.test("decide: runs-per-hour limit blocks at the limit, soft limit throttles", () => {
  assertEquals(decide(input({ runsInLastHour: 2 })).decision, "allow");
  assertEquals(decide(input({ runsInLastHour: 3 })).decision, "throttle");
  const d = decide(input({ runsInLastHour: 4 }));
  assertEquals(d.decision, "block");
  assertArrayIncludes(d.reasons, ["4 runs in the last hour >= limit 4"]);
});

Deno.test("decide: runs-per-day limit blocks", () => {
  const limits = limitsFor(cfg, "wf-daily");
  assertEquals(decide(input({ limits, runsToday: 1 })).decision, "allow");
  assertEquals(decide(input({ limits, runsToday: 2 })).decision, "block");
});

Deno.test("decide: daily log-bytes cap throttles", () => {
  assertEquals(decide(input({ bytesToday: 999 })).decision, "allow");
  const d = decide(input({ bytesToday: 1000 }));
  assertEquals(d.decision, "throttle");
  assertArrayIncludes(d.reasons, ["1000 log bytes scanned today >= cap 1000"]);
});

Deno.test("decide: fail closed blocks when no cost data", () => {
  const d = decide(input({ snapshot: null, fetchError: "ce down" }));
  assertEquals(d.decision, "block");
  assertArrayIncludes(d.reasons, [
    "account spend data unavailable (ce down) and no fresh cache: failMode=closed",
  ]);
});

Deno.test("decide: essential workflows throttle instead of block on missing data", () => {
  const limits = limitsFor(cfg, "wf-essential");
  assertEquals(
    decide(input({ limits, snapshot: null, fetchError: "x" })).decision,
    "throttle",
  );
});

Deno.test("decide: essential workflows throttle instead of block on budget pressure", () => {
  const limits = limitsFor(cfg, "wf-essential");
  assertEquals(
    decide(input({ limits, ...withSpend(99, 120) })).decision,
    "throttle",
  );
});

Deno.test("decide: essential workflows still block on run-rate limits", () => {
  const limits = limitsFor(cfg, "wf-essential");
  assertEquals(decide(input({ limits, runsInLastHour: 2 })).decision, "block");
});

Deno.test("decide: fail open allows with a reason", () => {
  const d = decide(
    input({ failMode: "open", snapshot: null, fetchError: "x" }),
  );
  assertEquals(d.decision, "allow");
  assertEquals(d.reasons.length, 1);
});

Deno.test("decide: unknown workflow is noted", () => {
  const d = decide(input({ limits: limitsFor(cfg, "nope") }));
  assertArrayIncludes(d.reasons, [
    "workflow not listed in cost-limits config; default limits applied",
  ]);
  assertEquals(d.decision, "allow");
});

Deno.test("decide: metered budgets name swamp metered spend in reasons", () => {
  const budget = { ...cfg.budget, source: "metered" as const };
  const d = decide(input({ budget, ...withSpend(95, 100) }));
  assertEquals(d.decision, "block");
  assertArrayIncludes(d.reasons, [
    "swamp metered spend forecast 100.0% of budget >= block 100%",
    "swamp metered spend month-to-date $95.00 >= hard cap $95.00",
  ]);
  const missing = decide(input({ budget, snapshot: null, fetchError: "bad" }));
  assertArrayIncludes(missing.reasons, [
    "swamp metered spend data unavailable (bad) and no fresh cache: failMode=closed",
  ]);
});
