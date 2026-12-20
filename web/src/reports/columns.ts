// Typed column readers for report row mapping. Money is integer minor units end to end, so every
// reader that returns an integer rejects a REAL or fractional value: a schema drift must fail
// loudly instead of quietly producing floats. Ported mappers (M15-M17) use only these.
import type { SqlValue } from "../db/protocol";

/** A SQLite INTEGER: `number` within +/-2^53, `bigint` beyond. Never divided or converted here. */
export type Int = number | bigint;

export type Row = readonly SqlValue[];

/** Thrown when a result column does not hold what the mapper expects. */
export class ColumnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ColumnError";
  }
}

function describe(value: SqlValue): string {
  if (value === null) {
    return "NULL";
  }
  if (value instanceof Uint8Array) {
    return "a BLOB";
  }

  return `${typeof value} ${String(value)}`;
}

/** Position of each named column, or a `ColumnError` naming the first one that is missing. */
export function columnIndexes<const N extends string>(
  columns: readonly string[],
  names: readonly N[],
): Readonly<Record<N, number>> {
  const result = {} as Record<N, number>;
  for (const name of names) {
    const index = columns.indexOf(name);
    if (index < 0) {
      throw new ColumnError(`result has no column ${name} (columns: ${columns.join(", ")})`);
    }
    result[name] = index;
  }

  return result;
}

function cell(row: Row, index: number, name: string): SqlValue {
  const value = row[index];
  if (value === undefined) {
    throw new ColumnError(`column ${name} (index ${index}) is missing from the row`);
  }

  return value;
}

/** A non-NULL integer: a `bigint`, or a `number` that is an integer. */
export function intColumn(row: Row, index: number, name: string): Int {
  const value = cell(row, index, name);
  if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) {
    return value;
  }
  throw new ColumnError(`column ${name} must be an integer, got ${describe(value)}`);
}

/** An integer or NULL. */
export function optionalInt(row: Row, index: number, name: string): Int | null {
  return cell(row, index, name) === null ? null : intColumn(row, index, name);
}

export function textColumn(row: Row, index: number, name: string): string {
  const value = cell(row, index, name);
  if (typeof value === "string") {
    return value;
  }
  throw new ColumnError(`column ${name} must be text, got ${describe(value)}`);
}

/** Text or NULL. */
export function optionalText(row: Row, index: number, name: string): string | null {
  return cell(row, index, name) === null ? null : textColumn(row, index, name);
}

/** An INTEGER that is exactly 0 or 1. */
export function boolFromInt(row: Row, index: number, name: string): boolean {
  const value = intColumn(row, index, name);
  if (value === 0 || value === 0n) {
    return false;
  }
  if (value === 1 || value === 1n) {
    return true;
  }
  throw new ColumnError(`column ${name} must be 0 or 1, got ${String(value)}`);
}
