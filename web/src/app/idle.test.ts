import { describe, expect, it } from "../test/runner";
import { type IdleClock, IdleController, idleTimeoutMs } from "./idle";

/** A clock whose time moves only when the test says so; timers fire as it passes them. */
function fakeClock(): IdleClock & { advance(ms: number): void; pending(): number } {
  let now = 1_000_000;
  let nextHandle = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();

  return {
    now: () => now,
    setTimeout(callback, ms) {
      const handle = nextHandle++;
      timers.set(handle, { at: now + ms, callback });

      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; callback: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= end && (due === undefined || entry[1].at < due[1].at)) {
            due = entry;
          }
        }
        if (due === undefined) {
          break;
        }
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const minute = 60 * 1000;

describe("idle controller", () => {
  it("locks after exactly 15 minutes without input", () => {
    const clock = fakeClock();
    let locked = 0;
    const idle = new IdleController(() => locked++, clock);
    idle.start();
    clock.advance(idleTimeoutMs - 1);
    expect(locked).toBe(0);
    clock.advance(1);
    expect(locked).toBe(1);
    clock.advance(60 * minute);
    expect(locked).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it("restarts the 15 minutes at every input", () => {
    const clock = fakeClock();
    let locked = 0;
    const idle = new IdleController(() => locked++, clock);
    idle.start();
    for (let i = 0; i < 10; i++) {
      clock.advance(14 * minute);
      idle.input();
    }
    expect(locked).toBe(0);
    clock.advance(15 * minute - 1);
    expect(locked).toBe(0);
    clock.advance(1);
    expect(locked).toBe(1);
  });

  it("counts a hidden tab as idle and locks on return when the time is up", () => {
    const clock = fakeClock();
    let locked = 0;
    // A hidden tab's timers can be throttled; simulate one that never fires while hidden.
    const throttled: IdleClock = { now: clock.now, setTimeout: () => 0, clearTimeout: () => undefined };
    const idle = new IdleController(() => locked++, throttled);
    idle.start();
    clock.advance(20 * minute);
    expect(locked).toBe(0);
    idle.check(); // the tab becomes visible
    expect(locked).toBe(1);
  });

  it("does not lock on return before the time is up", () => {
    const clock = fakeClock();
    let locked = 0;
    const idle = new IdleController(() => locked++, clock);
    idle.start();
    clock.advance(10 * minute);
    idle.check();
    expect(locked).toBe(0);
    clock.advance(5 * minute);
    expect(locked).toBe(1);
  });

  it("does nothing after stop", () => {
    const clock = fakeClock();
    let locked = 0;
    const idle = new IdleController(() => locked++, clock);
    idle.start();
    idle.stop();
    clock.advance(30 * minute);
    idle.check();
    expect(locked).toBe(0);
  });

  it("locks on the first input after sleep/wake if the idle window already elapsed", () => {
    const clock = fakeClock();
    let locked = 0;
    // Simulate OS sleep where timers do not fire before the first pointermove on wake.
    const throttled: IdleClock = { now: clock.now, setTimeout: () => 0, clearTimeout: () => undefined };
    const idle = new IdleController(() => locked++, throttled);
    idle.start();
    clock.advance(20 * minute);
    expect(locked).toBe(0);
    idle.input();
    expect(locked).toBe(1);
    // Subsequent inputs do not fire onIdle again.
    idle.input();
    expect(locked).toBe(1);
  });
});
