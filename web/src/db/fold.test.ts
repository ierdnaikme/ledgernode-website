import { describe, expect, it } from "../test/runner";
import { ledgerFold } from "./fold";

// [text, what the phone's search folding gives]. The second column was written once by Swift on
// 2026-11-10 (macOS 26.5), with LedgerSearchFolding's own call, in a script over the first column:
//   for s in inputs { print(s.folding(options: [.caseInsensitive, .diacriticInsensitive,
//     .widthInsensitive], locale: nil)) }   // run with `swift fold.swift`, scalars printed as \u{...}
// The last three rows of "covers" compare two spellings with each other, not with Swift.
const table: readonly (readonly [string, string])[] = [
  ["Straße", "strasse"],
  ["STRASSE", "strasse"],
  ["ẞ", "ss"],
  ["İstanbul", "istanbul"],
  ["İı", "iı"],
  ["ıi", "ıi"],
  ["ISTANBUL", "istanbul"],
  ["Æble", "æble"],
  ["ÆØÅ", "æøa"],
  ["Øre", "øre"],
  ["Ångström", "angstrom"],
  ["ＡＢＣ１２３", "abc123"],
  ["ｶﾀｶﾅ", "カタカナ"],
  ["ｶﾞ", "カﾞ"],
  ["ガ", "ガ"],
  ["ș ț", "s t"],
  ["ş ţ", "s t"],
  ["Ș Ț", "s t"],
  ["Ş Ţ", "s t"],
  ["Café", "cafe"],
  ["CAFÉ", "cafe"],
  ["naïve", "naive"],
  ["Œuvre", "œuvre"],
  ["ﬁle", "file"],
  ["ﬀ", "ff"],
  ["ﬆ", "st"],
  ["x²", "x²"],
  ["Ⅻ", "ⅻ"],
  ["ǅemal", "ǆemal"],
  ["ǈ", "ǉ"],
  ["ΣΊΣΥΦΟΣ", "σισυφοσ"],
  ["Ελλάδα", "ελλαδα"],
  ["ΐ", "ι"],
  ["ᾳ", "α"],
  ["ϐ", "β"],
  ["µ", "μ"],
  ["K", "k"],
  ["Ω", "ω"],
  ["Å", "a"],
  ["ſ", "s"],
  ["Москва", "москва"],
  ["ё", "е"],
  ["Ł", "ł"],
  ["đ", "đ"],
  ["Ð", "ð"],
  ["Þ", "þ"],
  ["ŉ", "ʼn"],
  ["ñ", "n"],
  ["Việt", "viet"],
  ["한국", "한국"],
  ["हिंदी", "हिंदी"],
  ["مَرْحَبًا", "مَرْحَبًا"],
  ["שָׁלוֹם", "שָׁלוֹם"],
  ["a　b", "a　b"],
];

describe("ledger_fold", () => {
  it("folds exactly as the phone's LedgerSearchFolding does", () => {
    for (const [text, want] of table) {
      const got = ledgerFold(text);
      if (got !== want) {
        const hex = (s: string): string => Array.from(s, (c) => c.codePointAt(0)!.toString(16)).join(" ");
        throw new Error(`${text} (${hex(text)}): ${hex(got)}, want ${hex(want)}`);
      }
    }
  });

  it("covers ß, İ, Æ, full-width letters and Romanian ș and ț in both forms", () => {
    expect(ledgerFold("Ștefan Țepeș")).toBe(ledgerFold("Ştefan Ţepeş"));
    expect(ledgerFold("ștefan")).toBe("stefan");
    expect(ledgerFold("GROẞE")).toBe(ledgerFold("große"));
  });
});
