import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertFalse,
} from "@std/assert";
import {
  type CostDataClient,
  createMockCostClient,
  fetchSnapshot,
  isFresh,
  monthWindow,
  resolveSnapshot,
} from "./cost_data.ts";
import { emptyUsage } from "../_shared/usage.ts";

interface Counted extends CostDataClient {
  calls: () => number;
}

function stubClient(over: Partial<CostDataClient> = {}): Counted {
  let n = 0;
  const count = <T>(v: T) => {
    n += 1;
    return Promise.resolve(v);
  };
  return {
    getCostAndUsageUsd: over.getCostAndUsageUsd ?? (() => count(40)),
    getCostForecastUsd: over.getCostForecastUsd ?? (() => count(20)),
    describeBudgetUsd: over.describeBudgetUsd ?? (() => count(200)),
    calls: () => n,
  };
}

const NOW = new Date("2026-12-20T10:00:00.000Z");

Deno.test("monthWindow: mid-month and first-of-month", () => {
  assertEquals(monthWindow(NOW), {
    monthStart: "2026-12-01",
    today: "2026-12-20",
    nextMonthStart: "2027-01-01",
    dayOfMonth: 20,
    daysInMonth: 31,
  });
  const first = monthWindow(new Date("2026-02-01T00:30:00Z"));
  assertEquals(first.nextMonthStart, "2026-03-01");
  assertEquals(first.daysInMonth, 28);
});

Deno.test("fetchSnapshot: forecast = month-to-date + remaining forecast", async () => {
  const out = await fetchSnapshot(stubClient(), NOW, 500, false);
  assertEquals(out.snapshot?.monthToDateUsd, 40);
  assertEquals(out.snapshot?.forecastUsd, 60);
  assertEquals(out.snapshot?.budgetUsd, 200);
  assertEquals(out.snapshot?.budgetSource, "aws-budgets");
  assertEquals(out.usage.apiCalls, {
    "ce:GetCostAndUsage": 1,
    "ce:GetCostForecast": 1,
    "budgets:DescribeBudget": 1,
  });
});

Deno.test("fetchSnapshot: skips month-to-date call on the 1st", async () => {
  const out = await fetchSnapshot(
    stubClient(),
    new Date("2026-12-01T05:00:00Z"),
    500,
    false,
  );
  assertEquals(out.snapshot?.monthToDateUsd, 0);
  assertEquals(out.usage.apiCalls["ce:GetCostAndUsage"], undefined);
});

Deno.test("fetchSnapshot: budget falls back to config when absent or failing", async () => {
  const none = await fetchSnapshot(
    stubClient({ describeBudgetUsd: () => Promise.resolve(null) }),
    NOW,
    500,
    false,
  );
  assertEquals(none.snapshot?.budgetUsd, 500);
  assertEquals(none.snapshot?.budgetSource, "config");
  const failing = await fetchSnapshot(
    stubClient({
      describeBudgetUsd: () => Promise.reject(new Error("denied")),
    }),
    NOW,
    500,
    false,
  );
  assertEquals(failing.snapshot?.budgetSource, "config");
});

Deno.test("fetchSnapshot: linear projection when forecast data is unavailable", async () => {
  const err = Object.assign(new Error("not enough data"), {
    name: "DataUnavailableException",
  });
  const out = await fetchSnapshot(
    stubClient({ getCostForecastUsd: () => Promise.reject(err) }),
    NOW,
    500,
    false,
  );
  assertEquals(out.snapshot?.forecastSource, "linear");
  // 40 USD over 19 complete days, projected over 31 days
  assertAlmostEquals(out.snapshot!.forecastUsd, (40 / 19) * 31, 1e-9);
});

Deno.test("fetchSnapshot: Cost Explorer failure returns an error, not a snapshot", async () => {
  const out = await fetchSnapshot(
    stubClient({
      getCostAndUsageUsd: () => Promise.reject(new Error("throttled")),
    }),
    NOW,
    500,
    false,
  );
  assertEquals(out.snapshot, undefined);
  assertEquals(out.error, "throttled");
});

Deno.test("fetchSnapshot: rejects negative or non-finite amounts", async () => {
  const out = await fetchSnapshot(
    stubClient({ getCostAndUsageUsd: () => Promise.resolve(Number.NaN) }),
    NOW,
    500,
    false,
  );
  assertEquals(out.snapshot, undefined);
  assert(out.error?.includes("invalid"));
});

Deno.test("isFresh: within ttl only, never from the future", () => {
  const snap = { fetchedAt: "2026-12-20T09:30:00.000Z" };
  assert(isFresh(snap, NOW, 60 * 60_000));
  assertFalse(isFresh(snap, NOW, 30 * 60_000));
  assertFalse(
    isFresh({ fetchedAt: "2026-12-20T11:00:00.000Z" }, NOW, 60 * 60_000),
  );
});

