import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { behavior as generate } from "./generate_secret.ts";
import { behavior as rotateDb } from "./rotate_db_password.ts";
import { behavior as updateConfig, planPromote } from "./update_app_config.ts";
import { behavior as testConn } from "./test_connection.ts";
import { behavior as rollback, planRollback } from "./rollback.ts";
import {
  behavior as notify,
  deriveOutcome,
  formatMessage,
} from "./notify_slack.ts";
import { mockWorld, resetMockWorld } from "./fakes.ts";
import { STAGE, TYPE_PREFIX } from "./types.ts";

const base = {
  region: "us-east-1",
  secretId: "swamp/mock/db",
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
const adminG = {
  ...dbG,
  adminUser: "rds_admin",
  adminPassword: "admin-pw-0123456789",
};
const testG = {
  ...dbG,
  attempts: 2,
  baseDelayMs: 0,
  maxDelayMs: 0,
  mockFailConnection: false,
};
const notifyG = { environment: "staging" as const, appName: "api" };
const H = "a".repeat(64);

/** Fresh process-wide mock world per test, reset even when the test fails. */
function withFreshMockWorld(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    resetMockWorld();
    try {
      await run();
    } finally {
      resetMockWorld();
    }
  };
}

function ctx<G extends object>(globalArgs: G) {
  return createModelTestContext<G>({ globalArgs });
}

Deno.test("all six behaviors export the expected types and methods", () => {
  const all = [generate, rotateDb, updateConfig, testConn, rollback, notify];
  assertEquals(all.map((b) => b.type.replace(`${TYPE_PREFIX}/`, "")), [
    "generate-secret",
    "rotate-db-password",
    "update-app-config",
    "test-connection",
    "rollback",
    "notify-slack",
  ]);
  assert(all.every((b) => Object.keys(b.methods).length === 1));
});

Deno.test(
  "default mock mode (process-wide fakes) runs the whole rotation",
  withFreshMockWorld(async () => {
    const g = ctx(base);
    await generate.methods.generate.execute({ length: 32 }, g.context);
    const s = g.getWrittenResources()[0].data as Record<string, string>;
    assert(s.usage && (s.usage as unknown as { mocked: boolean }).mocked);
    const rotateArgs = {
      versionId: s.versionId,
      previousVersionId: s.previousVersionId,
      newHash: s.hash,
      oldHash: s.previousHash,
    };
    await rotateDb.methods.rotate.execute(rotateArgs, ctx(adminG).context);
    await updateConfig.methods.promote.execute({
      appName: "api",
      versionId: s.versionId,
    }, ctx(base).context);
    // promote is idempotent
    const again = ctx(base);
    await updateConfig.methods.promote.execute({
      appName: "api",
      versionId: s.versionId,
    }, again.context);
    assertEquals(again.getWrittenResources()[0].data.actions, []);
    const t = ctx(testG);
    await testConn.methods.test.execute({ appName: "api" }, t.context);
    assertEquals(t.getWrittenResources()[0].data.success, true);
    const failing = ctx({ ...testG, mockFailConnection: true });
    await assertRejects(
      () => testConn.methods.test.execute({ appName: "api" }, failing.context),
      Error,
      "after 2",
    );
    assertEquals(failing.getLogsByLevel("warning").length, 2);
    await rollback.methods.rollback.execute(
      { pendingVersionId: s.versionId, previousVersionId: s.previousVersionId },
      ctx(adminG).context,
    );
    const stages = await mockWorld().store.listStages(base.secretId);
    assert(stages[s.previousVersionId].includes(STAGE.current));
  }),
);

Deno.test(
  "guards: environment mismatch, hash mismatch, wrong role",
  withFreshMockWorld(async () => {
    await assertRejects(
      () =>
        generate.methods.generate.execute({
          length: 32,
          environment: "production",
        }, ctx(base).context),
      Error,
      "mismatch",
    );
    const g = ctx(base);
    await generate.methods.generate.execute({ length: 32 }, g.context);
    const s = g.getWrittenResources()[0].data as Record<string, string>;
    const args = {
      versionId: s.versionId,
      previousVersionId: s.previousVersionId,
      newHash: H,
      oldHash: s.previousHash,
    };
    await assertRejects(
      () => rotateDb.methods.rotate.execute(args, ctx(adminG).context),
      Error,
      "expected hash",
    );
    const okHash = { ...args, newHash: s.hash };
    await assertRejects(
      () =>
        rotateDb.methods.rotate.execute(
          okHash,
          ctx({ ...adminG, dbUser: "other_role" }).context,
        ),
      Error,
      "does not match configured dbUser",
    );
    await updateConfig.methods.promote.execute({
      appName: "api",
      versionId: s.versionId,
    }, ctx(base).context);
    await assertRejects(
      () =>
        updateConfig.methods.promote.execute({
          appName: "api",
          versionId: s.previousVersionId,
        }, ctx(base).context),
      Error,
      "neither AWSPENDING nor AWSCURRENT",
    );
  }),
);

