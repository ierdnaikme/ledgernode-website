// The mirror fixtures loaded into a worker through a test-only plaintext path: parseMirror, then
// loadMirror, with no envelope. Each client is created once and shared by the report tests.
import mirror10 from "../../../spec/vectors/mirror-1.0.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import mirror12 from "../../../spec/vectors/mirror-1.2.json";
import mirror13 from "../../../spec/vectors/mirror-1.3.json";
import mirror15 from "../../../spec/vectors/mirror-1.5.json";
import { MirrorClient } from "../mirror/client";
import { loadMirror } from "../mirror/load";
import { parseMirror } from "../spec/mirror";

async function openFixture(fixture: { content: unknown }, minor: number): Promise<MirrorClient> {
  const client = new MirrorClient();
  await loadMirror(client, parseMirror(JSON.stringify(fixture.content), minor));

  return client;
}

let full: Promise<MirrorClient> | undefined;
let full12: Promise<MirrorClient> | undefined;
let full13: Promise<MirrorClient> | undefined;
let basic: Promise<MirrorClient> | undefined;

/** The shared client holding mirror-1.1.json (all twelve tables). */
export function fixtureClient(): Promise<MirrorClient> {
  full ??= openFixture(mirror11, 1);

  return full;
}

/** The shared client holding mirror-1.2.json: the tables of 1.1 and an inbox, which no report reads. */
export function fixtureClient12(): Promise<MirrorClient> {
  full12 ??= openFixture(mirror12, 2);

  return full12;
}

/** The shared client holding mirror-1.3.json: the tables of 1.1, an inbox and the review-reason table. */
export function fixtureClient13(): Promise<MirrorClient> {
  full13 ??= openFixture(mirror13, 3);

  return full13;
}

/** The shared client holding mirror-1.0.json (no receipt tables). */
export function basicFixtureClient(): Promise<MirrorClient> {
  basic ??= openFixture(mirror10, 0);

  return basic;
}

export interface ReportingDateOverride {
  readonly transaction_id: string;
  readonly reporting_date: string;
}

/**
 * A fresh client holding a copy of mirror-1.3.json with `transaction_reporting_dates` rows, loaded
 * at mirror minor 4 (T2: fixtures 1.0–1.3 predate reporting dates).
 */
export async function fixtureClient14WithReportingDates(
  overrides: readonly ReportingDateOverride[],
): Promise<MirrorClient> {
  const base = mirror13.content as { tables: Record<string, unknown> };
  const content = {
    ...mirror13.content,
    tables: {
      ...base.tables,
      transaction_reporting_dates: overrides.map((row) => ({
        transaction_id: row.transaction_id,
        reporting_date: row.reporting_date,
      })),
    },
  };

  return openFixture({ content }, 4);
}

let receipts: Promise<MirrorClient> | undefined;

/** A purchase line for `receiptsFixtureClient`: [id suffix, description, key, gross, discount]. */
type Line = readonly [string, string, string, number, number];

/**
 * The rows of mirror-1.1.json's receipts with five more EUR receipts, so the Products tests see a
 * product bought at two stores at different prices, a discount, a product bought once and a receipt
 * without its own date. The stores are the transactions' payees: Supermarket Alfa (Aug 10, Oct 11)
 * and Supermarket Beta (Aug 18, Sep 20; the Oct 14 receipt has no date of its own). Fixture receipt:
 * Sep 12, Supermarket Alfa (split).
 */
