/**
 * Exponential-backoff retry, ported from the POC's testConnection loop
 * (specs/rotation/rotation-poc.ts): delay = min(base * 2^(attempt-1), max),
 * sleeping only between attempts, never after the last one.
 */

export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface BackoffOptions {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface RetryOptions extends BackoffOptions {
  readonly attempts: number;
  readonly sleep?: Sleep;
  readonly onAttemptFailed?: (
    attempt: number,
    error: Error,
    nextDelayMs: number | null,
  ) => void;
}

export type RetryResult<T> =
  | {
    readonly ok: true;
    readonly value: T;
    readonly attempts: number;
    readonly delaysMs: readonly number[];
  }
  | {
    readonly ok: false;
    readonly error: Error;
    readonly attempts: number;
    readonly delaysMs: readonly number[];
  };

export function backoffDelay(attempt: number, opts: BackoffOptions): number {
  return Math.min(opts.baseDelayMs * Math.pow(2, attempt - 1), opts.maxDelayMs);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export async function retryWithBackoff<T>(
  op: (attempt: number) => Promise<T>,
  opts: RetryOptions,
): Promise<RetryResult<T>> {
  if (!Number.isInteger(opts.attempts) || opts.attempts < 1) {
    throw new Error("attempts must be a positive integer");
  }
  const sleep = opts.sleep ?? realSleep;
  const attemptFrom = async (
    attempt: number,
    delays: readonly number[],
  ): Promise<RetryResult<T>> => {
    try {
      return {
        ok: true,
        value: await op(attempt),
        attempts: attempt,
        delaysMs: delays,
      };
    } catch (err) {
      const error = toError(err);
      const isLast = attempt >= opts.attempts;
      const delay = isLast ? null : backoffDelay(attempt, opts);
      opts.onAttemptFailed?.(attempt, error, delay);
      if (delay === null) {
        return { ok: false, error, attempts: attempt, delaysMs: delays };
      }
      await sleep(delay);
      return attemptFrom(attempt + 1, [...delays, delay]);
    }
  };
  return await attemptFrom(1, []);
}
