// The currency exponents of inbox.md part 3. The table is the app's own, ported to
// i18n/format.ts; this module is the spec-side name for it, and exponents.test.ts pins it to
// currency-exponents-v1.json. An amount travels as integer minor units, so a browser and a phone
// that disagree on an exponent would be off by 10 or 100 times.

export { minorUnitExponent } from "../i18n/format";
