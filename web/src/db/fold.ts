// `ledger_fold(text)`: the phone's search folding, so that the website finds what the phone finds.
// LedgerNode folds with String.folding(options: [.caseInsensitive, .diacriticInsensitive,
// .widthInsensitive], locale: nil) (Sources/LedgerNodeCore/Database/LedgerSearchFolding.swift);
// SQLite WebAssembly has no ICU, so its LIKE folds ASCII only. This is that folding in JavaScript,
// held to a table Swift wrote (fold.test.ts). No window, no document.

import type { Database } from "@sqlite.org/sqlite-wasm";

/** Fullwidth ASCII (U+FF01 to U+FF5E) and the halfwidth katakana letters (U+FF66 to U+FF9D). */
function foldWidth(text: string): string {
  return text.replace(/[！-～｡-ﾝ]/gu, (ch) => {
    const code = ch.codePointAt(0)!;

    return code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : ch.normalize("NFKC");
  });
}

/**
 * The combining marks the phone's diacritic folding removes: the combining diacritical marks and
 * their extensions, supplement, symbol and half-mark blocks. It keeps the marks of other scripts
 * (Devanagari vowel signs, Arabic harakat, Hebrew points, the kana voicing marks), as the phone does.
 */
const diacritics = /[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯]/gu;

/** Full case folding, one code point at a time (no final-sigma context); dotless i stays. */
function foldCase(text: string): string {
  let out = "";
  for (const ch of text) {
    if (ch === "ı") {
      out += ch;
      continue;
    }
    // Twice: ẞ lowers to ß, which only the second round turns into "ss".
    out += Array.from(ch.toUpperCase().toLowerCase(), (c) => (c === "ı" ? c : c.toUpperCase().toLowerCase())).join("");
  }

  return out;
}

/** The phone's search folding: case, diacritic and width insensitive. */
export function ledgerFold(text: string): string {
  return foldCase(foldWidth(text).normalize("NFD").replace(diacritics, "")).normalize("NFC");
}

/** Registers ledger_fold(text) on a database; NULL stays NULL, and anything else is folded as text. */
export function registerLedgerFold(db: Database): void {
  db.createFunction("ledger_fold", {
    arity: 1,
    deterministic: true,
    innocuous: true,
    xFunc: (_ctx, value) => (value === null || value === undefined ? null : ledgerFold(typeof value === "string" ? value : String(value))),
  });
}