function moreReceipts(tables: Record<string, readonly Record<string, unknown>[]>) {
  const groceries = "6DDA1338-3695-4A38-AEDB-689CDB2FD6A9";
  const extra: { id: string; transaction: string; date: string | null; lines: readonly Line[] }[] = [
    { id: "1", transaction: "223B83EE-69AE-4C80-9E6E-756BC2E32CD5", date: "2026-08-10", lines: [["11", "BIO MILK 1L", "bio milk 1l", 300, 0], ["12", "Apples 1kg", "apples 1kg", 250, 0]] },
    { id: "2", transaction: "F847B17C-5D83-4002-9E7A-9C8855EC4478", date: "2026-08-18", lines: [["21", "Bio milk 1 l", "bio milk 1l", 299, 0]] },
    { id: "3", transaction: "03806D79-A820-4875-9660-87C79F0B8EE7", date: "2026-09-20", lines: [["31", "BIO MILK 1L", "bio milk 1l", 350, 0], ["32", "Olive oil 750ml", "olive oil 750ml", 899, 0], ["33", "Apples 1kg", "apples 1kg", 250, 0]] },
    { id: "4", transaction: "6900402D-03B0-4A5B-BF61-9576EBB8AA51", date: "2026-10-11", lines: [["41", "BIO MILK 1L", "bio milk 1l", 360, 30], ["42", "Apples 1kg", "apples 1kg", 300, 0]] },
    { id: "5", transaction: "B4F45E9D-9E1E-4BC8-BB35-E575191F5B73", date: null, lines: [["51", "Whole grain bread", "whole grain bread", 480, 0]] },
  ];
  const receiptRows = extra.map((receipt) => {
    const total = receipt.lines.reduce((sum, [, , , gross, discount]) => sum + gross - discount, 0);

    return {
      id: `RRRRRRRR-0000-4000-8000-00000000000${receipt.id}`,
      transaction_id: receipt.transaction,
      currency: "EUR",
      receipt_date: receipt.date,
      lines_total_minor: total,
      paid_another_way_minor: 0,
      paid_another_way_coverage: "all_lines",
      applied_amount_minor: total,
      parser_version: 1,
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    };
  });
  const lineRows = extra.flatMap((receipt) =>
    receipt.lines.map(([suffix, description, key, gross, discount], order) => ({
      id: `LLLLLLLL-0000-4000-8000-0000000000${suffix}`,
      receipt_id: `RRRRRRRR-0000-4000-8000-00000000000${receipt.id}`,
      line_order: order,
      description,
      normalized_key: key,
      gross_minor: gross,
      discount_minor: discount,
      net_minor: gross - discount,
      product_type: "groceries",
      category_id: groceries,
    })),
  );

  return {
    receipts: [...(tables["receipts"] ?? []), ...receiptRows],
    receipt_lines: [...(tables["receipt_lines"] ?? []), ...lineRows],
  };
}

type Tables = Record<string, readonly Record<string, unknown>[]>;

/** The shared client holding mirror-1.1.json with the extra receipts (`moreReceipts`). */
export function receiptsFixtureClient(): Promise<MirrorClient> {
  receipts ??= (() => {
    const tables = mirror11.content.tables as unknown as Tables;

    return openFixture({ content: { ...mirror11.content, tables: { ...tables, ...moreReceipts(tables) } } }, 1);
  })();

  return receipts;
}

let products: Promise<MirrorClient> | undefined;

/** The products of `productsFixtureClient`: `bread` has no common name. */
export const fixtureProducts = {
  milk: "895B44B8-66AE-48B5-AE2A-D9197E43A1B2",
  bread: "2EDB1F6B-48DE-452B-AE28-74BA42F9C89C",
  apples: "AAAAAAAA-0000-4000-8000-000000000001",
} as const;

/**
 * The shared client holding mirror-1.5.json with the extra receipts. The Sep 12 receipt counts in
 * October (its reporting date). Milk was bought as 2 L for 3.20 (Alfa, Oct 1), 1 L for 3.00 (Alfa,
 * Aug 10), 1 L for 2.99 (Beta, Aug 18), 2 L for 3.50 (Beta, Sep 20) and once for 3.30 without a known
 * quantity (Alfa, Oct 11). Apples have two texts and no quantity. Bread has one known quantity of
 * two. Olive oil is a text without a product, 750 ml; dish soap has neither.
 */
export function productsFixtureClient(): Promise<MirrorClient> {
  products ??= (() => {
    const tables = mirror15.content.tables as unknown as Tables;
    const line = (suffix: string): string => `LLLLLLLL-0000-4000-8000-0000000000${suffix}`;
    const more = moreReceipts(tables);
    const content = {
      ...mirror15.content,
      tables: {
        ...tables,
        ...more,
        receipt_lines: more.receipt_lines.map((row) => (row["id"] === line("42") ? { ...row, description: "APPLES LOOSE", normalized_key: "apples loose" } : row)),
        products: [...(tables["products"] ?? []), { id: fixtureProducts.apples, name: "Gala apples", common_name: "Apples" }],
        product_texts: [
          ...(tables["product_texts"] ?? []),
          { normalized_key: "apples 1kg", product_id: fixtureProducts.apples },
          { normalized_key: "apples loose", product_id: fixtureProducts.apples },
        ],
        receipt_line_quantities: [
          ...(tables["receipt_line_quantities"] ?? []),
          { receipt_line_id: line("11"), amount: 1000, unit: "ml" },
          { receipt_line_id: line("21"), amount: 1000, unit: "ml" },
          { receipt_line_id: line("31"), amount: 2000, unit: "ml" },
          { receipt_line_id: line("32"), amount: 750, unit: "ml" },
        ],
      },
    };

    return openFixture({ content }, 5);
  })();

  return products;
}
