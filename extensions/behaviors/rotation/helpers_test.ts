import {
  assert,
  assertEquals,
  assertFalse,
  assertMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { backoffDelay, retryWithBackoff } from "./retry.ts";
import {
  buildAlterUserSql,
  generatePassword,
  PASSWORD_ALPHABET,
  quoteIdent,
  quoteLiteral,
  scramSha256Verifier,
} from "./password.ts";
import { appendAudit, auditEntry } from "./audit.ts";
import {
  AdminDbGlobalsSchema,
  assertEnvironment,
  DbGlobalsSchema,
} from "./types.ts";
import { behavior as testConnection } from "./test_connection.ts";
import {
  parseCredentials,
  safeError,
  serializeCredentials,
} from "./secret_store.ts";

Deno.test("backoffDelay doubles from base and caps at max (POC formula)", () => {
  const opts = { baseDelayMs: 5000, maxDelayMs: 15000 };
  assertEquals([1, 2, 3, 4].map((a) => backoffDelay(a, opts)), [
    5000,
    10000,
    15000,
    15000,
  ]);
});

Deno.test("retryWithBackoff sleeps 5s then 10s between 3 failing attempts", async () => {
  const slept: number[] = [];
  let calls = 0;
  const result = await retryWithBackoff(() => {
    calls++;
    return Promise.reject(new Error(`boom ${calls}`));
  }, {
    attempts: 3,
    baseDelayMs: 5000,
    maxDelayMs: 15000,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  assertEquals(calls, 3);
  assertEquals(slept, [5000, 10000]);
  assertFalse(result.ok);
  assertEquals(result.attempts, 3);
  assertEquals(result.delaysMs, [5000, 10000]);
  if (!result.ok) assertEquals(result.error.message, "boom 3");
});

Deno.test("retryWithBackoff stops at first success and reports attempts", async () => {
  const slept: number[] = [];
  let calls = 0;
  const result = await retryWithBackoff(() => {
    calls++;
    return calls < 2 ? Promise.reject("not yet") : Promise.resolve("ok");
  }, {
    attempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 1000,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
  assert(result.ok);
  if (result.ok) assertEquals(result.value, "ok");
  assertEquals(result.attempts, 2);
  assertEquals(slept, [100]);
});

Deno.test("retryWithBackoff rejects invalid attempt counts", async () => {
  await assertRejects(() =>
    retryWithBackoff(() => Promise.resolve(1), {
      attempts: 0,
      baseDelayMs: 1,
      maxDelayMs: 1,
    })
  );
});

Deno.test("generatePassword uses the safe alphabet and requested length", () => {
  const pw = generatePassword(48);
  assertEquals(pw.length, 48);
  assert([...pw].every((c) => PASSWORD_ALPHABET.includes(c)));
  assert(generatePassword(32) !== generatePassword(32));
  assertThrows(() => generatePassword(8));
  assertThrows(() => generatePassword(1000));
});

Deno.test("scramSha256Verifier matches an independent (Python hashlib) vector", async () => {
  const salt = Uint8Array.from({ length: 16 }, (_, i) => i);
  assertEquals(
    await scramSha256Verifier("correct horse battery staple", salt),
    "SCRAM-SHA-256$4096:AAECAwQFBgcICQoLDA0ODw==$ONYbSJBXtKl6bP6PVqw8pm9e7EiacprLnoUQPFS80Hw=:IPOtHuGJ2HifEQg74W2XXqqCrCyQG55GbPRHa6g6n9w=",
  );
});

Deno.test("quoteIdent / quoteLiteral escape safely", () => {
  assertEquals(quoteIdent("app_user"), '"app_user"');
  assertEquals(quoteIdent('we"ird'), '"we""ird"');
  assertEquals(quoteLiteral("it's"), "'it''s'");
  assertThrows(() => quoteIdent(""));
  assertThrows(() => quoteLiteral("a\\b"));
});

Deno.test("buildAlterUserSql never contains the raw password", async () => {
  const sql = await buildAlterUserSql("app_user", "Sup3rSecretValue-xyz");
  assertMatch(
    sql,
    /^ALTER USER "app_user" WITH PASSWORD 'SCRAM-SHA-256\$4096:/,
  );
  assertFalse(sql.includes("Sup3rSecretValue-xyz"));
});

Deno.test("auditEntry redacts details and appendAudit is immutable", () => {
  const e = auditEntry("ROTATE", "completed", {
    password: "pw-123456",
    host: "db",
  }, ["pw-123456"]);
  assertEquals(e.details, { password: "[REDACTED]", host: "db" });
  assert(e.redacted);
  const a: readonly typeof e[] = [];
  const b = appendAudit(a, e);
  assertEquals(a.length, 0);
  assertEquals(b.length, 1);
});

Deno.test("assertEnvironment refuses mismatched environments", () => {
  assertEnvironment(undefined, "staging");
  assertEnvironment("staging", "staging");
  assertThrows(
    () => assertEnvironment("production", "staging"),
    Error,
    "mismatch",
  );
});

Deno.test("credentials round-trip and parse errors never echo the value", () => {
  const s = serializeCredentials({
    username: "app_user",
    password: "pw-value-1234",
  });
  assertEquals(parseCredentials(s), {
    username: "app_user",
    password: "pw-value-1234",
  });
  const err = assertThrows(() =>
    parseCredentials('{"password":"leaky-value-99"}')
  );
  assertFalse((err as Error).message.includes("leaky-value-99"));
  assertThrows(() => parseCredentials("not json leaky-value-99"));
});

Deno.test("safeError scrubs known secrets from any thrown value", () => {
  assertEquals(
    safeError(new Error("bad pw-abcdef"), "ctx", ["pw-abcdef"]).message,
    "ctx: bad [REDACTED]",
  );
  assertEquals(
    safeError("str pw-abcdef", "ctx", ["pw-abcdef"]).message,
    "ctx: str [REDACTED]",
  );
});

const DB_GLOBALS = {
  secretId: "swamp/staging/app-db",
  environment: "staging",
  dbUser: "app_user",
  dbHost: "db.internal",
  dbName: "app",
};

Deno.test("DB globals default to sslMode verify-full", () => {
  const g = DbGlobalsSchema.parse(DB_GLOBALS);
  assertEquals(g.sslMode, "verify-full");
  assertEquals(g.sslRootCertPath, undefined);
  const withCa = DbGlobalsSchema.parse({
    ...DB_GLOBALS,
    sslRootCertPath: "/etc/ssl/rds.pem",
  });
  assertEquals(withCa.sslRootCertPath, "/etc/ssl/rds.pem");
});

Deno.test("unverified sslMode is rejected outside development", () => {
  const admin = { ...DB_GLOBALS, adminUser: "a", adminPassword: "pw" };
  const testG = testConnection.globalArguments;
  for (const sslMode of ["require", "prefer", "disable"]) {
    for (const schema of [DbGlobalsSchema, AdminDbGlobalsSchema, testG]) {
      const staging = schema.safeParse({ ...admin, sslMode });
      assertFalse(staging.success, `${sslMode} accepted in staging`);
      assertMatch(staging.error.message, /verify-full/);
      const prod = schema.safeParse({
        ...admin,
        sslMode,
        environment: "production",
      });
      assertFalse(prod.success);
      assert(
        schema.safeParse({ ...admin, sslMode, environment: "development" })
          .success,
      );
    }
  }
});
