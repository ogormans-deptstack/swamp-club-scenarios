// deno-lint-ignore-file no-import-prefix
/**
 * Real PostgreSQL replication-lag probe (RDS). Used only when SWAMP_MOCK=false.
 *
 * On a replica: now() - pg_last_xact_replay_timestamp().
 * On a primary: max(replay_lag) across pg_stat_replication (0 with no replicas).
 * Caveat: on an idle primary the replica's replay timestamp stops advancing,
 * so replica lag reads high during write-quiet periods.
 */
// Pinned inline (deno.json is shared/owned elsewhere); swamp bundles npm deps.
import postgres from "npm:postgres@3.4.10";

export interface LagReading {
  readonly lagMs: number;
  readonly inRecovery: boolean;
}

export const LAG_SQL = `
SELECT pg_is_in_recovery() AS in_recovery,
  CASE WHEN pg_is_in_recovery()
    THEN COALESCE(EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) * 1000, 0)
    ELSE COALESCE((SELECT MAX(EXTRACT(EPOCH FROM replay_lag)) * 1000 FROM pg_stat_replication), 0)
  END AS lag_ms`;

export function lagFromRow(
  row: Record<string, unknown> | undefined,
): LagReading {
  const lag = Number(row?.lag_ms ?? 0);
  return {
    lagMs: Number.isFinite(lag) && lag > 0 ? lag : 0,
    inRecovery: row?.in_recovery === true,
  };
}

export async function probePostgres(
  connectionString: string,
  timeoutMs: number,
): Promise<LagReading> {
  const sql = postgres(connectionString, {
    max: 1,
    connect_timeout: Math.max(1, Math.ceil(timeoutMs / 1000)),
    idle_timeout: 1,
    prepare: false,
    onnotice: () => {},
    connection: {
      application_name: "swamp-health-check",
      statement_timeout: timeoutMs,
    },
  });
  try {
    const rows = await sql.unsafe(LAG_SQL);
    return lagFromRow(rows[0] as Record<string, unknown> | undefined);
  } finally {
    await sql.end({ timeout: 1 });
  }
}
