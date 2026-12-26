// The idle relock (spec/web-pair.md part 3, "Locking"): after 15 minutes without pointer, keyboard,
// wheel or touch input the page locks. A hidden tab gets no input, so its time counts as idle, and
// because browsers throttle timers in hidden tabs, the controller checks again as soon as the tab
// becomes visible. The timeout is a constant, not a setting.

/** 15 minutes. */
export const idleTimeoutMs = 15 * 60 * 1000;

/** The clock the controller runs on. Tests pass a fake one. */
export interface IdleClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: IdleClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

/**
 * Calls onIdle once, after timeoutMs without input. input() is cheap enough to call on every
 * pointermove: it only records the time, and the single timer reschedules itself when it fires early.
 */
export class IdleController {
  readonly #onIdle: () => void;
  readonly #clock: IdleClock;
  readonly #timeoutMs: number;
  #lastInput = 0;
  #timer: unknown;
  #running = false;

  constructor(onIdle: () => void, clock: IdleClock = realClock, timeoutMs = idleTimeoutMs) {
    this.#onIdle = onIdle;
    this.#clock = clock;
    this.#timeoutMs = timeoutMs;
  }

  start(): void {
    this.#running = true;
    this.#lastInput = this.#clock.now();
    this.#schedule(this.#timeoutMs);
  }

  stop(): void {
    this.#running = false;
    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  /** Records user input, locking immediately if the idle window already elapsed (e.g. after sleep). */
  input(): void {
    if (!this.#running) {
      return;
    }
    const now = this.#clock.now();
    if (now - this.#lastInput >= this.#timeoutMs) {
      this.stop();
      this.#onIdle();

      return;
    }
    this.#lastInput = now;
  }

  /** Locks now if the idle time is up; otherwise waits for the rest of it. */
  check(): void {
    if (!this.#running) {
      return;
    }
    const remaining = this.#lastInput + this.#timeoutMs - this.#clock.now();
    if (remaining <= 0) {
      this.stop();
      this.#onIdle();

      return;
    }
    this.#schedule(remaining);
  }

  #schedule(ms: number): void {
    if (this.#timer !== undefined) {
      this.#clock.clearTimeout(this.#timer);
    }
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined;
      this.check();
    }, ms);
  }
}

const inputEvents = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/**
 * Feeds a document's input, visibility, focus and pageshow events to the controller. Returns a
 * function that removes the listeners.
 */
export function watchInput(controller: IdleController, target: Document): () => void {
  const onInput = () => {
    controller.input();
  };
  const onVisibility = () => {
    if (target.visibilityState === "visible") {
      controller.check();
    }
  };
  const onWake = () => {
    controller.check();
  };
  for (const name of inputEvents) {
    target.addEventListener(name, onInput, { passive: true, capture: true });
  }
  target.addEventListener("visibilitychange", onVisibility);
  const win = target.defaultView;
  win?.addEventListener("focus", onWake);
  win?.addEventListener("pageshow", onWake);

  return () => {
    for (const name of inputEvents) {
      target.removeEventListener(name, onInput, { capture: true });
    }
    target.removeEventListener("visibilitychange", onVisibility);
    win?.removeEventListener("focus", onWake);
    win?.removeEventListener("pageshow", onWake);
  };
}
