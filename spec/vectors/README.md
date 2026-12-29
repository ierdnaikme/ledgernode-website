# Shared test vectors

> **Status: frozen.** Shared test vectors for protocol version 1.

Go, the browser and Swift all consume these files. A reader that disagrees with a vector is wrong.
Never change a vector to make an implementation pass.

## Files

| File | What it holds |
|---|---|
| `keys.json` | Test-only keys for the phone (signing, inbox), another phone signing key, and browsers A, B and C (recipient, signing), with their device IDs, plus the installation ID, the origin and the fixed pairing values. |
| `claim-v1.json` | Claim QR and claim request cases: exact input text, and the parsed members or the error code. |
| `pair-v1.json` | Pairing QR, pair start, phone payload, complete request and status answer cases; the confirmation MAC known answer with every intermediate; one MAC mutation per framed field; MAC and origin checks. |
| `hpke-v1.json` | HPKE known answers for the key wrap (RFC 9180, base mode, P-256, HKDF-SHA256, AES-256-GCM), and openings that must fail. |
| `mirror-1.0.json`, `mirror-1.1.json` | Mirror content as a JSON object, ready to load, with row counts per table and what the selection rules dropped. |
| `envelope-v1.json` | Envelopes, with the reader's pins, identity, state and supported minor, and the expected result. The two full-size valid cases carry every intermediate value. |
| `mirror-rejections-v1.json` | Content rejections (`mirror.malformed`, `mirror.constraint` with table and row) and the minor rule. |
| `api-errors-v1.json` | Every API error code with its status and an example body, and the reasons `invalid_envelope` and `invalid_item` can carry. |
| `inbox-v1.json` | Inbox items: the reader's pins, valid and rejected items with the phone's result and the server's, and the browser's own sealed copies. |
| `proposal-v1.json` | Proposal content cases: valid proposals and one or more rejections for each structural reason, including the order of reasons. |
| `currency-exponents-v1.json` | Minor-unit exponents. |
| `mirror-1.2.json` | Mirror content, schema 1.2: the content of `mirror-1.1.json` plus the `inbox` member. |
| `mirror-rejections-1.2.json` | `inbox` rejections and the minor rule around schema 1.2. |
| `proposal-changes-v1.json` | Proposal cases for `transaction.update`, `transaction.delete` and `transaction.review`: valid proposals and rejections for each structural reason, including the order of reasons and the unsupported-pair cases of `inbox.md` 6.1. |
| `mirror-1.3.json` | Mirror content, schema 1.3: the tables and anchors of `mirror-1.2.json`, plus `transaction_review_reasons` and an inbox that lists four kinds. |
| `mirror-rejections-1.3.json` | Review-table rejections and the minor rule around schema 1.3. |
| `mirror-1.5.json` | Mirror content, schema 1.5: `mirror-1.3.json` plus `transaction_reporting_dates` and the three product tables. There is no file for 1.4. |
| `mirror-rejections-1.5.json` | Reporting-date and product-table rejections and the minor rule around schema 1.5. |
| `file-v1.json` | File drop: sealed file bodies with every intermediate value, one body rejection or more per check of `inbox.md` 7.3, and `file.import` proposal cases. |
| `withdraw-v1.json` | Withdrawn items: `inbox.withdraw` proposal cases, and what a phone shows and drops over one or more fetches. |
| `reports-v1.json` | Hand-written report cases, run against `mirror-1.1.json`. The generator leaves it alone. |
| `reports-payees-v1.json` | Hand-written payee and year-over-year report cases, run against `mirror-1.1.json` (and 1.0, 1.2, 1.3). The generator leaves it alone. |

## Encodings

- **Hex** (`*_hex`) for byte strings that feed a hash, MAC or AEAD, and for whole envelopes: private
  scalars, AADs, `info`, shared secrets, keys, nonces, ciphertexts, signatures and envelope bytes.
- **Base64url** (canonical, unpadded) for values that appear in protocol text exactly as they are
  written there: public keys (65 bytes), key IDs (32 bytes), tokens, pairing IDs and secrets, and
  MACs.
- Payload cases give the **exact input text** as a JSON string. Valid inputs are in canonical form
  (compact, members in ASCII byte order). Nothing compares content bytes across implementations:
  compare parsed values.
- Integers are JSON integers. Row keys in mirror content are upper-case UUID text, as the app
  stores them.

## Keys

`keys.json` derives every private scalar as `SHA-256("ln-web vectors|" + label)`. The scalars are
public fixtures and must never be used outside tests. `key_id` is the SHA-256 of the 65-byte public
key. Signatures are deterministic (RFC 6979), and all random inputs are fixed, so every file is
reproducible.

## Payload cases (`claim-v1.json`, `pair-v1.json`)

```text
{ "name", "description", "kind", "input", "options"?, "expect": { "ok", "code"?, "fields"? } }
```

- `kind` names the payload: `claim_qr`, `claim_request`, `pairing_qr`, `pair_start_request`,
  `phone_payload`, `complete_request` or `status_answer`.
- `options.allow_loopback_origin` is the test-tool switch of `conventions.md`, section 6.
- `expect.fields` holds the parsed members except `v` and `protocol`. Nested objects (`phone`) are
  objects.
- Every rejection case has one defect.

`pair-v1.json` also has:

- `mac`: the known answer. `mac_input_hex` is `ASCII("LNWEB-PAIR-CONFIRM-v1") || frame(canonical_browser)
  || frame(canonical_phone)`, and `confirmation_mac` is the HMAC-SHA256 of it under the raw
  `pairing_secret`.
