// Strict JSON for the spec payloads, the envelope header and the mirror content. JSON.parse is
// not enough: it accepts 1.0, 1e3 and -0 as integers, it cannot see duplicate members and it lets
// a member called __proto__ through to prototype-bearing objects. This parser follows
// conventions.md sections 1 to 3 and Go's specenc.ParseJSON. No window, no document.

/** A parsed value. Objects have a null prototype, so no member name can reach Object.prototype. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject {
  [member: string]: JsonValue;
}

/** Invalid JSON, a number that is not a safe integer literal, a duplicate (in reject mode), a BOM, trailing data or nesting that is too deep. Callers map it to their own malformed code. */
export class JsonSyntaxError extends Error {
  override name = "JsonSyntaxError";
}

/**
 * What to do with a member that occurs twice.
 * - "reject": a failure (payloads and mirror content).
 * - "record": the last occurrence wins, as in JSON.parse, and the result reports that a duplicate
 *   was seen (the envelope header, whose two-phase rule needs to know).
 */
export type DuplicateMode = "reject" | "record";

export interface Parsed {
  value: JsonValue;
  /** True when any object, at any depth, repeated a member name. Always false in reject mode. */
  duplicates: boolean;
}

/** The deepest nesting accepted, as in Go's specenc. Mirror content needs 4. */
export const maxDepth = 16;

const maxSafeInteger = Number.MAX_SAFE_INTEGER;
const plainRun = /[^"\\\u0000-\u001f]*/y;
const integerRun = /-?[0-9]+/y;

/** Decodes UTF-8 and rejects invalid sequences. A byte order mark is kept, so the parser rejects it. */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new JsonSyntaxError("invalid UTF-8", { cause: error });
  }
}

/** Parses exactly one JSON value from text. Numbers must be safe integer literals. */
export function parseJson(text: string, duplicates: DuplicateMode): Parsed {
  return new Parser(text, duplicates).parse();
}

class Parser {
  private at = 0;
  private sawDuplicate = false;

  constructor(
    private readonly text: string,
    private readonly mode: DuplicateMode,
  ) {}

  parse(): Parsed {
    this.skipSpace();
    const value = this.value(0);
    this.skipSpace();
    if (this.at !== this.text.length) {
      throw this.fail("trailing data");
    }

    return { value, duplicates: this.sawDuplicate };
  }

  private fail(what: string): JsonSyntaxError {
    return new JsonSyntaxError(`${what} at offset ${this.at}`);
  }

  private skipSpace(): void {
    const text = this.text;
    for (;;) {
      const c = text.charCodeAt(this.at);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
        this.at++;
      } else {
        return;
      }
    }
  }

  private value(depth: number): JsonValue {
    if (depth > maxDepth) {
      throw this.fail("nesting too deep");
    }
    const c = this.text.charCodeAt(this.at);
    switch (c) {
      case 0x7b: // {
        return this.object(depth);
      case 0x5b: // [
        return this.array(depth);
      case 0x22: // "
        return this.string();
      case 0x74:
        return this.literal("true", true);
      case 0x66:
        return this.literal("false", false);
      case 0x6e:
        return this.literal("null", null);
      default:
        if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
          return this.number();
        }
        throw this.fail("unexpected character");
    }
  }

  private literal<T extends boolean | null>(word: string, value: T): T {
    if (!this.text.startsWith(word, this.at)) {
      throw this.fail("invalid literal");
    }
    this.at += word.length;

    return value;
  }

  /** A safe integer literal: optional minus, no leading zero, no fraction, no exponent, not -0. */
  private number(): number {
    integerRun.lastIndex = this.at;
    const match = integerRun.exec(this.text);
    if (!match) {
      throw this.fail("invalid number");
    }
    const literal = match[0];
    const next = this.text.charCodeAt(this.at + literal.length);
    // A fraction or an exponent follows: 1.0, 1e3, 1E3.
    if (next === 0x2e || next === 0x65 || next === 0x45) {
      throw this.fail("number is not an integer literal");
    }
    const digits = literal.startsWith("-") ? literal.slice(1) : literal;
    if ((digits.length > 1 && digits.startsWith("0")) || literal === "-0" || digits.length > 16) {
      throw this.fail("number is not a canonical integer");
    }
    const value = Number(literal);
    if (value > maxSafeInteger || value < -maxSafeInteger) {
      throw this.fail("integer outside the safe range");
    }
    this.at += literal.length;

    return value;
  }

  private string(): string {
    const text = this.text;
    this.at++; // opening quote
    let out = "";
    for (;;) {
      plainRun.lastIndex = this.at;
      const run = plainRun.exec(text)![0];
      out += run;
      this.at += run.length;
      const c = text.charCodeAt(this.at);
      if (c === 0x22) {
        this.at++;

        return out;
      }
      if (c !== 0x5c) {
        // End of input or a raw control character.
        throw this.fail("unterminated string or control character");
      }
      out += this.escape();
    }
  }

  private escape(): string {
    const text = this.text;
    const c = text[this.at + 1];
    this.at += 2;
    switch (c) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "/":
        return "/";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u": {
        const hex = text.slice(this.at, this.at + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw this.fail("bad \\u escape");
        }
        this.at += 4;

        // A lone surrogate is kept as it is, like JSON.parse (spec README, decided item 36).
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        throw this.fail("bad escape");
    }
  }

  private array(depth: number): JsonValue[] {
    this.at++; // [
    const out: JsonValue[] = [];
    this.skipSpace();
    if (this.text.charCodeAt(this.at) === 0x5d) {
      this.at++;

      return out;
    }
    for (;;) {
      this.skipSpace();
      out.push(this.value(depth + 1));
      this.skipSpace();
      const c = this.text.charCodeAt(this.at);
      this.at++;
      if (c === 0x5d) {
        return out;
      }
      if (c !== 0x2c) {
        this.at--;
        throw this.fail("expected , or ]");
      }
    }
  }

  private object(depth: number): JsonObject {
    this.at++; // {
    const out: JsonObject = Object.create(null) as JsonObject;
    this.skipSpace();
    if (this.text.charCodeAt(this.at) === 0x7d) {
      this.at++;

      return out;
    }
    for (;;) {
      this.skipSpace();
      if (this.text.charCodeAt(this.at) !== 0x22) {
        throw this.fail("expected a member name");
      }
      const name = this.string();
      this.skipSpace();
      if (this.text.charCodeAt(this.at) !== 0x3a) {
        throw this.fail("expected :");
      }
      this.at++;
      this.skipSpace();
      const member = this.value(depth + 1);
      if (name in out) {
        if (this.mode === "reject") {
          throw this.fail(`duplicate member ${JSON.stringify(name)}`);
        }
        this.sawDuplicate = true;
      }
      out[name] = member;
      this.skipSpace();
      const c = this.text.charCodeAt(this.at);
      this.at++;
      if (c === 0x7d) {
        return out;
      }
      if (c !== 0x2c) {
        this.at--;
        throw this.fail("expected , or }");
      }
    }
  }
}

export function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the object's member names are exactly names. */
export function hasExactly(object: JsonObject, names: readonly string[]): boolean {
  const keys = Object.keys(object);
  if (keys.length !== names.length) {
    return false;
  }
  for (const name of names) {
    if (!(name in object)) {
      return false;
    }
  }

  return true;
}
