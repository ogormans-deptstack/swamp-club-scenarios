import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { awsSecretStore, type SdkCommands } from "./secret_store.ts";
import { postgresGateway, type SqlClient } from "./db_gateway.ts";
import {
  createFakeDb,
  createFakeSecretStore,
  mockWorld,
  resetMockWorld,
} from "./fakes.ts";
import { STAGE } from "./types.ts";

class FakeCommand {
  constructor(readonly input: Record<string, unknown>) {}
}
const named = (name: string) =>
  ({ [name]: class extends FakeCommand {} })[name];
const commands: SdkCommands = {
  GetSecretValueCommand: named("GetSecretValueCommand"),
  PutSecretValueCommand: named("PutSecretValueCommand"),
  DescribeSecretCommand: named("DescribeSecretCommand"),
  UpdateSecretVersionStageCommand: named("UpdateSecretVersionStageCommand"),
};

function recordingClient(replies: Record<string, Record<string, unknown>>) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  return {
    sent,
    send(cmd: unknown) {
      const c = cmd as FakeCommand;
      sent.push({ name: c.constructor.name, input: c.input });
      return Promise.resolve(replies[c.constructor.name] ?? {});
    },
  };
}

Deno.test("awsSecretStore maps each port call to the right SDK command", async () => {
  const client = recordingClient({
    GetSecretValueCommand: { VersionId: "v1", SecretString: "{}" },
    PutSecretValueCommand: { VersionId: "v2" },
    DescribeSecretCommand: { VersionIdsToStages: { v1: ["AWSCURRENT"] } },
  });
  const store = awsSecretStore(client, commands);
  assertEquals(await store.getValue("swamp/x", { stage: STAGE.current }), {
    versionId: "v1",
    secretString: "{}",
  });
  assertEquals(await store.putPending("swamp/x", "{}", "tok"), {
    versionId: "v2",
  });
  assertEquals(await store.listStages("swamp/x"), { v1: ["AWSCURRENT"] });
  await store.moveStage("swamp/x", STAGE.current, {
    moveTo: "v2",
    removeFrom: "v1",
  });
  assertEquals(client.sent.map((s) => s.name), [
    "GetSecretValueCommand",
    "PutSecretValueCommand",
    "DescribeSecretCommand",
    "UpdateSecretVersionStageCommand",
  ]);
  assertEquals(client.sent[1].input.VersionStages, ["AWSPENDING"]);
  assertEquals(client.sent[1].input.ClientRequestToken, "tok");
  assertEquals(client.sent[3].input, {
    SecretId: "swamp/x",
    VersionStage: "AWSCURRENT",
    MoveToVersionId: "v2",
    RemoveFromVersionId: "v1",
  });
});

Deno.test("awsSecretStore rejects a version without SecretString", async () => {
  const store = awsSecretStore(
    recordingClient({ GetSecretValueCommand: {} }),
    commands,
  );
  await assertRejects(
    () => store.getValue("swamp/x", {}),
    Error,
    "no SecretString",
  );
  const empty = awsSecretStore(recordingClient({}), commands);
  assertEquals(await empty.listStages("swamp/x"), {});
  assertEquals(await empty.putPending("swamp/x", "{}", "tok"), {
    versionId: "tok",
  });
});

function fakeSqlFactory(fail?: string) {
  const seen: {
    options: Record<string, unknown>;
    queries: string[];
    ended: boolean;
  }[] = [];
  const factory = (options: Record<string, unknown>): SqlClient => {
    const entry = { options, queries: [] as string[], ended: false };
    seen.push(entry);
    return {
      unsafe(q: string) {
        entry.queries.push(q);
        return fail ? Promise.reject(new Error(fail)) : Promise.resolve([]);
      },
      end() {
        entry.ended = true;
        return Promise.resolve();
      },
    };
  };
  return { factory, seen };
}

const target = {
  host: "db.local",
  port: 5432,
  database: "app",
  sslMode: "require" as const,
};

Deno.test("postgresGateway.setPassword sends a SCRAM verifier, never the password", async () => {
  const { factory, seen } = fakeSqlFactory();
  const gw = postgresGateway(factory);
  await gw.setPassword(
    target,
    { username: "admin", password: "admin-pw-123" },
    "app_user",
    "NewPassw0rd-abc",
  );
  assertEquals(seen.length, 1);
  assertEquals(seen[0].options.username, "admin");
  assertEquals(seen[0].options.ssl, "require");
  assert(seen[0].ended);
  assertStringIncludes(
    seen[0].queries[0],
    'ALTER USER "app_user" WITH PASSWORD \'SCRAM-SHA-256$4096:',
  );
  assertFalse(seen[0].queries[0].includes("NewPassw0rd-abc"));
});

Deno.test("postgresGateway redacts passwords from driver errors and closes", async () => {
  const { factory, seen } = fakeSqlFactory(
    "auth failed for NewPassw0rd-abc / admin-pw-123",
  );
  const gw = postgresGateway(factory);
  const err = await assertRejects(() =>
    gw.setPassword(
      target,
      { username: "admin", password: "admin-pw-123" },
      "app_user",
      "NewPassw0rd-abc",
    )
  );
  assertFalse((err as Error).message.includes("NewPassw0rd-abc"));
  assertFalse((err as Error).message.includes("admin-pw-123"));
  assert(seen[0].ended);
  const probeErr = await assertRejects(() =>
    postgresGateway(factory).probe({ ...target, sslMode: "disable" }, {
      username: "u",
      password: "NewPassw0rd-abc",
    })
  );
  assertFalse((probeErr as Error).message.includes("NewPassw0rd-abc"));
  assertEquals(seen[1].options.ssl, false);
});

