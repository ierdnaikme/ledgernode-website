// The shapes of a report entry. A plain report is one SQL, its binding and its row mapping. A
// computed report (net worth history) needs several queries and logic between them; its `run` can
// reach the database only through the ported SQL constants it declares in `queries`.
import type { SqlValue } from "../db/protocol";
import type { Row } from "./columns";

export interface ReportSpec<P, R> {
  /** A constant SQL string. Ported reports name their Swift source file and function. */
  readonly sql: string;
  /** The positional arguments, in the order the SQL (and Swift) takes them. */
  readonly bind: (params: P) => readonly SqlValue[];
  /** What the Swift row mapping does. Reads columns only through `columns.ts`. */
  readonly map: (rows: readonly Row[], columns: readonly string[]) => R;
  /** Representative parameters, used only by the test that runs every report on the fixture. */
  readonly sampleParams: P;
}

export interface QueryRows {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
}

/** Runs the declared query `name` with positional arguments. */
export type DeclaredQuery<Q extends string> = (name: Q, params: readonly SqlValue[]) => Promise<QueryRows>;

export interface ComputedReportSpec<P, R, Q extends string = string> {
  /** The ported SQL constants this report uses, by name. */
  readonly queries: Readonly<Record<Q, string>>;
  /** Validates, queries only through `query`, and post-processes as the Swift code does. */
  readonly run: (query: DeclaredQuery<Q>, params: P) => Promise<R>;
  readonly sampleParams: P;
}

/** Infers `P` and `R` from the entry, so each registry entry keeps its own types. */
export function defineReport<P, R>(spec: ReportSpec<P, R>): ReportSpec<P, R> {
  return spec;
}

export function defineComputedReport<P, R, Q extends string>(
  spec: ComputedReportSpec<P, R, Q>,
): ComputedReportSpec<P, R, Q> {
  return spec;
}

export type NoParams = Readonly<Record<string, never>>;
