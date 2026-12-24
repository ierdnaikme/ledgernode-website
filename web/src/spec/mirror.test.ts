import envelopes from "../../../spec/vectors/envelope-v1.json";
import mirror10 from "../../../spec/vectors/mirror-1.0.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import mirror12 from "../../../spec/vectors/mirror-1.2.json";
import mirror13 from "../../../spec/vectors/mirror-1.3.json";
import mirror15 from "../../../spec/vectors/mirror-1.5.json";
import rejections15 from "../../../spec/vectors/mirror-rejections-1.5.json";
import rejections13 from "../../../spec/vectors/mirror-rejections-1.3.json";
import rejections12 from "../../../spec/vectors/mirror-rejections-1.2.json";
import rejections from "../../../spec/vectors/mirror-rejections-v1.json";
import { describe, expect, it } from "../test/runner";
import { SpecError } from "./errors";
import { parseMirror, supportedMinor, tables, tablesFor } from "./mirror";

interface RejectionCase {
  name: string;
  content?: unknown;
  content_text?: string;
  header_minor: number;
  reader_minor: number;
  expect: { ok: boolean; code?: string; table?: string; row?: number; row_counts?: Record<string, number> };
}

const cases = rejections.cases as RejectionCase[];

// The shape check cannot see these: only the DDL's CHECK, UNIQUE and foreign-key rules do.
// mirror/load.test.ts loads each one into SQLite and checks the code, the table and the row. Here
// each is run through the shape check, which must accept it.
const constraintCases = [
  "check-amount-not-positive",
  "check-empty-name",
  "check-currency-lowercase",
  "check-date-format",
  "check-boolean-out-of-range",
  "check-transfer-shape",
  "check-ledger-account-shape",
  "unique-category-name",
  "unique-line-order",
  "unique-primary-key",
  "foreign-key-ledger-account",
  "foreign-key-category",
  "foreign-key-payee",
  "foreign-key-account",
];

function textOf(c: RejectionCase): string {
  return c.content_text ?? JSON.stringify(c.content);
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SpecError) {
      return error.code;
    }
    throw error;
  }

  return undefined;
}

function counts(text: string, c: RejectionCase): Record<string, number> {
  const content = parseMirror(text, c.header_minor, c.reader_minor);
  const out: Record<string, number> = {};
  for (const [table, rows] of Object.entries(content.tables)) {
    out[table] = rows.length;
  }

  return out;
}

describe("mirror-rejections-v1 cases", () => {
  it("lists exactly the constraint cases the vectors hold", () => {
    const fromVectors = cases.filter((c) => c.expect.code === "mirror.constraint").map((c) => c.name);
    expect(fromVectors).toEqual(constraintCases);
  });

  for (const c of cases) {
    if (c.expect.code === "mirror.constraint") {
      it(`${c.name} (the shape is valid; mirror/load.test.ts checks the constraint)`, () => {
        expect(codeOf(() => parseMirror(textOf(c), c.header_minor, c.reader_minor))).toBe(undefined);
      });
      continue;
    }
    it(c.name, () => {
      if (c.expect.ok) {
        expect(counts(textOf(c), c)).toEqual(c.expect.row_counts);
      } else {
        expect(codeOf(() => parseMirror(textOf(c), c.header_minor, c.reader_minor))).toBe(c.expect.code);
      }
    });
  }
});