- `mac_mutations`: each changes one framed field (or the secret, or swaps the phone's two keys). Its
  own `confirmation_mac` differs from the base MAC and from every other mutation. The base MAC does
  not verify against it (`pair.mac_mismatch`).
- `mac_checks`: a MAC against a pair, with `ok` or a code (`pair.mac_mismatch`, `payload.bad_mac`).
- `origin_checks`: the phone's pinned origin against the QR's (`pair.origin_mismatch`).

## Envelope cases (`envelope-v1.json`)

```text
{ "name", "description", "envelope_hex" | "envelope_of", "reader", "expect", "intermediates"? }
```

- `envelope_of` names another case whose envelope bytes this case reuses.
- `reader.pins`: `installation_id` and `phone_signing_public_key`.
- `reader.identity`: `browser_key` (`A`, `B` or `C`, an entry of `keys.json`, whose recipient private
  key the reader holds) and `device_id`.
- `reader.state`: `highest_version`, and `cached_envelope_case` when the reader has an envelope
  cached for that version.
- `reader.supported_minor`: the highest mirror schema minor the reader reads.
- `expect`: `ok`, or `code`. For `ok`, also `header` (version, minor, creation time, content length
  and the recipients' device IDs in header order), `content` (`base_content`, or the name of a
  `mirror-*.json` file; compare parsed values) and `row_counts` (the tables the reader loads).
  `no_op` marks a byte-identical cached envelope.
- `base_content` (a top-level member) is the small valid 1.0 mirror under every rejection case.
- Every rejection case has one defect. A case that fails at step 5 or later is validly signed by
  the vector phone key, so it reaches the step it tests. The case names carry the step: `envelope-`
  (step 1), `header-` (steps 2 to 4), `signature-` (5), `version-` (6), `recipient-` (7 and 8), `content-open-failed-` (9), `inflate-` and `length-` (10), and `content-not-an-object` (11). `valid-` and `small-` cases are accepted.
- The two `valid-` cases with `intermediates` publish the content key, the nonce, the ephemeral keys
  of the key wraps with their AADs, the header text, the signature and the lengths.

## Mirror files and rejections

- `mirror-1.0.json`, `mirror-1.1.json`: `content` is the object a reader loads. `row_counts` and
  `selection` (what the payee and product memory rules dropped) describe it. The fixture drops one
  unreferenced payee and one unreferenced product memory, keeps a chain of three merged payees,
  has `null` columns, and has non-ASCII text in TEXT columns. Rows are in primary key order.
- `mirror-rejections-v1.json`: `content` (an object) or `content_text` (exact text, for defects that
  JSON objects cannot express: floats, unsafe integers, duplicate members, trailing data), the
  header minor and the reader's minor, and the expected result. `mirror.constraint` cases name the
  table and the zero-based row index.

## Inbox and schema 1.2 files

These files cover inbox items, transaction-creation proposals, currency exponents and schema 1.2. A
test pins the SHA-256 of the core vector files so frozen bytes cannot drift.

- `inbox-v1.json`: `reader` (the installation ID, the phone's inbox public key, the browsers the
  phone paired) and `server` (the browsers the server knows: A, B and C). Each case has `item_hex`
  (the whole item), `posted_by` (the browser whose token posts it), `expect` and `server`.
  `expect` is what the phone makes of the item: `ok` with the `header` members and the decrypted
  `proposal` text, or `step` and `code` of the first failure (steps 1 to 6 of the item, step 7 being
  the proposal: `proposal.malformed` for a plaintext that is not JSON). `server` says whether the
  server's steps 1 to 5 reject the same bytes (`catches`) and with which `code`. The phone's key is
  `phone.inbox` of `keys.json`.
  - A rejection has one defect and is validly signed when it fails at step 5 or later. Case names
    carry the step: `item-` (1), `header-` (2 to 4), `signature-` (5), `content-` (6), `proposal-`
    (7). `valid-` cases are accepted. `header-posted-by-another-browser` is valid for the phone and
    rejected by the server, and `header-unpaired-browser` the other way round.
  - The two `valid-browser-` cases publish `intermediates`: the ephemeral scalar, the header text,
    the HPKE values (`info`, `aad`, `enc`, shared secret, key, base nonce, ciphertext), the signed
    bytes and the signature. `valid-high-s-signature` pins that a verifier accepts a high-S
    signature, and `valid-largest-proposal` an 8192-byte plaintext.
  - `outbox_cases` (one per browser) are the browser's own copy: the HPKE values for `info`
    `LNWEB-OUTBOX-v1`, the AAD `LNWEB-OUTBOX-AAD-v1 || item_id || installation_id` (the item ID as 36
    ASCII bytes, the installation ID as 16 raw bytes), the browser's recipient key from `keys.json`
    and the plaintext proposal. A reader seals with `skE_hex` and must get `ciphertext_hex`, and
    opens `ciphertext_hex` with the recipient key.
- `proposal-v1.json`: `input` is the exact text of a plaintext. `ok` cases must decode. With
  `canonical` true, a builder fed the decoded fields must write exactly `input` (members in ASCII
  order, no whitespace). `note` is the decoded text where the case is about text. A rejection names
  its `reason` and `code` (`proposal.` plus the reason). The `order-` cases carry two faults, and
  the earlier reason of `inbox.md` section 2.4 wins. The `malformed-surrogate-` cases are unpaired
  surrogate escapes, which `JSON.parse` keeps and Go turns into U+FFFD, so a reader must refuse them
  before decoding; `valid-surrogate-pair-escape` must be accepted. Invalid UTF-8 and a byte order mark cannot
  be written in a JSON file as bytes, so they are the cases `proposal-plaintext-invalid-utf8` and
  `proposal-plaintext-bom` of `inbox-v1.json`, where the plaintext is bytes inside the ciphertext.
- `currency-exponents-v1.json`: `cases` lists every currency with exponent 0, 3 or 4 and some with 2,
  and `invalid` lists texts that are not currency codes. A reader must give each listed code its
  exponent and refuse each invalid text.
- `mirror-1.2.json`: like `mirror-1.1.json`, with `mirror_schema_minor` 2. Its tables and anchors
  are those of 1.1 byte for byte, so every case of `reports-v1.json` holds on it. The `inbox` has
  one applied, one declined and one invalid result.
- `mirror-rejections-1.2.json`: the format of `mirror-rejections-v1.json`, over a small 1.1 base with a
  good `inbox`. The `result-` and `accepts-` cases have one defect each. The last cases are the minor
  rule: a 1.2 document read by 1.1 and 1.0 readers (the inbox is ignored, even a broken one), and an
  `inbox` in a 1.1 or 1.0 document (rejected).

## Change-proposal and schema 1.3 files

These three files cover update, delete and review proposals along with schema 1.3:

- `proposal-changes-v1.json`: the format of `proposal-v1.json`. `input` is the exact plaintext; an `ok`
  case names the decoded `kind` (`transaction.update`, `transaction.delete` or `transaction.review`)
  and, with `canonical` true, a builder fed the decoded fields writes exactly `input`. A rejection
  names its `reason` and `code`. Reading the cases:
  - `valid-update-` cases cover each group, a new payee by name, split to unsplit and back, a type
    change among expense, income and refund, a cross-currency transfer's amounts and a `base` with
    text that breaks the text rules (`base` has no text rule). `valid-update-same-currency-transfer-amounts-without-account-group`
    is valid for a reader: the cross-group rules are the phone's when the account group is not in
    `changes`.
  - `change-` cases are `change_invalid`: an empty `changes`, a partial group, `base` members that
    are not those of `changes`, a non-null `base.payee_name`, a type change to or from `transfer`,
    and a no-op. `change-no-op-tags-reordered` pins that tags are compared as a set.
  - `unsupported-` cases and `malformed-unknown-kind-` cases pin `inbox.md` 6.1: an update, delete or
    review kind at another `v` is `unsupported` as soon as `kind` and `v` are read, even with a
    broken body (`unsupported-update-v2-with-a-broken-body`); any other unsupported pair checks the
    `transaction.create` top-level shape first, so an unknown kind with an extra top-level member or
    an update-shaped body is `malformed`, and one with the `transaction.create` shape is `unsupported`.
  - `order-` cases carry two faults, and the earlier reason of `inbox.md` 6.5 wins.
- `mirror-1.3.json`: like `mirror-1.2.json`, with `mirror_schema_minor` 3. Its other tables and its
  anchors are those of 1.2 byte for byte, so every case of `reports-v1.json` holds on it. The new table
  has five rows (three active, one dismissed, one with the reason `future_reason`, which the app does
  not have), and the `inbox` lists the four `accepts` entries and has a conflicted result, an applied
  deletion (`transaction_id` null) and an `invalid` result with `transaction_unavailable`.
- `mirror-rejections-1.3.json`: the format of `mirror-rejections-v1.json`, over a small 1.1 base with
  two review rows and a good `inbox`. The table cases have one defect each: a missing table, a wrong
  column set, a wrong `status`, an empty or 65-byte reason, a row for a transaction that is not shipped
  and a duplicate key. The last cases are the minor rule: a 1.3 document read by 1.2 and 1.1 readers (the
  table is ignored, even a broken one), a 1.2 document read by a 1.3 reader, a review table in a 1.2
  document (rejected) and a higher minor read by a 1.3 reader.

## Schema 1.5 files

- `mirror-1.5.json`: like `mirror-1.3.json`, with `mirror_schema_minor` 5. Its other tables, its anchors
  and its inbox are those of `mirror-1.3.json`. One reporting date moves the transaction of the only
  receipt to another month, so the report cases do not run on it. The receipt's lines cover a product
  with a common name, a product without one, a line without a product, two units and a line whose
  quantity is not known.
- `mirror-rejections-1.5.json`: the format of `mirror-rejections-v1.json`, over the small base of the 1.3
  cases with one receipt, a reporting date and the product tables. It covers the shape and the checks
  of the 1.4 and 1.5 tables, and the minor rule around 1.5.

## File-import vectors (`file-v1.json`)

- `file-v1.json` has `installation_id` (that of `keys.json`), `limits` (the largest file, the 24
  bytes a body adds, the smallest and largest body, and the longest name in Unicode scalar values),
  and three lists.
  - `bodies`: valid sealed files, one PDF and four CSV files. Each has the `item_id`, the
    `media_type`, the `size`, `plaintext_hex`, the fixed `key_hex` and `nonce_hex`, `aad_hex`
    (`LNWEB-FILE-AAD-v1 || item_id || installation_id`, the item ID as 36 ASCII bytes and the
    installation ID as 16 raw bytes), `ciphertext_hex` (the ciphertext and the 16-byte tag),
    `body_hex` (`LNWEBFV1` and the ciphertext), `body_sha256_hex`, and `proposal`, the exact
    `file.import` plaintext that carries them. A reader seals `plaintext_hex` with the key and the
    nonce and must get `body_hex`, decodes `proposal`, and opens `body_hex` with it. For a CSV file,
    `csv_reading` is how the phone reads it: `utf-8` when the file is well-formed UTF-8, otherwise
    `latin-1`. `csv_text` is the text of a Latin-1 reading (each byte is the character U+0000 to
    U+00FF of the same value). A UTF-8 reading is the file's own text; `valid-csv-utf-8-with-bom`
    keeps its byte order mark in the bytes, and what the CSV import does with it is the import's
    business. `valid-csv-whose-bytes-start-like-a-pdf` pins that a CSV has no content check, and
    `valid-one-byte-csv` the smallest body (25 bytes). `valid-pdf` is a real one-page PDF that a
    PDF reader opens.
  - `body_rejections`: each fails one check of `inbox.md` 7.3. A reader decodes `proposal`, opens
    `body_hex` for `item_id` (with `found` false, the server answered 404 and there is no body) and
    must fail with `expect.step` (1 to 6; `expect.check` is its name) and `expect.reason`
    (`file_missing` for check 1, `file_invalid` for the others). The case names start with the
    check's name. A body over the 16 MiB + 24-byte cap is not in the file (it would be 32 MiB of
    hex); the Go tests build it.
  - `proposal_cases`: the format of `proposal-changes-v1.json`, for `file.import`: valid proposals
    (with `kind` `file.import`) and rejections for `malformed`, `unsupported` and `text_invalid`,
    the only three reasons a file proposal can have, including their order. A name is counted in
    Unicode scalar values (`valid-name-255-scalars`, `text-name-256-scalars`).

