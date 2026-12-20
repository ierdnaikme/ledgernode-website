import mirror10 from "../../../spec/vectors/mirror-1.0.json";
import mirror11 from "../../../spec/vectors/mirror-1.1.json";
import { describe, expect, it } from "../test/runner";
import { JsonSyntaxError, decodeUtf8, hasExactly, isObject, maxDepth, parseJson } from "./json";

function rejected(text: string, mode: "reject" | "record" = "reject"): boolean {
  try {
    parseJson(text, mode);
  } catch (error) {
    if (error instanceof JsonSyntaxError) {
      return true;
    }
    throw error;
  }

  return false;
}

describe("strict json numbers", () => {
  it("accepts safe integer literals", () => {
    expect(parseJson("0", "reject").value).toBe(0);
    expect(parseJson("-1", "reject").value).toBe(-1);
    expect(parseJson("9007199254740991", "reject").value).toBe(9007199254740991);
    expect(parseJson("-9007199254740991", "reject").value).toBe(-9007199254740991);
    expect(parseJson(" [1, -20 ,300] ", "reject").value).toEqual([1, -20, 300]);
  });

  it("rejects floats, exponents, minus zero, leading zeros and unsafe integers", () => {
    for (const text of ["1.0", "1.5", "1e0", "1E3", "1e+3", "-0", "-0.0", "01", "-01", "00", "-", "+1", ".5", "1.", "9007199254740992", "-9007199254740992", "123456789012345678901234567890", "0x10", "NaN", "Infinity"]) {
      if (!rejected(text)) {
        throw new Error(`${text} was accepted`);
      }
    }
  });

  it("rejects such numbers inside objects and arrays too", () => {
    expect(rejected('{"v":1.0}')).toBe(true);
    expect(rejected('{"v":1e0}')).toBe(true);
    expect(rejected('{"v":-0}')).toBe(true);
    expect(rejected("[1,2,3.0]")).toBe(true);
  });
});

describe("strict json structure", () => {
  it("parses the other value kinds", () => {
    // Parsed objects have no prototype, so compare through JSON.
    const value = parseJson('{"a":[true,false,null,"x"],"b":{}}', "reject").value;
    expect(JSON.parse(JSON.stringify(value))).toEqual({ a: [true, false, null, "x"], b: {} });
  });

  it("rejects trailing data, a byte order mark and bad syntax", () => {
    for (const text of ['{"a":1} x', "{}{}", "[1,]", '{"a":1,}', '{"a" 1}', "{a:1}", "'a'", "", "nope", "[", '{"a":', "tru", "nul", '"abc', '"a\nb"', '"a\tb"', "﻿{}"]) {
      if (!rejected(text)) {
        throw new Error(`${JSON.stringify(text)} was accepted`);
      }
    }
  });

  it("refuses a byte order mark in bytes, which TextDecoder would drop", () => {
    expect(rejected(decodeUtf8(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d)))).toBe(true);
    expect(decodeUtf8(Uint8Array.of(0x7b, 0x7d))).toBe("{}");
    expect(() => decodeUtf8(Uint8Array.of(0xff))).toThrow("invalid UTF-8");
  });

  it("limits nesting", () => {
    const ok = "[".repeat(maxDepth + 1) + "]".repeat(maxDepth + 1);
    const deep = "[".repeat(maxDepth + 2) + "]".repeat(maxDepth + 2);
    expect(rejected(ok)).toBe(false);
    expect(rejected(deep)).toBe(true);
    expect(rejected("[".repeat(100000))).toBe(true);
  });
});

