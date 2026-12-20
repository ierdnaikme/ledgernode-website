// The mirror's choices read through the report client. Moved from
// EntryForm.tsx so that every view and the palette share them. No window, no document.
import type { SqlValue } from "../db/protocol";
import type { ReportClient } from "../reports/run";
import { type Choices, type Query, loadChoices } from "./entryModel";

/** The report client as the models' Query: rows as objects. */
export function queryOf(client: ReportClient): Query {
  return async (sql, params) => {
    const { columns, rows } = await client.query(sql, (params ?? []) as readonly SqlValue[]);

    return rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, (row as readonly SqlValue[])[i] ?? null])));
  };
}

/** The mirror's choices, read through the report client. */
export function readChoices(client: ReportClient): Promise<Choices> {
  return loadChoices(queryOf(client));
}