## Withdrawal vectors (`withdraw-v1.json`)

- `cases`: the format of `proposal-changes-v1.json`, for `inbox.withdraw`. An `ok` case names the
  `kind` of the proposal inside, its exact text (`proposal`) and the list (`withdrawn`). With
  `canonical` true, a builder fed that text and that list writes exactly `input`. The `inside-` cases
  fail by the rules of the proposal inside, and `order-` pins that the list is checked before it.
- `deliveries`: what the phone does with the lists (`inbox.md` 8.2). `fetches` are the authentic items
  of one `GET /v1/inbox` after another, in the order of the answer, each with its sender and the list
  it carries (empty for a proposal without the wrapper). Nothing is decided in between. `expect` has
  one entry per fetch: the items the phone shows, and those it acknowledges and drops.

## Report cases (`reports-v1.json`)

Written by hand and not produced by the generator, which leaves the file alone. Every case runs
against `mirror-1.1.json` (built with `withMirrorCases` in `internal/cmd/vectorgen/mirror.go`). Two
extra cases at the end of the table pin the edited payee ("Old Bakery Name") and non-ASCII note
("Crème brûlée – anniversaire") rows.

```text
{ "description", "mirror", "mirror_without_receipt_tables", "cases": [ case, ... ] }
case = { "name", "file", "it", "report", "params", "ordered", "needs_receipt_tables", "derivation", "expected" }
```

