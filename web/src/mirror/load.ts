// Loads validated mirror content into the SQLite tables of schema.ts. It is Phase 0's algorithm
// (one transaction, deferred foreign keys, PRAGMA foreign_key_check before COMMIT, done by the
// engine's `load`), now fed by mirror.ts rows whose members already are the columns. A failed
// insert, or a foreign-key violation, is mirror.constraint with the table and the zero-based row
// index, chosen the way Go's mirrorschema.Load chooses them. No window, no document.

import { DbError } from "../db/client";
import type { ForeignKeyViolation, LoadStatement } from "../db/protocol";
import { SpecError } from "../spec/errors";
import { type MirrorContent, tables } from "../spec/mirror";
import { schemaDdl } from "./schema";

/** What load needs from the engine or a DbClient. */
export interface LoadTarget {
  load(statements: readonly LoadStatement[]): Promise<unknown>;
}

/** The tables of schema 1.5. `receipt_line_quantities` references `receipt_lines` (1.1). */
const productTables: readonly string[] = tables.filter((table) => table.since === 5).map((table) => table.name);

export interface LoadResult {
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly sqliteLoadMs: number;
}

/** The tables of the content, in creation order (parents first), which is also the insert order. */
function tablesOf(content: MirrorContent): string[] {
  return schemaDdl.map((entry) => entry.table).filter((name) => name in content.tables);
}

/**
 * Creates the tables of the content's minor and inserts every row. The database must be empty:
 * reset it first. A constraint failure rolls the inserts back, leaving the empty tables, and throws
 * a SpecError mirror.constraint with the table and the row index.
 */
export async function loadMirror(target: LoadTarget, content: MirrorContent): Promise<LoadResult> {
  const start = performance.now();
  const order = tablesOf(content);
  // Tables that queries LEFT JOIN without branching on the mirror minor are always created, and are
  // empty for older content: the reporting dates, and the product tables where there are receipts.
  const joined = ["transaction_reporting_dates", ...("receipt_lines" in content.tables ? productTables : [])];
  await target.load(schemaDdl.filter((entry) => order.includes(entry.table) || joined.includes(entry.table)).map((entry) => entry.sql));

  const rowCounts: Record<string, number> = {};
  const inserts = order.map((name): LoadStatement => {
    const columns = tables.find((t) => t.name === name)!.columns.map((c) => c.name);
    const rows = content.tables[name]!;
    rowCounts[name] = rows.length;

    return {
      sql: `INSERT INTO ${name} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      rows,
    };
  });
  try {
    await target.load(inserts);
  } catch (error) {
    throw translate(order, error);
  }

  return { rowCounts, sqliteLoadMs: performance.now() - start };
}

function constraint(table: string, row: number, detail: string, cause: unknown): SpecError {
  return new SpecError("mirror.constraint", `${table} row ${row}: ${detail}`, { location: { table, row }, cause });
}

/**
 * The first violation, as Go reports it: in table creation order, then in rowid order. SQLite
 * reports in its own table order, so the choice is made here. The tables were empty before the
 * load and were filled in order, so rowid n is row n - 1.
 */
function firstViolation(order: readonly string[], violations: readonly ForeignKeyViolation[]): ForeignKeyViolation {
  const rank = (table: string): number => Math.max(0, order.indexOf(table));

  return violations.reduce((best, next) =>
    rank(next.table) < rank(best.table) || (rank(next.table) === rank(best.table) && next.rowid < best.rowid) ? next : best,
  );
}

function translate(order: readonly string[], error: unknown): unknown {
  if (!(error instanceof DbError)) {
    return error;
  }
  const suffix = error.code === undefined ? "" : ` [${error.code}]`;
  const violations = error.foreignKeys ?? (error.foreignKey === undefined ? [] : [error.foreignKey]);
  if (violations.length > 0) {
    const violation = firstViolation(order, violations);

    return constraint(violation.table, violation.rowid - 1, `foreign key violation, parent ${violation.parent}${suffix}`, error);
  }
  const table = error.statementIndex === undefined ? undefined : order[error.statementIndex];
  if (table === undefined || error.rowIndex === undefined) {
    return error;
  }

  return constraint(table, error.rowIndex, `${error.message}${suffix}`, error);
}
