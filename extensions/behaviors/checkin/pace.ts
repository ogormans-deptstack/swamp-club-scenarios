/**
 * Keeps a check out of the way. AWS limits how many calls a second an account
 * can make: 15 to Lambda in one region, 10 to API Gateway. Everything in the
 * account shares that, deployments included, and AWS raises neither.
 * Helper module: no `behavior` export.
 */

/** To one AWS service in one region. */
export const CALLS_PER_SECOND = 5;

export interface Clock {
  now(): number;
  wait(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => performance.now(), // unlike the date, it never jumps back
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Lets the calls to one service through one at a time, evenly spread. */
export function pacer(clock: Clock): (service: string) => Promise<void> {
  const nextTurn = new Map<string, number>();
  return async (service) => {
    const now = clock.now();
    const turn = Math.max(now, nextTurn.get(service) ?? now);
    nextTurn.set(service, turn + 1000 / CALLS_PER_SECOND);
    if (turn > now) await clock.wait(turn - now);
  };
}
