import { createRunner, describe, expect, formatReport, it } from "./runner";

describe("expect", () => {
  it("toBe uses Object.is", () => {
    expect(1).toBe(1);
    expect(NaN).toBe(NaN);
    expect(() => expect(1).toBe(2)).toThrow("to be 2");
    expect(() => expect({}).toBe({})).toThrow();
  });

  it("toEqual compares structure", () => {
    expect({ a: [1, { b: "x" }], c: new Map([[1, new Set([2])]]) }).toEqual({
      a: [1, { b: "x" }],
      c: new Map([[1, new Set([2])]]),
    });
    expect(new Uint8Array([1, 2])).toEqual(new Uint8Array([1, 2]));
    expect(new Date(5)).toEqual(new Date(5));
    expect(() => expect({ a: 1 }).toEqual({ a: 2 })).toThrow();
    expect(() => expect([1]).toEqual([1, 2])).toThrow();
    expect(() => expect({ a: 1 }).toEqual({ a: 1, b: undefined })).toThrow();
    expect(() => expect([]).toEqual({})).toThrow();
  });

  it("a failing expectation throws with a message", () => {
    let message = "";
    try {
      expect(1).toBe(2);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toBe("expected 1 to be 2");
  });

  it("not inverts a matcher", () => {
    expect(1).not.toBe(2);
    expect(() => expect(1).not.toBe(1)).toThrow();
    expect("abc").not.toContain("z");
  });

  it("toBeTruthy, toBeGreaterThan and toContain", () => {
    expect("x").toBeTruthy();
    expect(() => expect(0).toBeTruthy()).toThrow();
    expect(3).toBeGreaterThan(2);
    expect(() => expect(2).toBeGreaterThan(2)).toThrow();
    expect("hello").toContain("ell");
    expect([{ a: 1 }, 2]).toContain(2);
    expect([{ a: 1 }, 2]).toContain({ a: 1 });
    expect(() => expect([1]).toContain(2)).toThrow();
  });

  it("toThrow checks the message", () => {
    expect(() => {
      throw new Error("boom");
    }).toThrow("boom");
    expect(() => {
      throw new Error("boom");
    }).toThrow(/^bo+m$/);
    expect(() => expect(() => undefined).toThrow()).toThrow("but it returned");
    expect(() => expect(() => {
      throw new Error("boom");
    }).toThrow("other")).toThrow("to match");
  });

  it("rejects.toThrow works on promises", async () => {
    await expect(Promise.reject(new Error("async boom"))).rejects.toThrow("async boom");
    await expect(expect(Promise.resolve(1)).rejects.toThrow()).rejects.toThrow("but it resolved");
  });
});

describe("runner", () => {
  it("names tests describe > it and counts failures", async () => {
    const runner = createRunner();
    runner.describe("outer", () => {
      runner.describe("inner", () => {
        runner.it("passes", () => undefined);
        runner.it("fails", () => {
          throw new Error("nope");
        });
      });
      runner.it("async passes", async () => {
        await Promise.resolve();
      });
    });
    const report = await runner.runAll();
    const { durations, ...rest } = report.results;
    expect(rest).toEqual({
      done: true,
      total: 3,
      passed: 2,
      failed: [{ name: "outer > inner > fails", message: "nope" }],
    });
    expect(durations.map((d) => d.name)).toEqual(["outer > inner > passes", "outer > inner > fails", "outer > async passes"]);
    expect(durations.every((d) => d.ms >= 0)).toBe(true);
    expect(formatReport(report)).toContain("FAIL  outer > inner > fails");
  });

  it("fails a test that exceeds the timeout", async () => {
    const runner = createRunner();
    runner.it("hangs", () => new Promise<void>(() => undefined));
    const report = await runner.runAll({ timeoutMs: 20 });
    expect(report.results.failed).toEqual([{ name: "hangs", message: "timed out after 20 ms" }]);
  });

  it("records how long a test took and lets one test override the timeout", async () => {
    const runner = createRunner();
    runner.it("slow but allowed", () => new Promise<void>((resolve) => setTimeout(resolve, 60)), { timeoutMs: 1000 });
    runner.it("slow and not allowed", () => new Promise<void>((resolve) => setTimeout(resolve, 60)));
    const report = await runner.runAll({ timeoutMs: 20 });
    expect(report.results.failed).toEqual([{ name: "slow and not allowed", message: "timed out after 20 ms" }]);
    expect((report.results.durations[0]?.ms ?? 0) >= 50).toBe(true);
  });

  it("reports non-Error rejections", async () => {
    const runner = createRunner();
    runner.it("rejects with a string", () => Promise.reject("plain"));
    const report = await runner.runAll();
    expect(report.results.failed).toEqual([{ name: "rejects with a string", message: "plain" }]);
  });

  it("runs registered cleanups after a failing test, and fails a test that leaves state behind", async () => {
    const runner = createRunner();
    const log: string[] = [];
    runner.it("fails after registering", () => {
      runner.cleanup(() => log.push("first"));
      runner.cleanup(() => log.push("second"));
      throw new Error("boom");
    });
    runner.it("leaks", () => undefined);
    runner.it("clean", () => undefined);
    let calls = 0;
    const report = await runner.runAll({ afterEach: () => (++calls === 1 || calls === 2 ? `leak ${calls}` : undefined) });
    expect(log).toEqual(["second", "first"]);
    expect(report.results.failed).toEqual([
      { name: "fails after registering", message: "boom\n(and left state behind: leak 1)" },
      { name: "leaks", message: "left state behind: leak 2" },
    ]);
  });
});
