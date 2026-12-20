/**
 * @swamp-club-scenarios/health/check-database
 * Fan-out PostgreSQL check: connectivity (UP/DOWN) and replication lag for
 * every database in globalArguments.databases. Connection strings come from a
 * vault via CEL and are marked sensitive; they are never written or logged.
 */
import { z } from "zod";
import { isMockMode } from "../_shared/mock.ts";
import { redactText } from "../_shared/redact.ts";
import { emptyUsage, recordCall } from "../_shared/usage.ts";
import { mockDbChecks } from "./fixtures.ts";
import { type LagReading, probePostgres } from "./pg_probe.ts";
import {
  BEHAVIOR_VERSION,
  type DbCheck,
  type DbResult,
  DbResultSchema,
  errorMessage,
  type HealthLogger,
  INSTANCE,
  mapLimit,
  MockScenarioSchema,
  TYPE_PREFIX,
  type WriteResourceFn,
} from "./types.ts";

const CONCURRENCY = 5;

const DatabaseSchema = z.object({
  db_name: z.string().min(1),
  connectionString: z.string().min(1).meta({ sensitive: true })
    .describe("postgres:// URL, supply via ${{ vault.get(<vault>, <key>) }}"),
  role: z.enum(["primary", "replica"]).default("replica"),
});
type Database = z.infer<typeof DatabaseSchema>;

export const CheckDatabaseGlobalArgsSchema = z.object({
  databases: z.array(DatabaseSchema).min(1).max(20),
  timeoutMs: z.number().int().min(500).max(10_000).default(5_000),
  mockScenario: MockScenarioSchema,
});
type GlobalArgs = z.infer<typeof CheckDatabaseGlobalArgsSchema>;

export type DbProbe = (
  connectionString: string,
  timeoutMs: number,
) => Promise<LagReading>;

export interface DbDeps {
  readonly probe: DbProbe;
  readonly now: () => Date;
  readonly mock: () => boolean;
}

const DEFAULT_DEPS: DbDeps = {
  probe: probePostgres,
  now: () => new Date(),
  mock: () => isMockMode(),
};

async function checkOne(
  db: Database,
  timeoutMs: number,
  timestamp: string,
  probe: DbProbe,
): Promise<DbCheck> {
  const down = (error: string): DbCheck => ({
    db_name: db.db_name,
    status: "DOWN",
    replicationLag_ms: 0,
    role: db.role,
    error: redactText(error, [db.connectionString]),
    timestamp,
  });
  if (!/^postgres(ql)?:\/\//.test(db.connectionString)) {
    return down(
      "Unsupported connection scheme: only postgres:// or postgresql:// is checked",
    );
  }
  try {
    const r = await probe(db.connectionString, timeoutMs);
    return {
      db_name: db.db_name,
      status: "UP",
      replicationLag_ms: Math.round(r.lagMs),
      role: r.inRecovery ? "replica" : "primary",
      error: null,
      timestamp,
    };
  } catch (err) {
    return down(errorMessage(err));
  }
}

async function runChecks(g: GlobalArgs, deps: DbDeps): Promise<DbResult> {
  const mocked = deps.mock();
  const checkedAt = deps.now().toISOString();
  const databases = mocked
    ? mockDbChecks(g.databases, g.mockScenario, checkedAt)
    : await mapLimit(
      g.databases,
      CONCURRENCY,
      (d) => checkOne(d, g.timeoutMs, checkedAt, deps.probe),
    );
  return {
    checkedAt,
    mocked,
    databases,
    downCount: databases.filter((d) => d.status === "DOWN").length,
    maxReplicationLag_ms: Math.max(
      0,
      ...databases.map((d) => d.replicationLag_ms),
    ),
    usage: recordCall(emptyUsage(mocked), "postgres:Query", databases.length),
  };
}

export function createCheckDatabaseBehavior(overrides: Partial<DbDeps> = {}) {
  const deps: DbDeps = { ...DEFAULT_DEPS, ...overrides };
  return {
    type: `${TYPE_PREFIX}/check-database`,
    version: BEHAVIOR_VERSION,
    globalArguments: CheckDatabaseGlobalArgsSchema,
    resources: {
      result: {
        description:
          "UP/DOWN and replicationLag_ms for every configured database",
        schema: DbResultSchema,
        lifetime: "7d",
        garbageCollection: 50,
      },
    },
    methods: {
      check: {
        description:
          "Connect to each PostgreSQL database and measure replication lag",
        arguments: z.object({}),
        execute: async (
          _args: Record<string, never>,
          context: {
            globalArgs: GlobalArgs;
            logger: HealthLogger;
            writeResource: WriteResourceFn;
          },
        ) => {
          const result = await runChecks(context.globalArgs, deps);
          context.logger.info(
            "DB checks: {down} down, max lag {lag}ms (mocked={mocked})",
            {
              down: result.downCount,
              lag: result.maxReplicationLag_ms,
              mocked: result.mocked,
            },
          );
          const handle = await context.writeResource(
            "result",
            INSTANCE.database,
            result,
          );
          return { dataHandles: [handle] };
        },
      },
    },
  };
}

export const behavior = createCheckDatabaseBehavior();
