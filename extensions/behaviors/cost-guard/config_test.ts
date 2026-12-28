import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { limitsFor, loadCostLimits, parseCostLimits } from "./config.ts";
import { VALID_CONFIG_YAML } from "./fixtures/config.ts";

const REPO_CONFIG = new URL(
  "../../../config/cost-limits.yaml",
  import.meta.url,
);

Deno.test("config: the repo's cost-limits.yaml validates", async () => {
  const cfg = parseCostLimits(await Deno.readTextFile(REPO_CONFIG));
  assertEquals(cfg.workflows["health-check-and-alert"].maxRunsPerHour, 12);
  assertEquals(
    cfg.workflows["health-check-and-alert"].maxLogsBytesPerDay,
    1073741824,
  );
  assertEquals(cfg.workflows["cloud-resource-audit"].maxRunsPerHour, 4);
  assertEquals(cfg.workflows["credential-rotation"].maxRunsPerHour, 2);
  assertEquals(cfg.workflows["cost-guard-daily"].maxRunsPerDay, 2);
  assertEquals(cfg.pricing.perCallUsd["ce:*"], 0.01);
  assertEquals(
    cfg.budget.source,
    "metered",
    "judge swamp's own metered spend (no CE calls burning credits)",
  );
  assertEquals(
    cfg.budget.monthlyUsd,
    15,
    "free-plan account: $100 credits over ~6 months",
  );
  assert(cfg.budget.hardCapMtdUsd < cfg.budget.monthlyUsd);
});

/** Instances a run can pick by input: `<base><variant>`. */
const INSTANCE_SETS = [
  {
    workflow: "credential-rotation",
    bases: [
      "rotation-secret",
      "rotation-db",
      "rotation-config",
      "rotation-test",
      "rotation-rollback",
      "rotation-notify",
    ],
    variants: ["", "-development", "-production"],
  },
  {
    workflow: "health-check-and-alert",
    bases: ["health-http", "health-db", "health-logs", "health-correlate"],
    variants: ["", "-lagging", "-degraded", "-outage"],
  },
];

Deno.test("config: the meter covers every instance a run can pick by input", async () => {
  const cfg = parseCostLimits(await Deno.readTextFile(REPO_CONFIG));
  for (const { workflow, bases, variants } of INSTANCE_SETS) {
    const metered = cfg.workflows[workflow].behaviors;
    for (const base of bases) {
      for (const variant of variants) {
        const name = `${base}${variant}`;
        assert(metered.includes(name), `${workflow} does not meter ${name}`);
      }
    }
  }
});

Deno.test("config: budget.source defaults to account (backward compatible)", () => {
  assertEquals(parseCostLimits(VALID_CONFIG_YAML).budget.source, "account");
});

Deno.test("config: budget.source accepts metered, rejects anything else", () => {
  const withSource = (v: string) =>
    VALID_CONFIG_YAML.replace(
      "monthlyUsd: 100",
      `monthlyUsd: 100\n  source: ${v}`,
    );
  assertEquals(parseCostLimits(withSource("metered")).budget.source, "metered");
  assertThrows(
    () => parseCostLimits(withSource("org")),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("config: defaults are applied", () => {
  const cfg = parseCostLimits(VALID_CONFIG_YAML);
  assertEquals(cfg.cache.ttlMinutes, 60);
  assertEquals(cfg.failMode, "closed");
  assertEquals(cfg.meter.spikeMultiplier, 2);
});

Deno.test("config: invalid YAML is rejected", () => {
  assertThrows(
    () => parseCostLimits("budget: [unclosed"),
    Error,
    "not valid YAML",
  );
});

Deno.test("config: schema violations are rejected with a clear message", () => {
  const bad = VALID_CONFIG_YAML.replace("monthlyUsd: 100", "monthlyUsd: -5");
  assertThrows(
    () => parseCostLimits(bad),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("config: unknown keys are rejected (typo protection)", () => {
  const bad = VALID_CONFIG_YAML.replace("failMode: closed", "failmode: closed");
  assertThrows(
    () => parseCostLimits(bad),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("config: throttle threshold must be below block threshold", () => {
  const bad = VALID_CONFIG_YAML.replace(
    "throttleForecastPct: 80",
    "throttleForecastPct: 120",
  );
  assertThrows(() => parseCostLimits(bad), Error, "throttleForecastPct");
});

Deno.test("config: softRunsPerHour above maxRunsPerHour is rejected", () => {
  const bad = VALID_CONFIG_YAML.replace(
    "softRunsPerHour: 3",
    "softRunsPerHour: 9",
  );
  assertThrows(() => parseCostLimits(bad), Error, "softRunsPerHour");
});

Deno.test("config: malformed pricing key is rejected", () => {
  const bad = VALID_CONFIG_YAML.replace('"ce:*": 0.01', '"ce GetCost": 0.01');
  assertThrows(
    () => parseCostLimits(bad),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("config: empty document is rejected", () => {
  assertThrows(
    () => parseCostLimits(""),
    Error,
    "cost-limits config is invalid",
  );
});

Deno.test("config: limitsFor falls back to defaults for unknown workflows", () => {
  const cfg = parseCostLimits(VALID_CONFIG_YAML);
  const known = limitsFor(cfg, "wf-a");
  assert(known.known);
  assertEquals(known.maxRunsPerHour, 4);
  const unknown = limitsFor(cfg, "something-else");
  assertEquals(unknown.known, false);
  assertEquals(unknown.maxRunsPerHour, 6);
});

Deno.test("config: loadCostLimits reads through the injected reader", async () => {
  const cfg = await loadCostLimits(
    "/x.yaml",
    () => Promise.resolve(VALID_CONFIG_YAML),
  );
  assertEquals(cfg.budget.monthlyUsd, 100);
});

Deno.test("config: loadCostLimits reports unreadable files", async () => {
  await assertRejects(
    () =>
      loadCostLimits(
        "/missing.yaml",
        () => Promise.reject(new Error("ENOENT")),
      ),
    Error,
    "cannot read cost-limits config /missing.yaml",
  );
});
