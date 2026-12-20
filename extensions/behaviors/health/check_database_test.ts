import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { createCheckDatabaseBehavior, type DbProbe } from "./check_database.ts";
import { LAG_SQL, lagFromRow } from "./pg_probe.ts";
import { DbResultSchema } from "./types.ts";

const SECRET_A = "postgresql://app:hunter2pw@primary.internal:5432/app";
const SECRET_B = "postgresql://app:hunter2pw@replica.internal:5432/app";
const DATABASES = [
  { db_name: "primary", connectionString: SECRET_A, role: "primary" as const },
  { db_name: "replica", connectionString: SECRET_B, role: "replica" as const },
];
const NOW = () => new Date("2026-12-20T00:00:00.000Z");
const ctx = (extra: Record<string, unknown> = {}) =>
  createModelTestContext({
    globalArgs: {
      databases: DATABASES,
      timeoutMs: 5000,
      mockScenario: "healthy" as const,
      ...extra,
    },
  });

Deno.test("check-database mock mode never calls the probe", async () => {
  const probe: DbProbe = () => Promise.reject(new Error("should not run"));
  const b = createCheckDatabaseBehavior({ mock: () => true, now: NOW, probe });
  const t = ctx({ mockScenario: "lagging" });
  await b.methods.check.execute({}, t.context);
  const [w] = t.getWrittenResources();
  assertEquals([w.specName, w.name], ["result", "database"]);
  const data = DbResultSchema.parse(w.data);
  assertEquals(data.maxReplicationLag_ms, 45_000);
  assertEquals(data.databases.map((d) => d.status), ["UP", "UP"]);
  assertEquals(data.usage.apiCalls["postgres:Query"], 2);
});

Deno.test("check-database real mode: lag, DOWN on error, secrets never written", async () => {
  const probe: DbProbe = (conn) =>
    conn === SECRET_A
      ? Promise.reject(new Error(`connect ECONNREFUSED ${SECRET_A}`))
      : Promise.resolve({ lagMs: 1234.6, inRecovery: true });
  const b = createCheckDatabaseBehavior({ mock: () => false, now: NOW, probe });
  const t = ctx();
  await b.methods.check.execute({}, t.context);
  const raw = JSON.stringify(t.getWrittenResources()[0].data);
  const data = DbResultSchema.parse(t.getWrittenResources()[0].data);
  assertEquals(data.databases[0].status, "DOWN");
  assertEquals(data.databases[1], {
    ...data.databases[1],
    status: "UP",
    replicationLag_ms: 1235,
    role: "replica",
  });
  assertEquals(data.downCount, 1);
  assertFalse(raw.includes("hunter2pw"));
  assertStringIncludes(data.databases[0].error ?? "", "ECONNREFUSED");
});

Deno.test("check-database rejects non-postgres schemes without probing", async () => {
  let calls = 0;
  const probe: DbProbe = () => {
    calls++;
    return Promise.resolve({ lagMs: 0, inRecovery: false });
  };
  const b = createCheckDatabaseBehavior({ mock: () => false, now: NOW, probe });
  const t = ctx({
    databases: [{
      db_name: "cache",
      connectionString: "redis://cache:6379",
      role: "replica",
    }],
  });
  await b.methods.check.execute({}, t.context);
  const data = DbResultSchema.parse(t.getWrittenResources()[0].data);
  assertEquals(calls, 0);
  assertStringIncludes(data.databases[0].error ?? "", "postgres");
});

Deno.test("connectionString is marked sensitive in globalArguments", () => {
  const schema = createCheckDatabaseBehavior().globalArguments;
  const conn = schema.shape.databases.element.shape.connectionString;
  assertEquals(conn.meta()?.sensitive, true);
  assert(!schema.safeParse({ databases: [] }).success);
});

Deno.test("lag SQL uses replay timestamp and pg_stat_replication; lagFromRow is safe", () => {
  assertStringIncludes(LAG_SQL, "pg_last_xact_replay_timestamp()");
  assertStringIncludes(LAG_SQL, "pg_stat_replication");
  assertEquals(lagFromRow({ in_recovery: true, lag_ms: "250.4" }), {
    lagMs: 250.4,
    inRecovery: true,
  });
  assertEquals(lagFromRow(undefined), { lagMs: 0, inRecovery: false });
  assertEquals(lagFromRow({ in_recovery: false, lag_ms: null }), {
    lagMs: 0,
    inRecovery: false,
  });
});
