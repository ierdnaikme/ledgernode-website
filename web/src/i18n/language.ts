export type Language = "en" | "fr" | "de" | "pt" | "ro";

const supported: readonly string[] = ["en", "fr", "de", "pt", "ro"];

/**
 * Picks the first supported primary subtag, case-insensitive, defaulting to English.
 * Phase 0 takes the language from the browser; Phase 1 replaces this with the snapshot's language.
 */
export function pickLanguage(tags: readonly string[]): Language {
  for (const tag of tags) {
    const primary = tag.split(/[-_]/)[0]?.toLowerCase() ?? "";
    if (supported.includes(primary)) {
      return primary as Language;
    }
  }

  return "en";
}

/** Reads navigator.languages (or navigator.language). Main thread only. */
export function browserLanguage(): Language {
  const languages = navigator.languages.length > 0 ? navigator.languages : [navigator.language];

  return pickLanguage(languages);
}