describe("mirror fixtures", () => {
  it("validates mirror-1.0.json for a 1.0 and a 1.1 reader", () => {
    const text = JSON.stringify(mirror10.content);
    for (const reader of [0, 1]) {
      const content = parseMirror(text, 0, reader);
      expect(Object.keys(content.tables).length).toBe(9);
      expect(content.tables.transactions!.length).toBe(mirror10.row_counts.transactions);
    }
  });

  it("validates mirror-1.1.json, and a 1.0 reader ignores the receipt tables", () => {
    const text = JSON.stringify(mirror11.content);
    const full = parseMirror(text, 1, 1);
    expect(Object.keys(full.tables).length).toBe(12);
    for (const [table, count] of Object.entries(mirror11.row_counts)) {
      expect(full.tables[table]!.length).toBe(count);
    }
    const older = parseMirror(text, 1, 0);
    expect(Object.keys(older.tables).length).toBe(9);
    expect(older.tables.receipts).toBe(undefined);
  });

  it("returns the anchors and the scalars", () => {
    const content = parseMirror(JSON.stringify(mirror11.content), 1, 1);
    expect(content.baseCurrency).toBe(mirror11.content.base_currency);
    expect(content.interfaceLanguage).toBe(mirror11.content.interface_language);
    expect(content.anchors.months).toEqual(mirror11.content.anchors.months);
    expect(content.anchors.account_balances).toEqual(mirror11.content.anchors.account_balances);
    expect(content.anchors.category_months).toEqual(mirror11.content.anchors.category_months);
  });

  it("returns rows as values in column order", () => {
    const content = parseMirror(JSON.stringify(mirror10.content), 0, 1);
    const accounts = tables.find((t) => t.name === "user_accounts")!;
    const first = content.tables.user_accounts![0]!;
    const source = mirror10.content.tables.user_accounts[0] as Record<string, unknown>;
    expect(first).toEqual(accounts.columns.map((c) => source[c.name]));
  });

  it("accepts the byte form, and refuses invalid UTF-8 and a byte order mark", () => {
    const text = JSON.stringify(mirror10.content);
    const bytes = new TextEncoder().encode(text);
    expect(codeOf(() => parseMirror(bytes, 0, 1))).toBe(undefined);
    expect(codeOf(() => parseMirror(new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]), 0, 1))).toBe("mirror.malformed");
    expect(codeOf(() => parseMirror(new Uint8Array([...bytes.slice(0, 20), 0xff, ...bytes.slice(20)]), 0, 1))).toBe("mirror.malformed");
  });

  it("validates the base content of the envelope vectors", () => {
    expect(codeOf(() => parseMirror(JSON.stringify(envelopes.base_content), 0, 1))).toBe(undefined);
  });
});

describe("mirror tables", () => {
  it("holds nine 1.0 tables and seventeen in all", () => {
    expect(supportedMinor).toBe(5);
    expect(tablesFor(0).length).toBe(9);
    expect(tablesFor(1).length).toBe(12);
    expect(tablesFor(2).length).toBe(12); // 1.2 adds a member, not a table
    expect(tablesFor(3).length).toBe(13); // 1.3 adds transaction_review_reasons
    expect(tablesFor(4).length).toBe(14); // 1.4 adds transaction_reporting_dates
    expect(tablesFor(5).length).toBe(17); // 1.5 adds the product tables
  });
});

describe("mirror-rejections-1.2 cases", () => {
  const cases12 = rejections12.cases as RejectionCase[];

  it("holds the shape cases and the minor-rule cases", () => {
    expect(cases12.length >= 35).toBe(true);
    expect(cases12.filter((c) => c.expect.code === "mirror.malformed").length >= 30).toBe(true);
  });

  for (const c of cases12) {
    it(c.name, () => {
      if (c.expect.ok) {
        expect(counts(textOf(c), c)).toEqual(c.expect.row_counts);
      } else {
        expect(codeOf(() => parseMirror(textOf(c), c.header_minor, c.reader_minor))).toBe(c.expect.code);
      }
    });
  }
});

