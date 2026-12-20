// A small test runner with no dependencies. It must not touch `document` or `window`, so it can
// be used from the main-thread program and the worker program alike; page.ts renders the results.

export type TestFn = () => void | Promise<void>;

export interface Failure {
  name: string;
  message: string;
}

/** The object published as globalThis.__lnwebTestResults when every test has finished. */
export interface TestResults {
  done: true;
  total: number;
  passed: number;
  failed: Failure[];
  /** How long each test took, in test order. */
  durations: Duration[];
}

export interface Duration {
  name: string;
  ms: number;
}

export interface Outcome {
  name: string;
  ok: boolean;
  message: string;
  ms: number;
}

export interface Report {
  results: TestResults;
  outcomes: Outcome[];
}

export interface RunOptions {
  /** Default per-test timeout in milliseconds. Defaults to 10 000. */
  timeoutMs?: number;
  /**
   * Runs after every test, whether it passed, failed or timed out. It cleans up whatever the test
   * left behind and returns a description of the leak, or undefined when there was none. A leak
   * fails the test that left it (when it had not already failed), so it is not blamed on a later
   * test. The runner itself never touches the document; the page supplies this.
   */
  afterEach?: () => string | undefined | Promise<string | undefined>;
}

export interface TestOptions {
  /**
   * Overrides the timeout for this test only. Use it for exhaustive fixture sweeps that are slow by
   * design, never to hide a slow loader: the browser suite logs the slowest tests on every run.
   */
  timeoutMs?: number;
}

export const defaultTimeoutMs = 10_000;

interface TestCase {
  name: string;
  fn: TestFn;
  timeoutMs?: number | undefined;
}

export interface Runner {
  /**
   * Registers a function that runs when the current test ends, whether it passed, failed or timed
   * out, last registered first. Register right after mounting, so a failed assertion cannot skip
   * the unmount.
   */
  cleanup(fn: () => void): void;
  describe(name: string, body: () => void): void;
  it(name: string, fn: TestFn, options?: TestOptions): void;
  runAll(options?: RunOptions): Promise<Report>;
}

/** Creates an independent runner. The exported describe, it and runAll use one shared instance. */
export function createRunner(): Runner {
  const stack: string[] = [];
  const tests: TestCase[] = [];
  let cleanups: (() => void)[] = [];

  return {
    cleanup(fn) {
      cleanups.push(fn);
    },
    describe(name, body) {
      stack.push(name);
      try {
        body();
      } finally {
        stack.pop();
      }
    },
    it(name, fn, options = {}) {
      tests.push({ name: [...stack, name].join(" > "), fn, timeoutMs: options.timeoutMs });
    },
    async runAll(options = {}) {
      const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      const outcomes: Outcome[] = [];
      for (const test of tests) {
        cleanups = [];
        const runCleanups = (): string | undefined => {
          const errors: string[] = [];
          for (const fn of cleanups.reverse()) {
            try {
              fn();
            } catch (error) {
              errors.push(errorMessage(error));
            }
          }
          cleanups = [];

          return errors.length === 0 ? undefined : `a cleanup threw: ${errors.join("; ")}`;
        };
        outcomes.push(await runOne(test, test.timeoutMs ?? timeoutMs, runCleanups, options.afterEach));
      }
      const failed = outcomes.filter((o) => !o.ok).map((o) => ({ name: o.name, message: o.message }));

      return {
        results: {
          done: true,
          total: outcomes.length,
          passed: outcomes.length - failed.length,
          failed,
          durations: outcomes.map((o) => ({ name: o.name, ms: o.ms })),
        },
        outcomes,
      };
    },
  };
}

async function runOne(
  test: TestCase,
  timeoutMs: number,
  runCleanups: () => string | undefined,
  afterEach?: RunOptions["afterEach"],
): Promise<Outcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  const elapsed = (): number => Math.round(performance.now() - started);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  let outcome: Outcome;
  try {
    await Promise.race([Promise.resolve().then(test.fn), timeout]);
    outcome = { name: test.name, ok: true, message: "", ms: elapsed() };
  } catch (error) {
    outcome = { name: test.name, ok: false, message: errorMessage(error), ms: elapsed() };
  } finally {
    clearTimeout(timer);
  }
  const problems: string[] = [];
  const cleanupProblem = runCleanups();
  if (cleanupProblem !== undefined) {
    problems.push(cleanupProblem);
  }
  if (afterEach !== undefined) {
    try {
      const leaked = await afterEach();
      if (leaked !== undefined) {
        problems.push(leaked);
      }
    } catch (error) {
      problems.push(`the per-test teardown threw: ${errorMessage(error)}`);
    }
  }
  const leak = problems.length === 0 ? undefined : problems.join("; ");
  if (leak !== undefined) {
    outcome = outcome.ok
      ? { ...outcome, ok: false, message: `left state behind: ${leak}` }
      : { ...outcome, message: `${outcome.message}\n(and left state behind: ${leak})` };
  }

  return outcome;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const shared = createRunner();
export const describe = shared.describe;
export const it = shared.it;
export const runAll = shared.runAll;
export const cleanup = shared.cleanup;

/** Makes the results visible to the Go test (and to anyone with a console). */
export function publish(report: Report): void {
  (globalThis as { __lnwebTestResults?: TestResults }).__lnwebTestResults = report.results;
}

