// Message lookup. Every user-visible string goes through t() with a key in en.json.
import en from "./en.json";

export type MessageKey = keyof typeof en;
export type MessageParams = Readonly<Record<string, string | number>>;
export type Catalog = Readonly<Record<MessageKey, string>>;

/**
 * Catalogs for other languages are added later as `const fr: Catalog = {...}`; the type makes the
 * compiler require exactly the en keys. Phase 0 has only English.
 */
const catalogs: Readonly<Record<string, Catalog>> = { en };

const placeholder = /\{([A-Za-z0-9_]+)\}/g;

/** Looks up a message and fills its {placeholders}. Throws on a missing key or a param mismatch. */
export function t(key: MessageKey, params: MessageParams = {}, language = "en"): string {
  const catalog = catalogs[language];
  const message = catalog === undefined ? undefined : (catalog as Readonly<Record<string, string | undefined>>)[key];
  if (message === undefined) {
    throw new Error(`missing message: ${key}`);
  }
  return interpolate(key, message, params);
}

/** Fills {placeholders}; throws on a missing or unused param. Exported for tests. */
export function interpolate(key: string, message: string, params: MessageParams): string {
  const used = new Set<string>();
  const text = message.replace(placeholder, (_match, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    if (value === undefined) {
      throw new Error(`message ${key}: missing param ${name}`);
    }
    used.add(name);

    return String(value);
  });
  for (const name of Object.keys(params)) {
    if (!used.has(name)) {
      throw new Error(`message ${key}: unused param ${name}`);
    }
  }

  return text;
}

/** One piece of a template: literal text, or the name of a slot to fill with a component. */
export type Part = { readonly kind: "text"; readonly text: string } | { readonly kind: "slot"; readonly name: string };

/**
 * Splits a template such as "at {payee} for {category}" into text runs and slots, so a component
 * can put a word where each slot is and a translation can reorder them. Throws when the template's
 * slots and `slots` differ (a missing or an extra one), as `t` does for its params (trap T8).
 */
export function parts(key: MessageKey, slots: readonly string[], language = "en"): readonly Part[] {
  const catalog = catalogs[language];
  const message = catalog === undefined ? undefined : (catalog as Readonly<Record<string, string | undefined>>)[key];
  if (message === undefined) {
    throw new Error(`missing message: ${key}`);
  }

  return splitTemplate(key, message, slots);
}

/** The body of `parts`, exported for tests. */
export function splitTemplate(key: string, message: string, slots: readonly string[]): readonly Part[] {
  const result: Part[] = [];
  const found = new Set<string>();
  let last = 0;
  for (const match of message.matchAll(placeholder)) {
    const name = match[1] ?? "";
    if (!slots.includes(name)) {
      throw new Error(`message ${key}: unexpected slot ${name}`);
    }
    found.add(name);
    if (match.index > last) {
      result.push({ kind: "text", text: message.slice(last, match.index) });
    }
    result.push({ kind: "slot", name });
    last = match.index + match[0].length;
  }
  if (last < message.length) {
    result.push({ kind: "text", text: message.slice(last) });
  }
  for (const name of slots) {
    if (!found.has(name)) {
      throw new Error(`message ${key}: missing slot ${name}`);
    }
  }

  return result;
}
