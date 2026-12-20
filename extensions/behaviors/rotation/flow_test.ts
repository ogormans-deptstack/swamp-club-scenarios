/**
 * End-to-end rotation through all six behaviors against the in-memory fakes,
 * mirroring the workflow DAG: generate -> (rotate-db || update-config) ->
 * test-connection -> rollback on failure -> notify.
 */
import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior as generate } from "./generate_secret.ts";
import { behavior as rotateDb } from "./rotate_db_password.ts";
import { behavior as updateConfig } from "./update_app_config.ts";
import { behavior as testConn } from "./test_connection.ts";
import { behavior as rollback } from "./rollback.ts";
import { behavior as notify } from "./notify_slack.ts";
import {
  createFakeDb,
  createFakeSecretStore,
  type FakeDb,
  type FakeSecretStore,
} from "./fakes.ts";
import { parseCredentials, serializeCredentials } from "./secret_store.ts";
import { STAGE } from "./types.ts";
import type { InjectedDeps } from "./deps.ts";

const SECRET_ID = "swamp/app/db";
const OLD_PW = "old-password-0123456789";
const ADMIN_PW = "admin-password-0123456789";
const base = {
  region: "us-east-1",
  secretId: SECRET_ID,
  environment: "staging" as const,
  dbUser: "app_user",
};
const dbG = {
  ...base,
  dbHost: "db.internal",
  dbPort: 5432,
  dbName: "app",
  sslMode: "verify-full" as const,
};
const adminG = { ...dbG, adminUser: "rds_admin", adminPassword: ADMIN_PW };
const notifyG = { environment: "staging" as const, appName: "api" };

interface World {
  store: FakeSecretStore;
  db: FakeDb;
  oldVersion: string;
  captured: ReturnType<typeof createModelTestContext>[];
  slept: number[];
}

function world(opts: { failProbe?: boolean } = {}): World {
  const store = createFakeSecretStore();
  const db = createFakeDb({ failProbe: opts.failProbe });
  const oldVersion = store.seed(
    SECRET_ID,
    serializeCredentials({ username: "app_user", password: OLD_PW }),
  );
  db.seedUser("app_user", OLD_PW);
  db.seedUser("rds_admin", ADMIN_PW);
  return { store, db, oldVersion, captured: [], slept: [] };
}

function deps(w: World): InjectedDeps {
  return {
    store: w.store,
    db: w.db,
    mock: true,
    now: () => 0,
    sleep: (ms) => {
      w.slept.push(ms);
      return Promise.resolve();
    },
  };
}

function ctx<G extends object>(w: World, globalArgs: G, methodName: string) {
  const c = createModelTestContext<G>({ globalArgs, methodName });
  w.captured.push(c as unknown as ReturnType<typeof createModelTestContext>);
  return c;
}

async function runThroughApply(w: World) {
  const g = ctx(w, base, "generate");
  await generate.methods.generate.execute({
    length: 40,
    environment: "staging",
    _deps: deps(w),
  }, g.context);
  const secret = g.getWrittenResources()[0].data as Record<string, string>;
  const r = ctx(w, adminG, "rotate");
  const u = ctx(w, base, "promote");
  await Promise.all([
    rotateDb.methods.rotate.execute({
      versionId: secret.versionId,
      previousVersionId: secret.previousVersionId,
      newHash: secret.hash,
      oldHash: secret.previousHash,
      _deps: deps(w),
    }, r.context),
    updateConfig.methods.promote.execute({
      appName: "api",
      versionId: secret.versionId,
      _deps: deps(w),
    }, u.context),
  ]);
  return secret;
}

function allCapturedText(w: World): string {
  return JSON.stringify(w.captured.map((c) => ({
    resources: c.getWrittenResources().map((r) => r.data),
    logs: c.getLogs(),
    events: c.getEvents(),
  })));
}

async function newPassword(w: World, versionId: string): Promise<string> {
  return parseCredentials(
    (await w.store.getValue(SECRET_ID, { versionId })).secretString,
  ).password;
}

Deno.test("happy path: rotate, promote, verify, notify success", async () => {
  const w = world();
  const secret = await runThroughApply(w);
  const pw = await newPassword(w, secret.versionId);
  assertEquals(w.db.passwordOf("app_user"), pw);
  const stages = await w.store.listStages(SECRET_ID);
  assertEquals([...stages[secret.versionId]], [STAGE.current]);
  assertEquals([...stages[w.oldVersion]], [STAGE.previous]);

  const t = ctx(w, {
    ...dbG,
    attempts: 3,
    baseDelayMs: 5000,
    maxDelayMs: 15000,
    mockFailConnection: false,
  }, "test");
  await testConn.methods.test.execute({
    appName: "api",
    versionId: secret.versionId,
    _deps: deps(w),
  }, t.context);
  const conn = t.getWrittenResources()[0].data;
  assertEquals(conn.success, true);
  assertEquals(conn.attempts, 1);
  assertEquals(w.slept, []);

  const n = ctx(w, notifyG, "notify");
  await notify.methods.notify.execute({
    testStatus: "succeeded",
    costDecision: "allow",
    _deps: deps(w),
  }, n.context);
  assertEquals(n.getWrittenResources()[0].data.status, "success");
});