/** A plain human-readable list of the outcomes. */
export function formatReport(report: Report): string {
  const { total, passed, failed } = report.results;
  const lines = [failed.length === 0 ? `PASSED: ${passed} of ${total} tests` : `FAILED: ${failed.length} of ${total} tests`, ""];
  for (const outcome of report.outcomes) {
    lines.push(`${outcome.ok ? "PASS" : "FAIL"}  ${outcome.name}`);
    if (!outcome.ok) {
      lines.push(...outcome.message.split("\n").map((line) => `      ${line}`));
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// expect

export function format(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return `${value}n`;
  }
  if (typeof value === "function") {
    return "[function]";
  }
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)) ?? String(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  return String(value);
}

function bytesOf(view: ArrayBuffer | ArrayBufferView): Uint8Array {
  return view instanceof ArrayBuffer
    ? new Uint8Array(view)
    : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/** Structural equality: plain objects, arrays, Date, RegExp, Map, Set, Error, byte buffers. */
export function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
    return false;
  }
  if (seen.get(a) === b) {
    return true;
  }
  seen.set(a, b);
  if (a instanceof Date && b instanceof Date) {
    return Object.is(a.getTime(), b.getTime());
  }
  if (a instanceof RegExp && b instanceof RegExp) {
    return String(a) === String(b);
  }
  if ((a instanceof ArrayBuffer && b instanceof ArrayBuffer) || (ArrayBuffer.isView(a) && ArrayBuffer.isView(b))) {
    const left = bytesOf(a as ArrayBuffer | ArrayBufferView);
    const right = bytesOf(b as ArrayBuffer | ArrayBufferView);

    return left.length === right.length && left.every((byte, i) => byte === right[i]);
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) {
      return false;
    }
    for (const [key, value] of a) {
      if (!b.has(key) || !deepEqual(value, b.get(key), seen)) {
        return false;
      }
    }

    return true;
  }
  if (a instanceof Set && b instanceof Set) {
    // Members are compared by identity (SameValueZero), which is what Set itself does.
    return a.size === b.size && [...a].every((member) => b.has(member));
  }
  if (a instanceof Error && b instanceof Error && (a.name !== b.name || a.message !== b.message)) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) {
    return false;
  }

  return keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key], seen));
}

export type ThrowMatcher = string | RegExp;

function throwMismatch(error: unknown, expected: ThrowMatcher | undefined): string | undefined {
  if (expected === undefined) {
    return undefined;
  }
  const message = errorMessage(error);
  const matches = typeof expected === "string" ? message.includes(expected) : expected.test(message);

  return matches ? undefined : `expected the error message to match ${String(expected)}, got ${format(message)}`;
}

export interface Matchers {
  /** Negates the next matcher. */
  readonly not: Matchers;
  /** Matchers for a promise that is expected to reject. */
  readonly rejects: { toThrow(expected?: ThrowMatcher): Promise<void> };
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toBeTruthy(): void;
  toBeGreaterThan(expected: number | bigint): void;
  toContain(item: unknown): void;
  toThrow(expected?: ThrowMatcher): void;
}

export function expect(actual: unknown): Matchers {
  return matchers(actual, false);
}

function matchers(actual: unknown, negated: boolean): Matchers {
  // check fails the test when `pass` disagrees with the negation flag.
  const check = (pass: boolean, description: string): void => {
    if (pass === negated) {
      throw new Error(`expected ${format(actual)}${negated ? " not" : ""} ${description}`);
    }
  };

  return {
    get not() {
      return matchers(actual, !negated);
    },
    get rejects() {
      return {
        async toThrow(expected?: ThrowMatcher) {
          let rejected = false;
          let reason: unknown;
          try {
            await actual;
          } catch (error) {
            rejected = true;
            reason = error;
          }
          if (!rejected) {
            if (!negated) {
              throw new Error("expected the promise to reject, but it resolved");
            }

            return;
          }
          const mismatch = throwMismatch(reason, expected);
          if (negated) {
            if (mismatch === undefined) {
              throw new Error(`expected the promise not to reject, but it rejected with ${format(errorMessage(reason))}`);
            }
          } else if (mismatch !== undefined) {
            throw new Error(mismatch);
          }
        },
      };
    },
    toBe(expected) {
      check(Object.is(actual, expected), `to be ${format(expected)}`);
    },
    toEqual(expected) {
      check(deepEqual(actual, expected), `to equal ${format(expected)}`);
    },
    toBeTruthy() {
      check(Boolean(actual), "to be truthy");
    },
    toBeGreaterThan(expected) {
      const comparable = (typeof actual === "number" || typeof actual === "bigint") && actual > expected;
      check(comparable, `to be greater than ${format(expected)}`);
    },
    toContain(item) {
      let found: boolean;
      if (typeof actual === "string") {
        found = typeof item === "string" && actual.includes(item);
      } else if (Array.isArray(actual)) {
        found = actual.some((member) => deepEqual(member, item));
      } else if (actual instanceof Set) {
        found = actual.has(item);
      } else {
        throw new Error(`toContain needs a string, array or Set, got ${format(actual)}`);
      }
      check(found, `to contain ${format(item)}`);
    },
    toThrow(expected) {
      if (typeof actual !== "function") {
        throw new Error("toThrow needs a function");
      }
      let threw = false;
      let reason: unknown;
      try {
        actual();
      } catch (error) {
        threw = true;
        reason = error;
      }
      if (!threw) {
        if (!negated) {
          throw new Error("expected the function to throw, but it returned");
        }

        return;
      }
      const mismatch = throwMismatch(reason, expected);
      if (negated) {
        if (mismatch === undefined) {
          throw new Error(`expected the function not to throw, but it threw ${format(errorMessage(reason))}`);
        }
      } else if (mismatch !== undefined) {
        throw new Error(mismatch);
      }
    },
  };
}
