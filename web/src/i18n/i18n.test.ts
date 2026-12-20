import { describe, expect, it } from "../test/runner";
import { interpolate, parts, splitTemplate, t } from "./i18n";
import type { MessageKey } from "./i18n";
import { pickLanguage } from "./language";

describe("t", () => {
  it("returns a message", () => {
    expect(t("app.hello")).toBe("Hello from ln-web");
  });

  it("throws for a key missing from the catalog", () => {
    expect(() => t("nope.nothing" as MessageKey)).toThrow("missing message: nope.nothing");
  });

  it("throws for a key missing from a language", () => {
    expect(() => t("app.hello", {}, "xx")).toThrow("missing message: app.hello");
  });

  it("throws for an unused param", () => {
    expect(() => t("app.hello", { extra: 1 })).toThrow("unused param extra");
  });

  it("interpolates placeholders", () => {
    expect(interpolate("k", "{n} of {total} rows, {n} again", { n: 2, total: "five" })).toBe("2 of five rows, 2 again");
  });

  it("throws for a placeholder without a param", () => {
    expect(() => interpolate("k", "Hi {name}", {})).toThrow("missing param name");
  });
});

describe("pickLanguage", () => {
  it("picks by primary subtag", () => {
    expect(pickLanguage(["ro-RO"])).toBe("ro");
    expect(pickLanguage(["pt-BR", "en"])).toBe("pt");
    expect(pickLanguage(["nl", "de-AT"])).toBe("de");
    expect(pickLanguage(["EN-gb"])).toBe("en");
    expect(pickLanguage(["FR"])).toBe("fr");
  });

  it("defaults to English", () => {
    expect(pickLanguage([])).toBe("en");
    expect(pickLanguage(["nl", "ja"])).toBe("en");
  });
});

describe("parts", () => {
  it("splits a template into text runs and slots, in template order", () => {
    expect(splitTemplate("k", "at {payee} for {category} on {date}", ["date", "payee", "category"])).toEqual([
      { kind: "text", text: "at " },
      { kind: "slot", name: "payee" },
      { kind: "text", text: " for " },
      { kind: "slot", name: "category" },
      { kind: "text", text: " on " },
      { kind: "slot", name: "date" },
    ]);
  });

  it("keeps adjacent slots and a template that is only a slot", () => {
    expect(splitTemplate("k", "{a}{b}", ["a", "b"])).toEqual([
      { kind: "slot", name: "a" },
      { kind: "slot", name: "b" },
    ]);
  });

  it("throws when a slot of the template is not in the list", () => {
    expect(() => splitTemplate("k", "at {payee} for {category}", ["payee"])).toThrow("message k: unexpected slot category");
  });

  it("throws when a listed slot is missing from the template", () => {
    expect(() => splitTemplate("k", "at {payee}", ["payee", "date"])).toThrow("message k: missing slot date");
  });

  it("reads the catalog and throws for a missing key", () => {
    expect(parts("bulk.selected", ["count"])).toEqual([
      { kind: "slot", name: "count" },
      { kind: "text", text: " selected" },
    ]);
    expect(() => parts("nope.nothing" as MessageKey, [])).toThrow("missing message: nope.nothing");
  });
});