Deno.test("test-connection fails 3x with backoff, rollback restores DB + stages", async () => {
  const w = world({ failProbe: true });
  const secret = await runThroughApply(w);
  const t = ctx(w, {
    ...dbG,
    attempts: 3,
    baseDelayMs: 5000,
    maxDelayMs: 15000,
    mockFailConnection: false,
  }, "test");
  await assertRejects(
    () =>
      testConn.methods.test.execute({
        appName: "api",
        versionId: secret.versionId,
        _deps: deps(w),
      }, t.context),
    Error,
    "after 3 attempts",
  );
  assertEquals(w.slept, [5000, 10000]);
  assertEquals(t.getWrittenResources().length, 0);

  const rb = ctx(w, adminG, "rollback");
  const args = {
    pendingVersionId: secret.versionId,
    previousVersionId: secret.previousVersionId,
    _deps: deps(w),
  };
  await rollback.methods.rollback.execute(args, rb.context);
  assertEquals(w.db.passwordOf("app_user"), OLD_PW);
  const stages = await w.store.listStages(SECRET_ID);
  assert(stages[w.oldVersion].includes(STAGE.current));
  assertFalse(stages[secret.versionId].includes(STAGE.current));
  const result = rb.getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(result.restoredVersionId, w.oldVersion);
  assertEquals(result.alreadyRolledBack, false);

  // idempotent: a second rollback changes nothing and says so
  const rb2 = ctx(w, adminG, "rollback");
  await rollback.methods.rollback.execute(args, rb2.context);
  assertEquals(rb2.getWrittenResources()[0].data.alreadyRolledBack, true);
  assertEquals(w.db.passwordOf("app_user"), OLD_PW);

  const n = ctx(w, notifyG, "notify");
  await notify.methods.notify.execute({
    testStatus: "failed",
    rollbackStatus: "succeeded",
    _deps: deps(w),
  }, n.context);
  assertEquals(n.getWrittenResources()[0].data.status, "failure");
});

Deno.test("rollback: ALTER USER failure leaves secret stages untouched; retry completes", async () => {
  const w = world();
  const secret = await runThroughApply(w);
  const before = await w.store.listStages(SECRET_ID);
  const failingDb = {
    ...w.db,
    setPassword: () => Promise.reject(new Error("ALTER USER denied")),
  };
  const args = {
    pendingVersionId: secret.versionId,
    previousVersionId: secret.previousVersionId,
  };
  const rb = ctx(w, adminG, "rollback");
  await assertRejects(
    () =>
      rollback.methods.rollback.execute({
        ...args,
        _deps: { ...deps(w), db: failingDb },
      }, rb.context),
    Error,
    "ALTER USER denied",
  );
  assertEquals(await w.store.listStages(SECRET_ID), before);
  assertEquals(rb.getWrittenResources().length, 0);

  const retry = ctx(w, adminG, "rollback");
  await rollback.methods.rollback.execute(
    { ...args, _deps: deps(w) },
    retry.context,
  );
  assertEquals(w.db.passwordOf("app_user"), OLD_PW);
  const after = await w.store.listStages(SECRET_ID);
  assert(after[w.oldVersion].includes(STAGE.current));
});

Deno.test("redaction: raw secrets never appear in resources, logs or events", async () => {
  const w = world({ failProbe: true });
  const secret = await runThroughApply(w);
  const pw = await newPassword(w, secret.versionId);
  const t = ctx(w, {
    ...dbG,
    attempts: 3,
    baseDelayMs: 1,
    maxDelayMs: 1,
    mockFailConnection: false,
  }, "test");
  const err = await assertRejects(() =>
    testConn.methods.test.execute({
      appName: "api",
      versionId: secret.versionId,
      _deps: deps(w),
    }, t.context)
  );
  const rb = ctx(w, adminG, "rollback");
  await rollback.methods.rollback.execute({
    pendingVersionId: secret.versionId,
    previousVersionId: secret.previousVersionId,
    _deps: deps(w),
  }, rb.context);
  const n = ctx(w, notifyG, "notify");
  await notify.methods.notify.execute({
    message: "rotation for api (see runbook)",
    _deps: deps(w),
  }, n.context);

  const text = allCapturedText(w) + (err as Error).message;
  assert(pw.length >= 40);
  for (const s of [pw, OLD_PW, ADMIN_PW]) {
    assertFalse(text.includes(s), "secret leaked");
  }
  assert(
    text.includes(secret.hash),
    "hash should be present as proof of change",
  );
  assert(
    w.captured.every((c) =>
      c.getWrittenResources().every((r) => "usage" in r.data)
    ),
  );
});
