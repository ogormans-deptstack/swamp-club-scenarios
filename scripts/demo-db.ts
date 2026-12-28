// deno-lint-ignore-file no-import-prefix -- same inline pin as the behaviors
/**
 * Creates the two database roles that real runs log in with, then checks that
 * both can log in. scripts/aws-demo.sh runs it as part of `up`.
 *
 *   app_user        credential-rotation changes its password
 *   health_monitor  read-only statistics, for health-check-and-alert
 *
 * Safe to run again: existing roles only get their password set. Input is JSON
 * on stdin, so no password shows up in the process list. PostgreSQL only
 * receives SCRAM verifiers, so none shows up in its log either.
 */
import postgres from "npm:postgres@3.4.10";
import {
  buildAlterUserSql,
  quoteIdent,
} from "../extensions/behaviors/rotation/password.ts";
import type { Credentials } from "../extensions/behaviors/rotation/secret_store.ts";

interface Input {
  readonly host: string;
  /** PEM file with the RDS certificate authorities. */
  readonly caPath: string;
  readonly admin: Credentials;
  readonly app: Credentials;
  readonly monitor: Credentials;
}

async function roleSql(role: Credentials): Promise<string[]> {
  const name = quoteIdent(role.username);
  return [
    `DO $$ BEGIN CREATE ROLE ${name} LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    await buildAlterUserSql(role.username, role.password),
  ];
}

/** The statements to run as the admin. None contains a plaintext password. */
export async function setupSql(
  app: Credentials,
  monitor: Credentials,
): Promise<string[]> {
  return [
    ...await roleSql(app),
    ...await roleSql(monitor),
    `GRANT pg_monitor TO ${quoteIdent(monitor.username)}`,
  ];
}

/** Same TLS settings as the rotation behaviors: verify-full with the RDS CAs. */
async function runAs(
  login: Credentials,
  host: string,
  ca: string,
  statements: readonly string[],
): Promise<void> {
  const sql = postgres({
    host,
    port: 5432,
    database: "app",
    username: login.username,
    password: login.password,
    ssl: { rejectUnauthorized: true, ca },
    max: 1,
    prepare: false,
    connect_timeout: 15,
    onnotice: () => {},
  });
  try {
    for (const statement of statements) await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function main(): Promise<void> {
  const input: Input = JSON.parse(
    await new Response(Deno.stdin.readable).text(),
  );
  const ca = await Deno.readTextFile(input.caPath);
  const statements = await setupSql(input.app, input.monitor);
  await runAs(input.admin, input.host, ca, statements);
  for (const login of [input.app, input.monitor]) {
    await runAs(login, input.host, ca, ["select 1"]);
    console.error(`    ${login.username} can log in`);
  }
}

if (import.meta.main) {
  await main().catch((err) => {
    console.error(`error: database setup failed: ${err.message}`);
    if (/CONNECT_TIMEOUT|ECONNREFUSED|ETIMEDOUT/.test(String(err))) {
      console.error(
        "Port 5432 did not answer. Some office networks block it. If your IP address has changed, run up again.",
      );
    }
    Deno.exit(1);
  });
}