Deno.test("resolveSnapshot: cache hit avoids Cost Explorer; expiry refetches", async () => {
  const client = stubClient();
  const ttlMs = 60 * 60_000;
  const fetch = (now: Date) => () => fetchSnapshot(client, now, 500, false);

  const first = await resolveSnapshot({
    cachedRaw: null,
    now: NOW,
    ttlMs,
    mock: false,
    fetch: fetch(NOW),
  });
  assert(first.refreshed);
  assertEquals(client.calls(), 3);

  const later = new Date(NOW.getTime() + 59 * 60_000);
  const second = await resolveSnapshot({
    cachedRaw: first.snapshot,
    now: later,
    ttlMs,
    mock: false,
    fetch: fetch(later),
  });
  assert(second.fromCache);
  assertEquals(client.calls(), 3, "no Cost Explorer calls within the TTL");
  assertEquals(second.usage.apiCalls, {});

  const expired = new Date(NOW.getTime() + 61 * 60_000);
  const third = await resolveSnapshot({
    cachedRaw: first.snapshot,
    now: expired,
    ttlMs,
    mock: false,
    fetch: fetch(expired),
  });
  assert(third.refreshed);
  assertEquals(client.calls(), 6);
  assertEquals(third.usage.apiCalls["ce:GetCostForecast"], 1);
});

Deno.test("resolveSnapshot: corrupt cache is ignored", async () => {
  const out = await resolveSnapshot({
    cachedRaw: { fetchedAt: "yesterday", monthToDateUsd: "lots" },
    now: NOW,
    ttlMs: 60_000,
    mock: false,
    fetch: () => fetchSnapshot(stubClient(), NOW, 500, false),
  });
  assert(out.refreshed);
});

Deno.test("resolveSnapshot: fetch error with stale cache yields no snapshot", async () => {
  const stale = (await fetchSnapshot(
    stubClient(),
    new Date("2026-12-19T00:00:00Z"),
    500,
    false,
  ))
    .snapshot;
  const out = await resolveSnapshot({
    cachedRaw: stale,
    now: NOW,
    ttlMs: 60 * 60_000,
    mock: false,
    fetch: () =>
      fetchSnapshot(
        stubClient({
          getCostForecastUsd: () => Promise.reject(new Error("boom")),
        }),
        NOW,
        500,
        false,
      ),
  });
  assertEquals(out.snapshot, null);
  assertEquals(out.error, "boom");
});

Deno.test("createMockCostClient: serves fixture numbers", async () => {
  const c = createMockCostClient();
  const out = await fetchSnapshot(c, NOW, 500, true);
  assert(out.snapshot!.mocked);
  assert(out.usage.mocked);
  assert(out.snapshot!.forecastUsd > out.snapshot!.monthToDateUsd);
});

Deno.test("resolveSnapshot: a mock-mode cache never satisfies a real-mode run", async () => {
  const client = stubClient();
  const mocked = await resolveSnapshot({
    cachedRaw: null,
    now: NOW,
    ttlMs: 3_600_000,
    mock: true,
    fetch: () => fetchSnapshot(client, NOW, 500, true),
  });
  assert(mocked.snapshot?.mocked);
  const before = client.calls();
  const real = await resolveSnapshot({
    cachedRaw: mocked.snapshot,
    now: NOW,
    ttlMs: 3_600_000,
    mock: false,
    fetch: () => fetchSnapshot(client, NOW, 500, false),
  });
  assertEquals(real.fromCache, false);
  assertEquals(client.calls() - before, 3);
});

Deno.test("resolveSnapshot: a cache from last month is never reused", async () => {
  const client = stubClient();
  const dec31 = new Date("2026-12-31T23:30:00Z");
  const jan1 = new Date("2027-01-01T00:10:00Z");
  const first = await resolveSnapshot({
    cachedRaw: null,
    now: dec31,
    ttlMs: 3_600_000,
    mock: false,
    fetch: () => fetchSnapshot(client, dec31, 500, false),
  });
  const before = client.calls();
  const next = await resolveSnapshot({
    cachedRaw: first.snapshot,
    now: jan1,
    ttlMs: 3_600_000,
    mock: false,
    fetch: () => fetchSnapshot(client, jan1, 500, false),
  });
  assertEquals(next.fromCache, false);
  assert(client.calls() > before);
});

Deno.test("fetchSnapshot: account snapshots are labelled source=account", async () => {
  const out = await fetchSnapshot(stubClient(), NOW, 500, false);
  assertEquals(out.snapshot?.source, "account");
});

Deno.test("resolveSnapshot: caches never mix account and metered sources", async () => {
  const cached = {
    monthToDateUsd: 300,
    forecastUsd: 600,
    budgetUsd: 500,
    budgetSource: "config",
    fetchedAt: NOW.toISOString(),
    mocked: false,
  };
  let fetched = 0;
  const fetch = () => {
    fetched += 1;
    return Promise.resolve({ usage: emptyUsage(false), error: "x" });
  };
  const base = { now: NOW, ttlMs: 3_600_000, mock: false, fetch };
  const legacy = await resolveSnapshot({
    ...base,
    cachedRaw: cached,
    source: "account",
  });
  assert(legacy.fromCache, "a snapshot without source is an account snapshot");
  const metered = await resolveSnapshot({
    ...base,
    cachedRaw: cached,
    source: "metered",
  });
  assertFalse(metered.fromCache);
  assertEquals(fetched, 1);
  const back = await resolveSnapshot({
    ...base,
    cachedRaw: { ...cached, source: "metered" },
    source: "account",
  });
  assertFalse(back.fromCache);
});
