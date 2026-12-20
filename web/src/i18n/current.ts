// The interface language (D9). Before any snapshot it is the browser's; once a snapshot is loaded
// it is the phone's own interface language, which the snapshot carries, and the lock and pairing
// screens use the last stored one. Numbers, dates and money are formatted with Intl in it. Views
// read `language` at render; after each ingest the app remounts the report views and the other views re-render
// (they read dataRevision), so a new snapshot's language takes effect at once. The message catalog stays English until other catalogs ship (D9).
import { type Language, browserLanguage, pickLanguage } from "./language";

export let language: Language = browserLanguage();

/** Switches to a snapshot's language, and tells assistive technology through <html lang>. */
export function setLanguage(tag: string): void {
  language = pickLanguage([tag]);
  if (typeof document !== "undefined") {
    document.documentElement.lang = language;
  }
}