Deno.test("planPromote / planRollback are pure and idempotent", () => {
  const before = { old: [STAGE.current], neu: [STAGE.pending] };
  assertEquals(planPromote(before, "neu"), [
    { stage: STAGE.current, moveTo: "neu", removeFrom: "old" },
    { stage: STAGE.pending, removeFrom: "neu" },
  ]);
  assertEquals(
    planPromote({ old: [STAGE.previous], neu: [STAGE.current] }, "neu"),
    [],
  );
  assertThrows(() => planPromote(before, "missing"));
  const after = { old: [STAGE.previous], neu: [STAGE.current] };
  assertEquals(planRollback(after, "neu", "old"), [{
    stage: STAGE.current,
    moveTo: "old",
    removeFrom: "neu",
  }]);
  assertEquals(planRollback(before, "neu", "old"), [{
    stage: STAGE.pending,
    removeFrom: "neu",
  }]);
  assertEquals(
    planRollback({ old: [STAGE.current], neu: [] }, "neu", "old"),
    [],
  );
  assertThrows(
    () => planRollback(after, "neu", "gone"),
    Error,
    "manual recovery",
  );
});

Deno.test("deriveOutcome decision table", () => {
  assertEquals(deriveOutcome({ costDecision: "block" }).status, "warning");
  assertEquals(deriveOutcome({ rollbackStatus: "failed" }).status, "failure");
  assertEquals(
    deriveOutcome({ rollbackStatus: "succeeded", testStatus: "failed" }).status,
    "failure",
  );
  assertEquals(
    deriveOutcome({ testStatus: "succeeded", rollbackStatus: "skipped" })
      .status,
    "success",
  );
  assertEquals(deriveOutcome({ generateStatus: "skipped" }).status, "warning");
  assertEquals(deriveOutcome({ generateStatus: "not_run" }).status, "warning");
  assertEquals(deriveOutcome({}).status, "info");
  assertEquals(
    deriveOutcome({ generateStatus: "succeeded", testStatus: "skipped" })
      .status,
    "failure",
  );
  assertEquals(
    formatMessage("prod", "api", { status: "success", headline: "ok" }, "x"),
    "[prod] Credential rotation for api: SUCCESS - ok\nx",
  );
});

Deno.test("notify-slack posts for real when not mocked and records Slack errors without throwing", async () => {
  const hook = "https://hooks.slack.com/services/T000/B000/XXXXSECRET";
  const sent: string[] = [];
  const ok = ctx({ ...notifyG, slackWebhookUrl: hook });
  await notify.methods.notify.execute({
    testStatus: "succeeded",
    status: "info",
    _deps: {
      mock: false,
      fetchFn: (_u, init) => {
        sent.push(String(init?.body));
        return Promise.resolve(new Response("ok"));
      },
    },
  }, ok.context);
  const okData = ok.getWrittenResources()[0].data;
  assertEquals([okData.status, okData.sent], ["info", true]);
  assertEquals(
    (okData.usage as { apiCalls: Record<string, number> })
      .apiCalls["slack:PostMessage"],
    1,
  );
  assert(sent[0].includes("INFO"));

  const bad = ctx({ ...notifyG, slackWebhookUrl: hook });
  await notify.methods.notify.execute({
    _deps: {
      mock: false,
      fetchFn: () => Promise.resolve(new Response("no", { status: 500 })),
    },
  }, bad.context);
  assertEquals(bad.getWrittenResources()[0].data.sent, false);
  assertEquals(bad.getLogsByLevel("warning").length, 1);
  assert(!JSON.stringify(bad.getWrittenResources()).includes("XXXXSECRET"));
});
