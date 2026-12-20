// The shared report vectors (spec/vectors/reports-v1.json) against the browser's report SQL, on
// the mirror fixtures loaded through the real loader (fixture.ts: parseMirror, then loadMirror,
// with no envelope). Every case runs on
// mirror-1.1.json, and every case that needs no receipt table also runs on mirror-1.0.json.
import vectors from "../../../spec/vectors/reports-v1.json";
import payeeVectors from "../../../spec/vectors/reports-payees-v1.json";
import type { MirrorClient } from "../mirror/client";
import { describe, expect, it } from "../test/runner";
import { basicFixtureClient, fixtureClient, fixtureClient12, fixtureClient13 } from "./fixture";
import type { ReportName } from "./registry";
import { runReport } from "./run";

/**
 * A canonical text for comparing a result with an expected value: object members sorted, bigints
 * written as numbers. A list that is not `ordered` is compared as a multiset, so its element texts
 * are sorted.
 */
function canonical(value: unknown, ordered: boolean): string {
  const text = (v: unknown): string => {
    if (typeof v === "bigint") {
      return String(v);
    }
    if (Array.isArray(v)) {
      return `[${v.map(text).join(",")}]`;
    }
    if (v !== null && typeof v === "object") {
      return `{${Object.keys(v)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${text((v as Record<string, unknown>)[k])}`)
        .join(",")}}`;
    }

    return JSON.stringify(v);
  };
  if (!ordered && Array.isArray(value)) {
    return `[${value.map(text).sort().join(",")}]`;
  }

  return text(value);
}

interface ReportCase {
  name: string;
  report: string;
  params: unknown;
  ordered: boolean;
  needs_receipt_tables: boolean;
  expected: unknown;
}

const cases = vectors.cases as ReportCase[];
const run = runReport as (client: MirrorClient, name: ReportName, params: unknown) => Promise<unknown>;

describe("report vectors on mirror-1.1.json", () => {
  expect(cases.length).toBe(80);
  for (const c of cases) {
    it(c.name, async () => {
      const result = await run(await fixtureClient(), c.report as ReportName, c.params);
      expect(canonical(result, c.ordered)).toBe(canonical(c.expected, c.ordered));
    });
  }
});

describe("report vectors on mirror-1.2.json", () => {
  for (const c of cases) {
    it(c.name, async () => {
      const result = await run(await fixtureClient12(), c.report as ReportName, c.params);
      expect(canonical(result, c.ordered)).toBe(canonical(c.expected, c.ordered));
    });
  }
});

describe("report vectors on mirror-1.3.json", () => {
  for (const c of cases) {
    it(c.name, async () => {
      const result = await run(await fixtureClient13(), c.report as ReportName, c.params);
      expect(canonical(result, c.ordered)).toBe(canonical(c.expected, c.ordered));
    });
  }
});

describe("report vectors on mirror-1.0.json, for the cases that need no receipt table", () => {
  for (const c of cases.filter((x) => !x.needs_receipt_tables)) {
    it(c.name, async () => {
      const result = await run(await basicFixtureClient(), c.report as ReportName, c.params);
      expect(canonical(result, c.ordered)).toBe(canonical(c.expected, c.ordered));
    });
  }

  it("covers the 69 cases of the vector file that need none", () => {
    expect(cases.filter((x) => !x.needs_receipt_tables).length).toBe(69);
  });
});

interface PayeeReportCase {
  name: string;
  report: string;
  params: unknown;
  ordered: boolean;
  expected: unknown;
}

const payeeCases = payeeVectors.cases as PayeeReportCase[];

for (const [label, getClient] of [
  ["mirror-1.1.json", fixtureClient],
  ["mirror-1.2.json", fixtureClient12],
  ["mirror-1.3.json", fixtureClient13],
  ["mirror-1.0.json", basicFixtureClient],
] as const) {
  describe(`payee report vectors on ${label}`, () => {
    expect(payeeCases.length).toBe(31);
    for (const c of payeeCases) {
      it(c.name, async () => {
        const result = await run(await getClient(), c.report as ReportName, c.params);
        expect(canonical(result, c.ordered)).toBe(canonical(c.expected, c.ordered));
      });
    }
  });
}