Deno.test("postgresGateway.probe runs select 1", async () => {
  const { factory, seen } = fakeSqlFactory();
  await postgresGateway(factory).probe(target, {
    username: "u",
    password: "p-0123456789",
  });
  assertEquals(seen[0].queries, ["select 1"]);
});

Deno.test("postgresGateway verify-full verifies the cert and loads the CA bundle", async () => {
  const { factory, seen } = fakeSqlFactory();
  const reads: string[] = [];
  const readText = (path: string) => {
    reads.push(path);
    return Promise.resolve("-----BEGIN CERTIFICATE-----\nRDS\n");
  };
  const gw = postgresGateway(factory, readText);
  const login = { username: "u", password: "p-0123456789" };
  await gw.probe({ ...target, sslMode: "verify-full" }, login);
  assertEquals(seen[0].options.ssl, { rejectUnauthorized: true });
  assertEquals(reads, []);
  await gw.probe({
    ...target,
    sslMode: "verify-full",
    sslRootCertPath: "/etc/ssl/rds-global-bundle.pem",
  }, login);
  assertEquals(seen[1].options.ssl, {
    rejectUnauthorized: true,
    ca: "-----BEGIN CERTIFICATE-----\nRDS\n",
  });
  assertEquals(reads, ["/etc/ssl/rds-global-bundle.pem"]);
});

Deno.test("postgresGateway fails clearly when the CA bundle cannot be read", async () => {
  const { factory, seen } = fakeSqlFactory();
  const gw = postgresGateway(
    factory,
    () => Promise.reject(new Error("No such file")),
  );
  await assertRejects(
    () =>
      gw.probe({
        ...target,
        sslMode: "verify-full",
        sslRootCertPath: "/missing.pem",
      }, { username: "u", password: "p-0123456789" }),
    Error,
    "sslRootCertPath",
  );
  assertEquals(seen.length, 0);
});

Deno.test("fake secret store follows AWS staging-label semantics", async () => {
  const store = createFakeSecretStore();
  const v1 = store.seed("swamp/s", "one");
  const { versionId: v2 } = await store.putPending(
    "swamp/s",
    "two",
    "v2-token-0001",
  );
  assertEquals(
    (await store.getValue("swamp/s", { stage: STAGE.pending })).secretString,
    "two",
  );
  await assertRejects(() =>
    store.moveStage("swamp/s", STAGE.current, { moveTo: v2, removeFrom: v2 })
  );
  await store.moveStage("swamp/s", STAGE.current, {
    moveTo: v2,
    removeFrom: v1,
  });
  const stages = await store.listStages("swamp/s");
  assertEquals([...stages[v1]], [STAGE.previous]);
  assertEquals([...stages[v2]].sort(), [STAGE.current, STAGE.pending].sort());
  await assertRejects(() => store.getValue("swamp/s", { versionId: "nope" }));
  await assertRejects(() => store.getValue("swamp/missing", {}));
  await assertRejects(() =>
    store.moveStage("swamp/s", STAGE.current, { moveTo: "nope" })
  );
});

Deno.test("fake db authenticates admin and probes", async () => {
  const db = createFakeDb();
  db.seedUser("admin", "a-pw-0001");
  db.seedUser("app", "old-0001");
  await assertRejects(() =>
    db.setPassword(target, { username: "admin", password: "bad" }, "app", "x")
  );
  await assertRejects(() =>
    db.setPassword(
      target,
      { username: "admin", password: "a-pw-0001" },
      "ghost",
      "x",
    )
  );
  await db.setPassword(
    target,
    { username: "admin", password: "a-pw-0001" },
    "app",
    "new-0001",
  );
  await db.probe(target, { username: "app", password: "new-0001" });
  await assertRejects(() =>
    db.probe(target, { username: "app", password: "old-0001" })
  );
  await assertRejects(() =>
    createFakeDb({ failProbe: true }).probe(target, {
      username: "app",
      password: "x",
    })
  );
});

Deno.test("mockWorld is a process-wide singleton and seeding is idempotent", () => {
  resetMockWorld();
  try {
    const w = mockWorld();
    w.seed("swamp/a", "app", { username: "admin", password: "admin-0001" });
    const before = w.db.passwordOf("app");
    w.seed("swamp/a", "app");
    assertEquals(w.db.passwordOf("app"), before);
    assert(mockWorld() === w);
    resetMockWorld();
    assert(mockWorld() !== w);
  } finally {
    resetMockWorld();
  }
});

Deno.test("mockWorld: environments with their own admin passwords share one process", async () => {
  resetMockWorld();
  try {
    const w = mockWorld();
    for (const env of ["staging", "production"]) {
      const admin = { username: "admin", password: `admin-${env}` };
      w.seed(`swamp/${env}`, "app", admin);
      await w.db.setPassword(target, admin, "app", `new-${env}`);
    }
    assertEquals(w.db.passwordOf("app"), "new-production");
  } finally {
    resetMockWorld();
  }
});

Deno.test("real-mode resolution builds SDK/driver adapters without any network I/O", async () => {
  const { resolveDb, resolveStore } = await import("./deps.ts");
  const g = {
    region: "us-east-1",
    secretId: "swamp/x",
    environment: "staging" as const,
    dbUser: "app",
  };
  const store = resolveStore(g, { mock: false });
  const db = resolveDb({ mock: false });
  assertEquals(typeof store.getValue, "function");
  assertEquals(typeof db.probe, "function");
});
