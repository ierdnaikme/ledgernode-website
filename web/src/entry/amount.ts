// Amounts as the person types them, turned into integer minor units by the phone's own rules.
// Ported from LedgerNode: Sources/LedgerNodeCore/Setup/LocalSetupFormatting.swift,
// LocalSetupMoneyFormatter.minorUnits(from:currency:) with normalizedDecimalAmount,
// decimalSeparatorIndex and isGroupedInteger. "1.234,56" and "1,234.56" are both 1234.56; a single
// separator followed by more digits than the currency has is a thousands separator when the
// groups have three digits ("1.234" EUR is 1234), and otherwise refused. No window, no document.

import { minorUnitExponent } from "../spec/exponents";

const int64Max = 9_223_372_036_854_775_807n;
/** Swift's Character.isNumber, for the digit counts the separator rules look at. */
const numeric = /^\p{N}$/u;
const asciiDigits = /^[0-9]*$/;
/** Swift's whitespacesAndNewlines and Character.isWhitespace: the White_Space property. */
const whiteSpace = /^\p{White_Space}$/u;
const edgeWhiteSpace = /^\p{White_Space}+|\p{White_Space}+$/gu;

function isIgnoredGroupingCharacter(ch: string): boolean {
  return whiteSpace.test(ch) || ch === "'" || ch === "’";
}

function isGroupedInteger(chars: readonly string[], separator: string): boolean {
  const parts: string[][] = [[]];
  for (const ch of chars) {
    if (ch === separator) {
      parts.push([]);
    } else {
      parts[parts.length - 1]!.push(ch);
    }
  }
  const [first, ...rest] = parts;
  if (parts.length < 2 || first === undefined || first.length === 0 || first.length > 3 || !first.every((c) => numeric.test(c))) {
    return false;
  }

  return rest.every((part) => part.length === 3 && part.every((c) => numeric.test(c)));
}

function decimalSeparatorIndex(chars: readonly string[], exponent: number): number | undefined {
  const separators = chars.flatMap((ch, i) => (ch === "." || ch === "," ? [i] : []));
  if (separators.length === 0) {
    return undefined;
  }
  if (new Set(separators.map((i) => chars[i])).size > 1) {
    return separators[separators.length - 1];
  }
  if (separators.length !== 1) {
    return undefined;
  }
  const index = separators[0]!;
  const trailingDigits = chars.slice(index + 1).filter((c) => numeric.test(c)).length;
  if (exponent > 0 && trailingDigits <= exponent) {
    return index;
  }
  if (isGroupedInteger(chars, chars[index]!)) {
    return undefined;
  }

  return index;
}

function normalizedDecimalAmount(chars: readonly string[], exponent: number): string {
  const decimalIndex = decimalSeparatorIndex(chars, exponent);
  let integerDigits = "";
  let fractionDigits = "";
  let isFraction = false;
  chars.forEach((ch, i) => {
    if (i === decimalIndex) {
      isFraction = true;

      return;
    }
    if (ch === "." || ch === "," || isIgnoredGroupingCharacter(ch)) {
      return;
    }
    if (isFraction) {
      fractionDigits += ch;
    } else {
      integerDigits += ch;
    }
  });

  return decimalIndex === undefined ? integerDigits : `${integerDigits}.${fractionDigits}`;
}

/**
 * The signed minor units of a typed amount in a currency, or null where the phone throws
 * invalidAmount. Like the phone, it accepts a leading "-", grouping by "." "," "'" "’" and spaces,
 * and refuses more fraction digits than the currency has and anything beyond Int64. Swift accepts
 * any Unicode digit in its checks and then fails to parse a non-ASCII one, so only 0-9 pass here.
 * Throws for a string that is not a currency code.
 */
export function minorUnits(amount: string, currency: string): bigint | null {
  const exponent = minorUnitExponent(currency);
  let trimmed = amount.replace(edgeWhiteSpace, "");
  if (trimmed === "") {
    return null;
  }
  let negative = false;
  if (trimmed.startsWith("-")) {
    negative = true;
    trimmed = trimmed.slice(1);
  }
  const parts = normalizedDecimalAmount(Array.from(trimmed), exponent).split(".");
  const integerDigits = parts[0] ?? "";
  const fractionDigits = parts[1] ?? "";
  if (parts.length > 2 || integerDigits === "" || !asciiDigits.test(integerDigits) || !asciiDigits.test(fractionDigits)) {
    return null;
  }
  if (fractionDigits.length > exponent) {
    return null;
  }
  const value = BigInt(integerDigits + fractionDigits.padEnd(exponent, "0"));
  if (value > int64Max) {
    return null;
  }

  return negative ? -value : value;
}

/** A positive amount an entry can carry: from 1 to 2^53 - 1 minor units. */
export function entryAmount(amount: string, currency: string): number | null {
  const value = minorUnits(amount, currency);
  if (value === null || value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }

  return Number(value);
}
