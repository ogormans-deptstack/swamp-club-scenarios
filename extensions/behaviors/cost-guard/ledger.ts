/** Run ledger: ISO timestamps of preflight-admitted runs for one workflow. */

const isIso = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(Date.parse(v));

/** Stored data is untrusted: drop anything that is not an ISO timestamp. */
export function parseLedger(raw: unknown): string[] {
  const runs = (raw as { runs?: unknown } | null)?.runs;
  return Array.isArray(runs) ? runs.filter(isIso) : [];
}

/** Runs within [now - windowMs, now]. */
export function countSince(
  runs: readonly string[],
  now: Date,
  windowMs: number,
): number {
  const from = now.getTime() - windowMs;
  return runs.filter((r) => {
    const t = Date.parse(r);
    return t >= from && t <= now.getTime();
  }).length;
}

/** Runs on the same UTC day as `now`. */
export function countToday(runs: readonly string[], now: Date): number {
  const day = now.toISOString().slice(0, 10);
  return runs.filter((r) => new Date(r).toISOString().startsWith(day)).length;
}

/** New ledger with `now` appended and entries older than keepMs dropped. */
export function appendLedger(
  runs: readonly string[],
  now: Date,
  keepMs: number,
): string[] {
  const from = now.getTime() - keepMs;
  return [...runs.filter((r) => Date.parse(r) >= from), now.toISOString()];
}
