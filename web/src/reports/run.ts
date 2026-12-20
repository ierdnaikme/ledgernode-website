import type { SqlValue } from "../db/protocol";
import type { Row } from "./columns";
import { registry, type ReportName, type ReportParams, type ReportResult } from "./registry";
import type { ComputedReportSpec, DeclaredQuery, ReportSpec } from "./spec";

/** The part of `DbClient` that reports need, so this module does not depend on the prototype. */
export interface ReportClient {
  query(
    sql: string,
    params: readonly SqlValue[],
  ): Promise<{ readonly columns: readonly string[]; readonly rows: readonly Row[] }>;
}

/** Runs one spec: a plain one binds, queries and maps; a computed one runs its own logic. */
export async function executeReport<P, R>(
  client: ReportClient,
  spec: ReportSpec<P, R> | ComputedReportSpec<P, R>,
  params: P,
): Promise<R> {
  if ("run" in spec) {
    const query: DeclaredQuery<string> = (name, args) => {
      const sql = spec.queries[name];
      if (sql === undefined) {
        throw new Error(`report declares no query named ${name}`);
      }

      return client.query(sql, args);
    };

    return spec.run(query, params);
  }
  const { columns, rows } = await client.query(spec.sql, spec.bind(params));

  return spec.map(rows, columns);
}

/** Runs a registered report. A wrong report name or parameter shape is a compile error. */
export function runReport<N extends ReportName>(
  client: ReportClient,
  name: N,
  params: ReportParams<N>,
): Promise<ReportResult<N>> {
  const spec = registry[name] as unknown as ReportSpec<ReportParams<N>, ReportResult<N>> | ComputedReportSpec<ReportParams<N>, ReportResult<N>>;

  return executeReport(client, spec, params);
}
