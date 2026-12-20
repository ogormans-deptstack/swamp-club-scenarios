import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { createRouteAlertBehavior, LastAlertSchema } from "./route_alert.ts";
import {
  createMockPagerDuty,
  decideDedupe,
  fingerprintOf,
  formatMessage,
  MAX_MESSAGE_CHARS,
} from "./alerting.ts";

const T0 = Date.parse("2026-12-20T00:00:00.000Z");
const HOOK = "https://hooks.slack.com/services/T000/B000/secretpart";
type Args = {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  reason: string;
  ruleId?: string;
  details: Record<string, unknown>;
};
const HIGH: Args = {
  severity: "HIGH",
  reason: "http + db",
  ruleId: "high_mixed_failure",
  details: { downServices: ["api"] },
};

function setup(
  opts: {
    mock?: boolean;
    nowMs?: number;
    stored?: Record<string, Record<string, unknown>>;
    hook?: string;
    fetchOk?: boolean;
  } = {},
) {
  const pd = createMockPagerDuty();
  const posted: string[] = [];
  const b = createRouteAlertBehavior({
    mock: () => opts.mock ?? true,
    now: () => new Date(opts.nowMs ?? T0),
    pagerDuty: pd,
    fetchFn: (url) => {
      posted.push(url);
      return Promise.resolve(
        new Response("x", { status: opts.fetchOk === false ? 500 : 200 }),
      );
    },
  });
  const t = createModelTestContext({
    globalArgs: {
      slackWebhookUrl: opts.hook,
      pagerdutyRoutingKey: "pd-routing-key-123",
      source: "swamp-club-health",
    },
    storedResources: opts.stored ?? {},
  });
  return { b, t, pd, posted };
}

const written = (t: ReturnType<typeof setup>["t"]) => {
  const [w] = t.getWrittenResources();
  return { w, data: LastAlertSchema.parse(w.data) };
};

Deno.test("HIGH routes to pagerduty + slack; email unimplemented; mock sends nothing", async () => {
  const { b, t, pd, posted } = setup({ hook: HOOK });
  await b.methods.route.execute(HIGH, t.context);
  const { w, data } = written(t);
  assertEquals([w.specName, w.name], ["alert", "last-alert"]);
  assertEquals(data.attemptedChannels, ["pagerduty", "slack", "email"]);
  assertEquals(data.channels, ["pagerduty", "slack"]);
  assertEquals(
    data.deliveries.find((d) => d.channel === "email")?.error,
    "channel not implemented",
  );
  assertEquals(pd.events()[0].severity, "error");
  assertEquals(posted.length, 0);
  assertFalse(data.suppressed);
  assertEquals(data.lastSentAt, "2026-12-20T00:00:00.000Z");
  assertEquals(data.usage.apiCalls, {
    "pagerduty:Enqueue": 1,
    "slack:PostMessage": 1,
  });
  assertStringIncludes(data.message, "downServices: api");
  assertFalse(JSON.stringify(w.data).includes("secretpart"));
});

Deno.test("CRITICAL includes sms; MEDIUM is slack (+email) without paging", async () => {
  const crit = setup();
  await crit.b.methods.route.execute(
    { ...HIGH, severity: "CRITICAL" },
    crit.t.context,
  );
  assertEquals(written(crit.t).data.attemptedChannels, [
    "pagerduty",
    "slack",
    "email",
    "sms",
  ]);
  const med = setup();
  await med.b.methods.route.execute(
    { ...HIGH, severity: "MEDIUM" },
    med.t.context,
  );
  assertEquals(written(med.t).data.channels, ["slack"]);
  assertEquals(med.pd.events().length, 0);
});

Deno.test("duplicate within notification_frequency_ms is suppressed (no storm)", async () => {
  const first = setup();
  await first.b.methods.route.execute(HIGH, first.t.context);
  const stored = {
    "last-alert": written(first.t).data as unknown as Record<string, unknown>,
  };
  const second = setup({ nowMs: T0 + 599_999, stored });
  await second.b.methods.route.execute(HIGH, second.t.context);
  const { data } = written(second.t);
  assert(data.suppressed);
  assertEquals(data.channels, []);
  assertEquals(data.lastSentAt, "2026-12-20T00:00:00.000Z");
  assertEquals(second.pd.events().length, 0);
  const third = setup({ nowMs: T0 + 600_000, stored });
  await third.b.methods.route.execute(HIGH, third.t.context);
  assertFalse(written(third.t).data.suppressed);
});

Deno.test("escalation HIGH -> CRITICAL is never suppressed", async () => {
  const first = setup();
  await first.b.methods.route.execute(HIGH, first.t.context);
  const stored = {
    "last-alert": written(first.t).data as unknown as Record<string, unknown>,
  };
  const next = setup({ nowMs: T0 + 1_000, stored });
  await next.b.methods.route.execute({
    ...HIGH,
    severity: "CRITICAL",
    ruleId: "critical_http_down",
  }, next.t.context);
  assertFalse(written(next.t).data.suppressed);
});