describe("strict json strings", () => {
  it("decodes every escape", () => {
    expect(parseJson('"\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u0041 \\u00e9 \\u20AC"', "reject").value).toBe('" \\ / \b \f \n \r \t A é €');
    expect(parseJson('"\\ud83d\\ude00"', "reject").value).toBe("\u{1F600}");
    expect(parseJson('"é€\u{1F600}"', "reject").value).toBe("é€\u{1F600}");
  });

  it("keeps a lone surrogate, as JSON.parse does", () => {
    expect(parseJson('"\\ud800"', "reject").value).toBe("\ud800");
  });

  it("rejects bad escapes", () => {
    for (const text of ['"\\x"', '"\\u12"', '"\\u12g4"', '"\\', '"\\u"', '"\\\'"']) {
      if (!rejected(text)) {
        throw new Error(`${text} was accepted`);
      }
    }
  });

  it("decodes escaped member names", () => {
    const value = parseJson('{"\\u0061":1}', "reject").value;
    expect(isObject(value) && value.a === 1).toBe(true);
  });
});

describe("strict json duplicates", () => {
  it("rejects a duplicate in reject mode, at any depth", () => {
    expect(rejected('{"a":1,"a":2}')).toBe(true);
    expect(rejected('{"a":[{"b":1,"b":2}]}')).toBe(true);
    expect(rejected('{"a":1,"\\u0061":2}')).toBe(true);
  });

  it("records a duplicate, and the last occurrence wins, in record mode", () => {
    const flat = parseJson('{"a":1,"a":2}', "record");
    expect(flat.duplicates).toBe(true);
    expect(isObject(flat.value) && flat.value.a === 2).toBe(true);
    const nested = parseJson('{"a":[{"b":1,"b":2}]}', "record");
    expect(nested.duplicates).toBe(true);
    expect(parseJson('{"a":1,"b":2}', "record").duplicates).toBe(false);
  });

  it("still rejects bad syntax in record mode", () => {
    expect(rejected('{"a":1.0,"a":2}', "record")).toBe(true);
  });
});

describe("strict json prototypes", () => {
  it("keeps a __proto__ member as plain data on a null-prototype object", () => {
    const parsed = parseJson('{"__proto__":{"polluted":1},"constructor":2,"toString":3}', "reject").value;
    if (!isObject(parsed)) {
      throw new Error("not an object");
    }
    expect(Object.getPrototypeOf(parsed)).toBe(null);
    expect(Object.keys(parsed)).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    const inner = parsed["__proto__"];
    expect(isObject(inner) && inner.polluted === 1).toBe(true);
    expect(({} as { polluted?: number }).polluted).toBe(undefined);
    expect(parsed.constructor).toBe(2);
  });

  it("detects a duplicate __proto__ and a duplicate constructor", () => {
    expect(rejected('{"__proto__":1,"__proto__":2}')).toBe(true);
    expect(parseJson('{"__proto__":1,"__proto__":2}', "record").duplicates).toBe(true);
    expect(rejected('{"constructor":1,"constructor":2}')).toBe(true);
  });

  it("does not treat inherited names as present", () => {
    const parsed = parseJson("{}", "reject").value;
    if (!isObject(parsed)) {
      throw new Error("not an object");
    }
    expect(hasExactly(parsed, ["toString"])).toBe(false);
    expect("toString" in parsed).toBe(false);
  });
});

describe("strict json against JSON.parse", () => {
  it("gives the same values on both mirror fixtures", () => {
    for (const fixture of [mirror10, mirror11]) {
      const text = JSON.stringify(fixture.content);
      expect(JSON.stringify(parseJson(text, "reject").value)).toBe(JSON.stringify(JSON.parse(text)));
    }
  });

  it("is fast enough for the content", () => {
    // One cold parse (a fresh page parses the content once) and the warm average of five more. The
    // bound is generous: it is there to notice a quadratic parser, not to benchmark.
    const text = JSON.stringify(mirror11.content);
    const timeOnce = (parse: () => unknown): number => {
      const start = performance.now();
      parse();

      return performance.now() - start;
    };
    const strictCold = timeOnce(() => parseJson(text, "reject"));
    let strictWarm = 0;
    for (let i = 0; i < 5; i++) {
      strictWarm += timeOnce(() => parseJson(text, "reject")) / 5;
    }
    expect(strictCold < 400).toBe(true);
    expect(strictWarm < 400).toBe(true);
  });
});
