// deno-lint-ignore-file no-import-prefix -- swamp bundles pinned inline npm: specifiers (repo rule 7)
/**
 * Narrow port over RDS PostgreSQL plus the real adapter on a pinned
 * `postgres` driver (only connected in real mode). Errors are always re-thrown with every
 * password involved scrubbed from the message.
 */
import postgres from "npm:postgres@3.4.10";
import { buildAlterUserSql } from "./password.ts";
import { safeError } from "./secret_store.ts";
import type { SslMode } from "./types.ts";

export interface DbTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly sslMode: SslMode;
  /** PEM CA bundle used with verify-full (e.g. the RDS global bundle). */
  readonly sslRootCertPath?: string;
}

export interface DbLogin {
  readonly username: string;
  readonly password: string;
}

export interface DbGateway {
  /** Sets `username`'s password, connecting as `admin`. */
  setPassword(
    target: DbTarget,
    admin: DbLogin,
    username: string,
    newPassword: string,
  ): Promise<void>;
  /** Opens a connection as `login` and runs a trivial query; throws on failure. */
  probe(target: DbTarget, login: DbLogin): Promise<void>;
}

/** Minimal surface of a postgres.js `sql` instance. */
export interface SqlClient {
  unsafe(query: string): Promise<unknown>;
  end(opts?: { timeout?: number }): Promise<void>;
}
export type SqlFactory = (options: Record<string, unknown>) => SqlClient;
export type ReadText = (path: string) => Promise<string>;

/** postgres.js `ssl`: verify-full -> tls options that verify chain + hostname. */
async function sslOption(target: DbTarget, readText: ReadText) {
  if (target.sslMode === "disable") return false;
  if (target.sslMode !== "verify-full") return target.sslMode;
  if (!target.sslRootCertPath) return { rejectUnauthorized: true };
  const ca = await readText(target.sslRootCertPath).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `cannot read sslRootCertPath ${target.sslRootCertPath}: ${msg}`,
    );
  });
  return { rejectUnauthorized: true, ca };
}

const CONNECT_TIMEOUT_S = 10;

function connectOptions(
  target: DbTarget,
  login: DbLogin,
  ssl: unknown,
): Record<string, unknown> {
  return {
    host: target.host,
    port: target.port,
    database: target.database,
    username: login.username,
    password: login.password,
    ssl,
    max: 1,
    prepare: false,
    connect_timeout: CONNECT_TIMEOUT_S,
    onnotice: () => {},
  };
}

async function withConnection(
  factory: SqlFactory,
  readText: ReadText,
  target: DbTarget,
  login: DbLogin,
  run: (sql: SqlClient) => Promise<unknown>,
  secrets: readonly string[],
): Promise<void> {
  try {
    const ssl = await sslOption(target, readText);
    const sql = factory(connectOptions(target, login, ssl));
    try {
      await run(sql);
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
  } catch (err) {
    throw safeError(err, "postgres", secrets);
  }
}

export function postgresGateway(
  factory: SqlFactory,
  readText: ReadText = (path) => Deno.readTextFile(path),
): DbGateway {
  return {
    async setPassword(target, admin, username, newPassword) {
      const statement = await buildAlterUserSql(username, newPassword);
      await withConnection(
        factory,
        readText,
        target,
        admin,
        (sql) => sql.unsafe(statement),
        [
          admin.password,
          newPassword,
        ],
      );
    },
    async probe(target, login) {
      await withConnection(
        factory,
        readText,
        target,
        login,
        (sql) => sql.unsafe("select 1"),
        [login.password],
      );
    },
  };
}

export function loadPostgresGateway(): DbGateway {
  return postgresGateway(postgres as unknown as SqlFactory);
}
