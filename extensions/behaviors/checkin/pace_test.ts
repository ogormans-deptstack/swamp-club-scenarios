import { assertEquals } from "@std/assert";
import { pacer } from "./pace.ts";

/** A clock that only moves when the test moves it. It notes every wait. */
function stoppedClock() {
  const waits: number[] = [];
  const clock = {
    time: 0,
    now: () => clock.time,
    wait: (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
  return { clock, waits };
}

Deno.test("calls to one service take turns, and another service doesn't wait for them", async () => {
  const { clock, waits } = stoppedClock();
  const turn = pacer(clock);
  for (let i = 0; i < 4; i++) await turn("lambda");
  await turn("appsync");
  assertEquals(waits, [200, 400, 600]);
});

Deno.test("a quiet minute doesn't save up turns for a burst", async () => {
  const { clock, waits } = stoppedClock();
  const turn = pacer(clock);
  await turn("lambda");
  clock.time = 60_000;
  for (let i = 0; i < 3; i++) await turn("lambda");
  assertEquals(waits, [200, 400]);
});