const CRIT: Args = {
  ...HIGH,
  severity: "CRITICAL",
  ruleId: "critical_http_down",
};

async function runSeq(
  steps: readonly { args: Args; nowMs: number }[],
  initial: Record<string, unknown> | null = null,
) {
  const results = [];
  let stored = initial;
  for (const step of steps) {
    const s = setup({
      nowMs: step.nowMs,
      stored: stored ? { "last-alert": stored } : {},
    });
    await s.b.methods.route.execute(step.args, s.t.context);
    const { data } = written(s.t);
    results.push({ data, pages: s.pd.events().length });
    stored = data as unknown as Record<string, unknown>;
  }
  return results;
}

Deno.test("flapping CRITICAL -> HIGH -> CRITICAL within the window pages once per fingerprint", async () => {
  const [c1, h, c2, h2] = await runSeq([
    { args: CRIT, nowMs: T0 },
    { args: HIGH, nowMs: T0 + 60_000 },
    { args: CRIT, nowMs: T0 + 120_000 },
    { args: HIGH, nowMs: T0 + 180_000 },
  ]);
  assertFalse(c1.data.suppressed);
  assertFalse(h.data.suppressed);
  assert(c2.data.suppressed, "CRITICAL re-sent after flapping through HIGH");
  assertEquals(c2.pages, 0);
  assertEquals(c2.data.lastSentAt, "2026-12-20T00:00:00.000Z");
  assert(h2.data.suppressed, "HIGH re-sent after flapping through CRITICAL");
  assertEquals(Object.keys(h2.data.sentFingerprints ?? {}).sort(), [
    fingerprintOf("CRITICAL", "critical_http_down"),
    fingerprintOf("HIGH", "high_mixed_failure"),
  ]);
});

Deno.test("fingerprint history drops entries older than the largest notification window", async () => {
  const [, , last] = await runSeq([
    { args: CRIT, nowMs: T0 },
    { args: HIGH, nowMs: T0 + 1_000 },
    { args: HIGH, nowMs: T0 + 3_600_001 },
  ]);
  assertEquals(Object.keys(last.data.sentFingerprints ?? {}), [
    fingerprintOf("HIGH", "high_mixed_failure"),
  ]);
});

Deno.test("old stored alert shape (no fingerprint map) still dedupes its fingerprint", async () => {
  const first = setup();
  await first.b.methods.route.execute(HIGH, first.t.context);
  const { sentFingerprints: _drop, ...legacy } = written(first.t).data;
  const [again] = await runSeq(
    [{ args: HIGH, nowMs: T0 + 1_000 }],
    legacy as unknown as Record<string, unknown>,
  );
  assert(again.data.suppressed);
});

Deno.test("real mode posts to Slack and throws (no dedupe record) on delivery failure", async () => {
  const ok = setup({ mock: false, hook: HOOK });
  await ok.b.methods.route.execute(HIGH, ok.t.context);
  assertEquals(ok.posted, [HOOK]);
  const bad = setup({ mock: false, hook: HOOK, fetchOk: false });
  await assertRejects(
    () => bad.b.methods.route.execute(HIGH, bad.t.context),
    Error,
    "slack",
  );
  assertEquals(bad.t.getWrittenResources().length, 0);
});

Deno.test("decideDedupe edge cases", () => {
  const fp = fingerprintOf("HIGH", "r");
  assertFalse(decideDedupe(null, fp, "HIGH", T0).suppress);
  assertFalse(
    decideDedupe({ fingerprint: fp, lastSentAt: null }, fp, "HIGH", T0)
      .suppress,
  );
  assertFalse(
    decideDedupe(
      { fingerprint: "other", lastSentAt: new Date(T0).toISOString() },
      fp,
      "HIGH",
      T0,
    ).suppress,
  );
  assert(
    decideDedupe(
      { fingerprint: fp, lastSentAt: new Date(T0).toISOString() },
      fp,
      "HIGH",
      T0,
    ).suppress,
  );
});

Deno.test("formatMessage skips empty details and truncates", () => {
  const msg = formatMessage("LOW", "r", undefined, {
    empty: [],
    obj: { a: 1 },
    n: null,
  });
  assertFalse(msg.includes("empty"));
  assertStringIncludes(msg, 'obj: {"a":1}');
  assertEquals(
    formatMessage("LOW", "x".repeat(5_000), undefined, {}).length,
    MAX_MESSAGE_CHARS,
  );
});

Deno.test("routing args validated; secrets are sensitive", () => {
  const b = createRouteAlertBehavior();
  assertFalse(
    b.methods.route.arguments.safeParse({ severity: "SEV1", reason: "x" })
      .success,
  );
  assertFalse(
    b.methods.route.arguments.safeParse({ severity: "HIGH", reason: "" })
      .success,
  );
  assertEquals(
    b.globalArguments.shape.slackWebhookUrl.unwrap().meta()?.sensitive,
    true,
  );
  assertEquals(
    b.globalArguments.shape.pagerdutyRoutingKey.unwrap().meta()?.sensitive,
    true,
  );
});