- `name`: unique, lower-case words joined by `-`.
- `file`, `it`: the originating report test name and assertion title. Several cases can share one test.
- `report`: a name in `web/src/reports/registry.ts`.
- `params`: exactly the object that the test passes to `runReport` (an object, `{}` for none).
- `expected`: the result of `runReport(client, report, params)`, in the field names of
  `web/src/reports/run.ts` and the registry's row types. Integers are JSON integers (they fit in
  +/-(2^53-1)), absent values are `null`, rows are objects, a list is a JSON array.
- `derivation`: the arithmetic explanation for the expected values from the fixture rows.
- `needs_receipt_tables`: `true` for the reports that read `receipts`, `receipt_lines` or
  `receipt_product_memories` (`topProducts`, `productPriceHistory`). The other cases need none of
  them, so they also run against `mirror-1.0.json` with the same `expected`.

How a consumer compares: `expected` and the result must be exactly equal (same members, no extra
members, same integers, strings byte for byte, `null` for `null`). For a list, order matters when
`ordered` is `true` and the result is compared as a multiset (same rows, any order) when it is
`false`. `ordered` is `true` only where the case asserts an order; for a value that is not a
list it is `false` and has no meaning.

The mapping table lists every `expect(...)` of `prototype/reports/*.test.ts`. The last column holds
case names in backticks, or starts with `property:`, `helper:` or `view:`. `property` is an
assertion about a relation (a sweep over many windows, or a sum over a view's series) that is not a
value vector; it stays a browser test. `helper` is a test of a TypeScript function that is not a
report. `view` is a test of view code. The cases a row names hold the values behind it.
A `${...}` in a title is a template: the test is generated in a loop.


| File | `it` title | Assertion | Case or disposition |
|---|---|---|---|
| `ledger.test.ts` | returns the three accounts with their balances | rows equal the three balance rows | `account-balances-active` |
| `ledger.test.ts` | gives the same rows with includeArchived, because the fixture has no archived account | rows equal the same three rows | `account-balances-all` |
| `ledger.test.ts` | December 2025 on the current account: income, spending net of the refund | stats equal 270000 / 106466 / 106466 / 0 | `account-monthly-stats-current-2025-12` |
| `ledger.test.ts` | March 2025: the transfer counts as payment on the receiving account only | Savings stats: payment 50000, rest 0 | `account-monthly-stats-savings-2025-03` |
| `ledger.test.ts` | March 2025: the transfer counts as payment on the receiving account only | Current stats: 260000 / 109699 / 109699 / 0 | `account-monthly-stats-current-2025-03` |
| `ledger.test.ts` | a month with no activity, and an unknown account, are all zeros | current account, January 2023: zeros | `account-monthly-stats-quiet-month` |
| `ledger.test.ts` | a month with no activity, and an unknown account, are all zeros | unknown account: zeros | `account-monthly-stats-unknown-account` |
| `ledger.test.ts` | excludes opening balances: the opening month 2024-09 counts only real activity | Savings, September 2024: zeros | `account-monthly-stats-savings-2024-09-opening` |
| `ledger.test.ts` | EUR across the 2024 to 2025 boundary | points to 2025-01-12 equal the seven points | `net-worth-eur-2024-12-20-to-2025-01-12` |
| `ledger.test.ts` | EUR across the 2024 to 2025 boundary | endDate 2025-01-14: 8 points, the eighth is (2025-01-14, 1433773) | `net-worth-eur-2024-12-20-to-2025-01-14` |
| `ledger.test.ts` | EUR across the 2024 to 2025 boundary | endDate 2025-01-15: 8 points, the eighth is (2025-01-15, 1431553) | `net-worth-eur-2024-12-20-to-2025-01-15` |
| `ledger.test.ts` | RON separately: other currencies are excluded | points equal the three RON points | `net-worth-ron-2024-12-20-to-2025-01-12` |
| `ledger.test.ts` | starting on the opening day includes the opening balances; the last point equals the summed balances | point 0 is (2024-09-01, 925000); point 1 is (2024-09-02, 920000); 159 points; the 2025-03-10 point is 1735692; the last two points are 4964079 | `net-worth-eur-2024-09-01-to-2026-12-31` |
| `ledger.test.ts` | starting on the opening day includes the opening balances; the last point equals the summed balances | the last point equals the sum of the EUR accountBalances (4114079 + 850000) | `net-worth-eur-2024-09-01-to-2026-12-31`, `account-balances-all` (a relation between two reports; both values are in the cases, and browser tests also check the relation) |
| `categoryTransactions.test.ts` | each category's rows sum to its categoryActivity net, in every window and currency | rows sum to the category's netSpendingMinor (2 currencies, 6 windows, every category with activity) | property: a quantifier over about 50 category and window pairs; the relation is checked by browser tests. Concrete rows are in the other categoryTransactions cases, and the nets in the categoryActivity cases |
| `categoryTransactions.test.ts` | each category's rows sum to its categoryActivity net, in every window and currency | row count equals the category's transactionCount | property: same sweep as above |
| `categoryTransactions.test.ts` | each category's rows sum to its categoryActivity net, in every window and currency | rows are in (date, transaction id) order | property: same sweep as above (an ordering relation over the sweep) |
| `categoryTransactions.test.ts` | a refund is negative and keeps its note and payee | one row; date 2025-12-05; amount -8999; note "Returned unopened"; payee not null | `category-transactions-household-2025-12` |
| `categoryTransactions.test.ts` | a split transaction lists each category's leg amount and leg note | Groceries leg on 2026-01-18: amount 6400, note "Food" | `category-transactions-groceries-2026-01` |
| `categoryTransactions.test.ts` | a split transaction lists each category's leg amount and leg note | Household rows are [2026-01-18, 2350, "Cleaning supplies"] | `category-transactions-household-2026-01` |
| `categoryTransactions.test.ts` | a split without notes has no note, and a transaction without a payee has none | Household rows are [2026-09-12, 340, "Supermarket Alfa", null] | `category-transactions-household-2026-09` |
| `categoryTransactions.test.ts` | transactionMonths: newest first, per currency | EUR: 26 months, first "2026-10", last "2024-09" | `transaction-months-eur` |
| `categoryTransactions.test.ts` | transactionMonths: newest first, per currency | RON: first "2026-10", includes "2025-12" | `transaction-months-ron` |
| `categoryTransactions.test.ts` | transactionMonths: newest first, per currency | USD: no months | `transaction-months-usd` |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | data is not null | `transaction-date-bounds-eur` (the loader returns null only when the currency has no transactions) |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | months, income, spending and net each have 26 entries | `transaction-months-eur` (26 months; the arrays are aligned with them by view code) |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | incomeTotalMinor is 6935000 | `income-total-eur-whole` |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | spendingTotalMinor is 2895921 | `spending-total-eur-whole` |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | netTotalMinor is 4039079 | `income-total-eur-whole`, `spending-total-eur-whole` (6935000 - 2895921; subtraction in view code) |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | the income, spending and net series sum to 6935000, 2895921 and 4039079 | property: the monthly series come from the client fold of trendLedgerActivity, which is view code; the totals are in the cases above and the month by month fold against the reports is checked by the trend cross-check cases (category-activity-eur-2025-11, 2025-12, 2026-01 and the income totals). Browser tests check the whole-range sums |
| `incomeSpending.test.ts` | EUR: the plotted monthly series sum to incomeTotal and spendingTotal | each month's net is that month's income minus its spending | property: arithmetic of the view over its own series, no report involved |
| `incomeSpending.test.ts` | RON: totals, and a negative net | data is not null | `transaction-date-bounds-ron` |
| `incomeSpending.test.ts` | RON: totals, and a negative net | incomeTotalMinor is 572803 | `income-total-ron-whole` |
| `incomeSpending.test.ts` | RON: totals, and a negative net | spendingTotalMinor is 621055 | `spending-total-ron-whole` |
| `incomeSpending.test.ts` | RON: totals, and a negative net | netTotalMinor is -48252 | `income-total-ron-whole`, `spending-total-ron-whole` (572803 - 621055; subtraction in view code) |
| `incomeSpending.test.ts` | RON: totals, and a negative net | the income and spending series sum to 572803 and 621055 | property: same reason as the EUR series sums |
| `incomeSpending.test.ts` | no data for a currency gives null | the loader returns null for USD | `transaction-date-bounds-usd` (the loader returns null when the bounds are null) |
| `moneyFlow.test.ts` | ${currency}: in-flow equals out-flow, and the totals equal incomeTotal and spendingTotal, in every month of ${year} | per month: flow totals equal incomeTotal and spendingTotal; category nets sum to them; refunds and reversals equal the negative nets; in-flow equals out-flow; Not spent minus From savings equals income minus spending; at most one of them is non-zero (6 tests: EUR and RON, 2024 to 2026) | property: a sweep over every month of a currency, with relations between view outputs; checked by browser tests |
| `moneyFlow.test.ts` | ${currency}: in-flow equals out-flow, and the totals equal incomeTotal and spendingTotal, over the whole range | the same relations over the whole range (2 tests) | property: same reason as the monthly sweep. The whole-range totals themselves are in income-total-eur-whole, spending-total-eur-whole, income-total-ron-whole and spending-total-ron-whole |
| `moneyFlow.test.ts` | ${currency}: Categories and Money flow colour categories in the Spending view's series order | colourOrder of the Categories and Money flow loaders equals the Spending view's series order, non-empty (2 tests) | view: view code that orders by category id, the order of trendCategoryMetadata (trend-category-metadata-eur); the equality of three view outputs is checked by browser tests |
| `moneyFlow.test.ts` | EUR September 2026: Salary 280,000 flows to 112,655 of spending and 167,345 not spent | income is [["Salary", 280000]] | `trend-ledger-activity-eur-2026-09`, `trend-category-metadata-eur`, `income-total-eur-2026-09` (the rows are the fold input; the name comes from the metadata) |
| `moneyFlow.test.ts` | EUR September 2026: Salary 280,000 flows to 112,655 of spending and 167,345 not spent | spendingTotalMinor is 112655 | `spending-total-eur-2026-09` |
| `moneyFlow.test.ts` | EUR September 2026: Salary 280,000 flows to 112,655 of spending and 167,345 not spent | notSpentMinor is 167345; shortfallMinor is 0 | `income-total-eur-2026-09`, `spending-total-eur-2026-09` (280000 - 112655 = 167345; the choice of sink is view code) |
| `moneyFlow.test.ts` | EUR December 2025: the refund-only category is a source, so Not spent is income minus net spending | spendingTotalMinor is 106466 | `spending-total-eur-2025-12` |
| `moneyFlow.test.ts` | EUR December 2025: the refund-only category is a source, so Not spent is income minus net spending | refundsMinor is 8999 | `category-activity-eur-2025-12` (the Household row is -8999; refunds are the negative nets, view code) |
| `moneyFlow.test.ts` | EUR December 2025: the refund-only category is a source, so Not spent is income minus net spending | notSpentMinor is 270000 - 106466 | `income-total-eur-2025-12`, `spending-total-eur-2025-12` |
| `moneyFlow.test.ts` | EUR December 2025: the refund-only category is a source, so Not spent is income minus net spending | Household spending net is -8999 | `category-activity-eur-2025-12` |
| `moneyFlow.test.ts` | RON September 2026 has spending and no income: the whole spending comes from savings | income has no entry | `income-total-ron-2026-09`, `trend-ledger-activity-ron-2026-09` |
| `moneyFlow.test.ts` | RON September 2026 has spending and no income: the whole spending comes from savings | shortfallMinor is 37044; notSpentMinor is 0 | `spending-total-ron-2026-09`, `income-total-ron-2026-09` (0 - 37044; the choice of source is view code) |
| `moneyFlow.test.ts` | RON whole range: income 572,803 falls short of spending 621,055 by 48,252; August 2026 is a surplus | incomeTotalMinor 572803; spendingTotalMinor 621055 | `income-total-ron-whole`, `spending-total-ron-whole` |
| `moneyFlow.test.ts` | RON whole range: income 572,803 falls short of spending 621,055 by 48,252; August 2026 is a surplus | shortfallMinor is 48252 | `income-total-ron-whole`, `spending-total-ron-whole` (621055 - 572803) |
| `moneyFlow.test.ts` | RON whole range: income 572,803 falls short of spending 621,055 by 48,252; August 2026 is a surplus | August 2026: notSpentMinor is 67598 - 20905 | `income-total-ron-2026-08`, `spending-total-ron-2026-08` |
| `moneyFlow.test.ts` | no data gives null | USD for the whole range gives null | `income-total-usd-whole`, `spending-total-usd-whole` (both 0; the view returns null when there are no category rows) |
| `moneyFlow.test.ts` | no data gives null | EUR January 2023 gives null | `income-total-eur-2023-01`, `spending-total-eur-2023-01`, `category-activity-eur-2023-01` |
| `products.test.ts` | the receipt's month lists the three products, largest net first, summing to linesTotalMinor | labels, normalized keys, total nets 450 / 340 / 320, line counts 1 / 1 / 1, last seen 2026-09-12; the nets sum to 1110 | `top-products-eur-2026-09` |
| `products.test.ts` | limit cuts the list; the loader counts every product and sums every line | limit 1 gives only "whole grain bread" | `top-products-eur-2026-09-limit-1` |
| `products.test.ts` | limit cuts the list; the loader counts every product and sums every line | loadProducts: 3 products, total 1110 | `top-products-eur-2026-09` (3 rows summing to 1110; the loader requests every row, view code) |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | October 2026: no rows | `top-products-eur-2026-10` |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | RON September 2026: no rows | `top-products-ron-2026-09` |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | all-time window: 3 rows | `top-products-eur-whole` |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | [09-12, 09-13): 3 rows | `top-products-eur-2026-09-12` |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | [09-01, 09-12): no rows | `top-products-eur-2026-09-01-to-09-12` |
| `products.test.ts` | a window without the receipt date, an other-currency window and the all-time window | loadProducts for RON is null | `top-products-ron-2026-09` (no rows; the loader maps that to null) |
| `products.test.ts` | price history of bio milk is one point: net 320 on 2026-09-12 | one row; date 2026-09-12; net 320; gross 320; discount 0 | `price-history-eur-bio-milk` |
| `products.test.ts` | price history of bio milk is one point: net 320 on 2026-09-12 | bread: [[500, 50, 450]] | `price-history-eur-whole-grain-bread` |
| `products.test.ts` | price history of bio milk is one point: net 320 on 2026-09-12 | RON bio milk: no rows | `price-history-ron-bio-milk` |
| `products.test.ts` | price history of bio milk is one point: net 320 on 2026-09-12 | unknown product: no rows | `price-history-eur-unknown-product` |
| `reporting.test.ts` | December 2025: the refund reduces its category | name, net and count of each row, in order | `category-activity-eur-2025-12` |
| `reporting.test.ts` | maps system role, archived flag, icon and tint of a row | the Groceries row with every field | `category-activity-eur-2025-12` |
| `reporting.test.ts` | January 2026: the split transaction counts once in each of its categories | name, net and count of each row, in order | `category-activity-eur-2026-01` |
| `reporting.test.ts` | September 2026: the receipt's split | name, net and count of each row, in order | `category-activity-eur-2026-09` |
| `reporting.test.ts` | RON is separate: December 2025 has one RON grocery expense | one row: Groceries, RON, 19284, 1 | `category-activity-ron-2025-12` |
| `reporting.test.ts` | a month with no activity gives no rows | no rows | `category-activity-eur-2023-01` |
| `reporting.test.ts` | spendingTotal equals the sum of the category rows, and the refund lowers it by its amount | total is 115465 - 8999 and 106466 | `spending-total-eur-2025-12` |
| `reporting.test.ts` | spendingTotal equals the sum of the category rows, and the refund lowers it by its amount | the category rows sum to 106466 | `category-activity-eur-2025-12`, `spending-total-eur-2025-12` (87500 + 19054 + 5000 + 3911 - 8999 = 106466; both values are in the cases) |
| `reporting.test.ts` | with splits, the total still equals the transactions' amounts | January 2026 total is 118995 | `spending-total-eur-2026-01` |
| `reporting.test.ts` | incomeTotal | December 2025 270000 | `income-total-eur-2025-12` |
| `reporting.test.ts` | incomeTotal | January 2026 270000 | `income-total-eur-2026-01` |
| `reporting.test.ts` | incomeTotal | September 2026 280000 | `income-total-eur-2026-09` |
| `reporting.test.ts` | opening balances never count as income | income for September 2024 is 260000 | `income-total-eur-2024-09` |
| `reporting.test.ts` | opening balances never count as income | spending for September 2024 is 112313 | `spending-total-eur-2024-09` |
| `reporting.test.ts` | the transfer never counts as spending or income | spending for March 2025 is 109699 | `spending-total-eur-2025-03` |
| `reporting.test.ts` | the transfer never counts as spending or income | income for March 2025 is 260000 | `income-total-eur-2025-03` |
| `reporting.test.ts` | an empty window gives 0 | spendingTotal is 0 | `spending-total-eur-2023-01` |
| `reporting.test.ts` | an empty window gives 0 | incomeTotal is 0 | `income-total-eur-2023-01` |
| `reporting.test.ts` | an empty window gives 0 | monthlyNetSpending is [] | `monthly-net-spending-eur-2023-01` |
| `reporting.test.ts` | 12 months across the 2025 to 2026 boundary, summing to spendingTotal | the twelve month rows | `monthly-net-spending-eur-2025-07-to-2026-07` |
| `reporting.test.ts` | 12 months across the 2025 to 2026 boundary, summing to spendingTotal | spendingTotal over the same window is 1342957 | `spending-total-eur-2025-07-to-2026-07` |
| `reports.test.ts` | finds fractions at any depth and ignores integers and bigints | fractionalPaths on three inputs (3 expects) | helper: tests the TypeScript helper fractionalPaths, which is not a report; it stays a TypeScript test |
| `reports.test.ts` | has at least one report | the registry has at least one name | property: about the TypeScript registry, not report output; it stays a TypeScript test |
| `reports.test.ts` | ${name} has sample params and returns no fractional number | each registered report has sampleParams and its result on the fixture has no fractional number (one test per report) | property: runs every report with its sample params; no value is asserted. The sample params of every report are also listed in registry.ts and checked by browser tests |
| `reports.test.ts` | has equal debit and credit per currency | at least one row; EUR is present; debit equals credit in each row | `ledger-integrity` |
| `spending.test.ts` | month helpers | monthRange and nextMonthStart examples (5 expects) | helper: tests the TypeScript helpers of spendingData.ts, which are not reports; they stay a TypeScript test |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | data is not null | `transaction-date-bounds-eur` |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | 26 months; first "2024-09"; last "2026-10" | `transaction-months-eur`, `transaction-date-bounds-eur` |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | totalMinor is 2895921 | `spending-total-eur-whole` |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | the plotted values sum to 2895921 | property: the series come from the client fold of trendLedgerActivity (view code), checked by browser tests |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | every series has 26 values | view: shape of the view model |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | Household is -8999 in 2025-12 and 8999 in 2025-11 | `trend-ledger-activity-eur-2025-11-to-2026-01` (the credit of 8999 in 2025-12 and the debit of 8999 in 2025-11 are rows of the case; the per-month placement is view code) |
| `spending.test.ts` | EUR: 26 months, the plotted series sum to spendingTotal, the refund month is negative | no series named Salary | view: the view keeps only expense categories (kind from trendCategoryMetadata) |
| `spending.test.ts` | RON: the plotted series sum to spendingTotal, quiet months are 0 | totalMinor is 621055 | `spending-total-ron-whole` |
| `spending.test.ts` | RON: the plotted series sum to spendingTotal, quiet months are 0 | the plotted values sum to 621055 | property: same reason as the EUR series sum |
| `spending.test.ts` | RON: the plotted series sum to spendingTotal, quiet months are 0 | months[0] is "2024-09" | `transaction-date-bounds-ron` |
| `spending.test.ts` | RON: the plotted series sum to spendingTotal, quiet months are 0 | data is not null | `transaction-date-bounds-ron` |
| `spending.test.ts` | no data for a currency gives null | the loader returns null for USD | `transaction-date-bounds-usd` |
| `trend.test.ts` | EUR: 2024, because the first expense is 2024-09-02 | through 2026-10-31 gives "2024" | `trend-earliest-year-eur-2026-10-31` |
| `trend.test.ts` | EUR: 2024, because the first expense is 2024-09-02 | through 2024-08-31 gives null | `trend-earliest-year-eur-2024-08-31` |
| `trend.test.ts` | EUR: 2024, because the first expense is 2024-09-02 | through 2024-09-01 gives null | `trend-earliest-year-eur-2024-09-01` |
| `trend.test.ts` | EUR: 2024, because the first expense is 2024-09-02 | through 2024-09-02 gives "2024" | `trend-earliest-year-eur-2024-09-02` |
| `trend.test.ts` | RON: first RON expense or income is 2024-09-14 | through 2024-09-13 gives null | `trend-earliest-year-ron-2024-09-13` |
| `trend.test.ts` | RON: first RON expense or income is 2024-09-14 | through 2024-09-14 gives "2024" | `trend-earliest-year-ron-2024-09-14` |
| `trend.test.ts` | RON: first RON expense or income is 2024-09-14 | through 2026-10-31 gives "2024" | `trend-earliest-year-ron-2026-10-31` |
| `trend.test.ts` | lists the 8 categories in id order, none archived | id prefix, name and kind of the 8 rows, in order | `trend-category-metadata-eur` |
| `trend.test.ts` | lists the 8 categories in id order, none archived | no row is archived; the system roles of the first and last rows; the Groceries row with every field | `trend-category-metadata-eur` |
| `trend.test.ts` | returns one row per category entry | 23 rows; 8, 7 and 8 rows in 2025-11, 2025-12 and 2026-01 | `trend-ledger-activity-eur-2025-11-to-2026-01` |
| `trend.test.ts` | returns one row per category entry | the months are in ascending order | property: an ordering of the result; the case compares the rows as a multiset, and browser tests check the ordering |
| `trend.test.ts` | shows the refund as a credit on its expense category | the only credit on an expense category is the Household refund of 8999 in 2025-12 | `trend-ledger-activity-eur-2025-11-to-2026-01` |
| `trend.test.ts` | shows split legs as separate rows | the January Household debit rows are the one row of 2350; the Groceries debits include 6400 | `trend-ledger-activity-eur-2025-11-to-2026-01` |
| `trend.test.ts` | folds to the expected per-category monthly nets | the 19 folded (month, category, net) lines | `trend-ledger-activity-eur-2025-11-to-2026-01` (the nets are listed in its derivation; the fold itself, foldTrendActivity, is client code with its own TypeScript test) |
| `trend.test.ts` | cross-check: the folded totals equal categoryActivity and incomeTotal for each month | per month, the folded expense nets equal categoryActivity and the folded income equals incomeTotal (3 months) | `category-activity-eur-2025-11`, `category-activity-eur-2025-12`, `category-activity-eur-2026-01`, `income-total-eur-2025-11`, `income-total-eur-2025-12`, `income-total-eur-2026-01`, `trend-ledger-activity-eur-2025-11-to-2026-01` (the values; the relation fold equals report is client code, also checked in browser tests) |

### Additional mirror fixture cases

| File | `it` title | Assertion | Case or disposition |
|---|---|---|---|
| `internal/cmd/vectorgen/mirror.go` | withMirrorCases | Dining out, September 2024: the repointed expense shows the payee "Old Bakery Name" | `category-transactions-dining-out-2024-09` |
| `internal/cmd/vectorgen/mirror.go` | withMirrorCases | Groceries, September 2024: the noted expense carries the non-ASCII note | `category-transactions-groceries-2024-09` |

## Payee and year-over-year report cases (`reports-payees-v1.json`)

Hand-written cases for the payee and year-over-year reports. The generator leaves this file alone.
No case reads a receipt or review table, so every case holds on `mirror-1.0.json`,
`mirror-1.1.json`, `mirror-1.2.json` and `mirror-1.3.json`.

```text
{ "description", "mirror", "cases": [ case, ... ] }
case = { "name", "report", "params", "ordered", "derivation", "expected" }
```

- `mirror`: `"mirror-1.1.json"`.
- `name`: unique, lower-case words joined by `-`, starting with the report name in kebab-case.
- `report`: one of the nine payee and year-over-year reports below.
- `params`: the object passed to `runReport`. For computed reports that depend on the current month
  (`payeeHistory` and `yearOverYear`), `today` is an explicit `YYYY-MM-DD` local date parameter;
  reports never read the clock, and Swift evaluates `today` in `.gmt` so both sides do pure
  calendar arithmetic on strings.
- `ordered`: whether list order matters for `expected` (when `expected` is a JSON array; `false`
  for non-array values).
- `derivation`: the arithmetic from the fixture's rows so each value can be checked by hand.
- `expected`: the exact result, compared as in `reports-v1.json`.

| Report | Kind | Swift counterpart |
|---|---|---|
| `payeeActivity` | SQL port | `LedgerReportingQueries.payeeActivity` |
| `withoutPayeeNetSpending` | SQL port | `LedgerReportingQueries.withoutPayeeNetSpending` |
| `payeeMonthlyActivity` | SQL port | `LedgerReportingQueries.payeeMonthlyActivity` |
| `firstSpendingRecordDate` | SQL port | `LedgerReportingQueries.firstSpendingRecordDate` |
| `yearOverYearCategoryActivity` | SQL port | `LedgerReportingQueries.yearOverYearCategoryActivity` |
| `payeeSpending` | computed port | `PayeeSpendingReadService.allPayees` (`spendingRows`, `withoutPayeeNetSpending`, `spendingTotal`) |
| `payeeHistory` | computed port | `PayeeSpendingReadService.payeeHistory` |
| `yearOverYear` | computed port | `ReportsYearOverYearReadService.snapshot` |
| `payeeTransactions` | ln-web's own | None (not mapped in Swift, like `categoryTransactions`) |

## Rebuilding

```text
go run ./internal/cmd/vectorgen
```

The generator is deterministic. CI runs it and fails on a diff. Review and commit the JSON diff
together with any versioned specification change.

## Who consumes what (Go)

- `internal/webpair`: `claim-v1.json`, `pair-v1.json`.
- `internal/mirrorenv`: `keys.json`, `hpke-v1.json` (opened with `crypto/hpke`), `envelope-v1.json`.
- `internal/mirrorschema`: `mirror-1.0.json`, `mirror-1.1.json`, `mirror-1.2.json`, `mirror-1.3.json`, `mirror-rejections-v1.json`, `mirror-rejections-1.2.json`, `mirror-rejections-1.3.json`, `mirror-1.5.json`, `mirror-rejections-1.5.json`.
- `internal/inboxenv`: `inbox-v1.json` (all seven steps, with `internal/proposal` for step 7; and the server's steps 1 to 5), with `keys.json`.
- `internal/proposal`: `proposal-v1.json`, `proposal-changes-v1.json`, `currency-exponents-v1.json`, and the `proposal_cases` of `file-v1.json`.
- `internal/fileblob`: the `bodies` and `body_rejections` of `file-v1.json`, with `internal/proposal` to decode each `proposal`.
- `internal/httpx`: `api-errors-v1.json` (codes, example bodies and reasons).
- `spec`: `api-errors-v1.json` against `api.md` and `inbox.md`; the SHA-256 pin of the frozen vector files; `reports-v1.json` (its shape, the report names against `web/src/reports/registry.ts`, and the mapping table below); `reports-payees-v1.json` (its shape).

These tests read the files themselves and never call the generator. A separate test in
`internal/cmd/vectorgen` checks that the generator reproduces the committed files byte for byte.