describe("mirror-1.2.json", () => {
  const text = JSON.stringify(mirror12.content);

  it("loads for a 1.2 reader with its inbox", () => {
    const content = parseMirror(text, 2, 2);
    expect(Object.keys(content.tables).length).toBe(12);
    for (const [table, count] of Object.entries(mirror12.row_counts)) {
      expect(content.tables[table]!.length).toBe(count);
    }
    expect(content.inbox!.accepts).toEqual(["transaction.create.v1"]);
    expect(content.inbox!.outcomes.map((o) => o.outcome).sort().join(",")).toBe("applied,declined,invalid");
    const applied = content.inbox!.outcomes.find((o) => o.outcome === "applied")!;
    expect(applied.transaction_id !== null && applied.reason === null).toBe(true);
  });

  it("has the tables and anchors of mirror-1.1.json, so the report vectors hold", () => {
    const { inbox: _inbox, ...rest } = mirror12.content;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(mirror11.content));
  });

  it("is ignored by older readers and refused by a 1.2 reader as 1.1 content", () => {
    const old = parseMirror(text, 2, 1);
    expect(old.inbox).toBe(null);
    expect(Object.keys(old.tables).length).toBe(12);
    expect(parseMirror(text, 2, 0).inbox).toBe(null);
    expect(codeOf(() => parseMirror(text, 1, 2))).toBe("mirror.malformed");
    expect(parseMirror(JSON.stringify(mirror11.content), 1, 2).inbox).toBe(null);
    expect(codeOf(() => parseMirror(JSON.stringify(mirror11.content), 2, 2))).toBe("mirror.malformed");
  });

  it("loads 1.0, 1.1, 1.2, 1.3 and 1.5 for the same reader", () => {
    for (const [file, minor] of [[mirror10, 0], [mirror11, 1], [mirror12, 2], [mirror13, 3], [mirror15, 5]] as const) {
      const content = parseMirror(JSON.stringify(file.content), minor, supportedMinor);
      expect(content.inbox === null).toBe(minor < 2);
    }
  });
});

for (const [file, listed, atLeast] of [
  ["mirror-rejections-1.3", rejections13.cases, 27],
  ["mirror-rejections-1.5", rejections15.cases, 40],
] as const) {
  describe(`${file} cases`, () => {
    it("holds the shape, constraint and minor-rule cases", () => {
      expect(listed.length >= atLeast).toBe(true);
    });

    for (const c of listed as RejectionCase[]) {
      it(c.name, () => {
        if (c.expect.ok) {
          expect(counts(textOf(c), c)).toEqual(c.expect.row_counts);
        } else if (c.expect.code === "mirror.constraint") {
          // Only the DDL sees these: mirror/load.test.ts loads each one. The shape check accepts them.
          expect(codeOf(() => parseMirror(textOf(c), c.header_minor, c.reader_minor))).toBe(undefined);
        } else {
          expect(codeOf(() => parseMirror(textOf(c), c.header_minor, c.reader_minor))).toBe(c.expect.code);
        }
      });
    }
  });
}

describe("mirror-1.3.json", () => {
  const text = JSON.stringify(mirror13.content);

  it("loads for a 1.3 reader with the review table and its inbox", () => {
    const content = parseMirror(text, 3, 3);
    expect(Object.keys(content.tables).length).toBe(13);
    for (const [table, count] of Object.entries(mirror13.row_counts)) {
      expect(content.tables[table]!.length).toBe(count);
    }
    expect(content.inbox !== null).toBe(true);
  });

  it("is ignored by a 1.2 reader, and a 1.3 reader of 1.2 content has no review table", () => {
    const old = parseMirror(text, 3, 2);
    expect("transaction_review_reasons" in old.tables).toBe(false);
    expect(Object.keys(old.tables).length).toBe(12);
    // A minor-3 reader of a 1.2 envelope's content: no table, so no Needs Review is offered.
    const newer = parseMirror(JSON.stringify(mirror12.content), 2, 3);
    expect("transaction_review_reasons" in newer.tables).toBe(false);
    expect(codeOf(() => parseMirror(JSON.stringify(mirror12.content), 3, 3))).toBe("mirror.malformed");
  });
});

describe("mirror-1.5.json", () => {
  const text = JSON.stringify(mirror15.content);

  it("loads for a 1.5 reader with the product tables", () => {
    const content = parseMirror(text, 5);
    expect(Object.keys(content.tables).length).toBe(17);
    for (const [table, count] of Object.entries(mirror15.row_counts)) {
      expect(content.tables[table]!.length).toBe(count);
    }
  });

  it("is read without them by a 1.4 reader, and 1.3 content has none for a 1.5 reader", () => {
    const old = parseMirror(text, 5, 4);
    expect(Object.keys(old.tables).length).toBe(14);
    expect("products" in old.tables).toBe(false);
    expect("products" in parseMirror(JSON.stringify(mirror13.content), 3).tables).toBe(false);
    expect(codeOf(() => parseMirror(text, 4))).toBe("mirror.malformed");
  });
});
