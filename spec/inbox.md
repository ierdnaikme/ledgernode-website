# Inbox v1: transactions proposed from the website

> **Status: frozen.** Inbox specification version 1. Row keys are 1 to 128 bytes (parts 2 and 6).

This document defines how a paired browser proposes transactions, changes, deletions, review
answers and file imports to the phone, and how the phone reports what it did. It covers the item
format, each proposal kind, currency exponents, the phone's ledger checks and the delivery rules.
The routes are in [`api.md`](api.md), the results that travel back are in [`mirror.md`](mirror.md)
(schema 1.2 and above), and the browser's own copy of an entry is in [`web-pair.md`](web-pair.md),
part 3. [`conventions.md`](conventions.md) defines the encodings and lists every domain string.

Five proposal kinds travel inside the same inbox item (part 1): creating a new transaction (part 2),
updating, deleting or dismissing review reasons on an existing transaction (part 6), and importing a
bank statement PDF or CSV file (part 7). For file imports, the file itself travels beside the item
as an encrypted file body that the server stores without reading. A sixth kind, `inbox.withdraw`,
wraps one of the five and also names items that the browser took back (part 8).

An inbox item is addressed to one phone, signed by one browser, and readable by that phone only.
The server relays it and reads nothing inside. Nothing in an item changes the ledger by itself:
the phone shows every item to the owner, and applies only what the owner chooses.

Any incompatible change needs a new magic, a new `v` and new `protocol` and domain strings. A reader
MUST reject an unknown `v` or `protocol`. There is no negotiation.

## 1. Inbox item v1

```text
item = ASCII("LNWEBIV1")                    8 bytes
    || uint32_be(H) || header               1 <= H <= 2048
    || uint32_be(C) || ciphertext           18 <= C <= 8208   (proposal 2..8192 bytes + 16)
    || signature                            64 bytes
```

The total length MUST be exactly `8 + 4 + H + 4 + C + 64`. A reader does checked arithmetic before
it slices, as in [`envelope.md`](envelope.md), section 2. The largest possible item is 10,336
bytes.

### 1.1 Header

The header is canonical JSON, with the same rules as the mirror envelope's header
([`envelope.md`](envelope.md), section 3): members in ASCII order, no whitespace, minimal integers,
no escapes. Producers build it by hand. Verifiers parse it, re-encode it and compare the bytes. The
two-phase step 2 of the envelope (parse with the last duplicate winning, then check the member set,
types and formats; then re-encode and compare) applies here unchanged.

| Member | Value |
|---|---|
| `browser_device_id` | UUID of the sending browser |
| `browser_signing_key_id` | 32 bytes, the SHA-256 of the browser's signing public key, written as 43 characters of base64url |
| `created_at_ms` | integer, from 0: when the browser made the item |
| `enc` | 65 bytes, the HPKE encapsulated key, written as 87 characters of base64url |
| `installation_id` | UUID |
| `item_id` | UUID, minted by the browser |
| `phone_inbox_key_id` | 32 bytes, the SHA-256 of the phone's inbox public key, written as 43 characters of base64url |
| `protocol` | 1 to 32 bytes of `[a-z0-9-]`; version 1 supports only `"ln-web-inbox"` |
| `v` | integer, at least 1; version 1 supports only `1` |

The `item_id` is a protocol UUID: lowercase, hyphenated, version 4. A reader checks the text format
and does not check the version nibble ([`conventions.md`](conventions.md), section 4).
`created_at_ms` is not compared with any clock. Step 2 checks only the format of `v` and
`protocol`, and step 3 checks their values, as in the envelope.

### 1.2 Encryption

RFC 9180 base mode with the same suite as the envelope (KEM `0x0010`, KDF `0x0001`, AEAD `0x0002`),
one message (sequence 0):

- the recipient is the phone's inbox key;
- `info = ASCII("LNWEB-INBOX-v1")`;
- `aad = ASCII("LNWEB-INBOX-AAD-v1") || uint32_be(H) || header`;
- the plaintext is the proposal JSON (part 2) in UTF-8, with no compression and no byte order
  mark. It is 2 to 8192 bytes.

The sender sets up the HPKE context first, writes `enc` into the header, and then seals with the
header in the AAD. `ciphertext` is the sealed proposal followed by the 16-byte tag.

### 1.3 Signature

ECDSA P-256 with SHA-256, written as raw `r || s`, 32 bytes each, big-endian, over:

```text
ASCII("LNWEB-INBOX-SIG-v1") || item[8 : len(item) - 64]
```

That covers both length prefixes, the header and the ciphertext exactly as they appear. A verifier
accepts any valid signature, high-S or low-S, and MUST reject an `r` or `s` that is zero or not
below the group order. The key is the browser's signing public key.

### 1.4 Validation order

The first failure wins, and its code is part of the contract.

1. `item.malformed`: too short, wrong magic, `H` or `C` out of range, or wrong total length.
2. `header.malformed`: not ASCII, not a JSON object, wrong member set, a wrong type, or a wrong
   value format. Then `header.not_canonical`: the re-encoding differs from the received bytes.
3. `header.unsupported`: `v` or `protocol` is not a supported value.
4. `header.wrong_installation`: `installation_id` is not the reader's installation.
   `header.wrong_phone_key`: `phone_inbox_key_id` is not the SHA-256 of the pinned inbox public
   key. `header.unknown_browser`, which differs for the two readers:
   - **the server:** `browser_device_id` is not the authenticated device, or
     `browser_signing_key_id` is not the SHA-256 of that device's registered signing key;
   - **the phone:** `browser_device_id` is not a browser the phone paired, or
     `browser_signing_key_id` is not the SHA-256 of that browser's signing key.
5. `signature.invalid`: the signature does not verify under that browser's signing key.
6. `content.open_failed`: HPKE fails.
7. `proposal.malformed` and `proposal.unsupported`, then the structural reasons, all defined in
   part 2.

The server runs steps 1 to 5. It reads nothing inside the ciphertext. The phone runs all seven, then
the ledger checks of part 4. The vectors pin every code above, and say which ones the server's
steps catch.

## 2. Proposal content v1

The plaintext of an item is one JSON object:

```json
{
  "kind": "transaction.create",
  "transaction": {
    "account_id": "…", "amount_minor": 1250, "category_id": "…", "currency": "EUR",
    "note": null, "payee_id": null, "payee_name": "Corner Café", "split_legs": [],
    "tag_ids": [], "to_account_id": null, "to_amount_minor": null, "to_currency": null,
    "transaction_date": "2026-11-09", "type": "expense"
  },
  "v": 1
}
```

### 2.1 Shape

- The top level has exactly `kind`, `transaction` and `v`. `transaction` has exactly the fourteen
  members above, and each split leg has exactly `amount_minor`, `category_id` and `note`. Member
  order and whitespace are free. Nullable members are the ones the table in 2.3 allows to be
  `null`.
- Go and Swift MUST reject duplicate members, unknown members, missing members and trailing data.
  The browser builds the JSON itself and checks the member set of what it reads back
  ([`conventions.md`](conventions.md), section 1).
- Integers follow [`conventions.md`](conventions.md), section 2. Text is a JSON string. A string whose
  escapes decode to an unpaired surrogate (a \uD800 to \uDBFF not followed by a \uDC00 to \uDFFF escape, or a
  \uDC00 to \uDFFF not preceded by a \uD800 to \uDBFF escape) is `proposal.malformed`: Go, the browser
  and Swift would otherwise read it as three different texts. A valid pair is one character.
- **`kind` and `v`:** Supported v1 pairs are `("transaction.create", 1)` (part 2),
  `("transaction.update", 1)`, `("transaction.delete", 1)`, `("transaction.review", 1)` (part 6),
  `("file.import", 1)` (part 7) and `("inbox.withdraw", 1)` (part 8). Any other pair whose shape is valid is `proposal.unsupported`,
  and the phone records the item as `invalid` with the reason `unsupported`. Step 7 reads `kind`
  and `v` first, whatever the kind; parts 6.1, 7.1 and 8.1 define which pairs are `unsupported`
  before any shape check. `kind` is 1 to 64 bytes of `[a-z0-9.]`, and `v` is an integer of at least
  1; a `kind` or `v` outside those formats is `proposal.malformed`. An unsupported pair is reported
  before the contents of `transaction` are looked at, beyond its being an object.
- **Row keys** (`account_id`, `category_id`, `payee_id`, `to_account_id`, the leg categories and the
  tag IDs) are mirror row-key text as [`mirror.md`](mirror.md) defines it: 1 to 128 bytes of printable
  ASCII (0x20 to 0x7E). They are copied from the mirror. The proposal does not lowercase or parse
  them.
- **`type`** is one of `expense`, `income`, `transfer` and `refund`. Any other string is
  `proposal.malformed`.

### 2.2 Fields

| Member | Meaning |
|---|---|
| `type` | `expense`, `income`, `transfer` or `refund` |
| `transaction_date` | `YYYY-MM-DD`, a valid Gregorian date with a year from 0001 to 9999 |
| `amount_minor` | safe integer (at most 2^53 - 1), at least 1, in the minor unit of `currency` |
| `currency` | three uppercase ASCII letters: the currency of `account_id`'s account |
| `account_id` | the source account (the account the money leaves or arrives in) |
| `category_id` | the category, or `null` when `split_legs` holds the split, or for a transfer |
| `split_legs` | `[]`, or 2 to 20 legs `{amount_minor, category_id, note}` |
| `payee_id` | an existing payee, or `null` |
| `payee_name` | a new payee's name, or `null` |
| `note` | text, or `null` |
| `tag_ids` | 0 to 20 unique row keys |
| `to_account_id`, `to_amount_minor`, `to_currency` | the destination of a transfer, otherwise all `null` |

### 2.3 Per type

| `type` | Required | Must be null or empty |
|---|---|---|
| `expense`, `income` | exactly one of `category_id` and `split_legs` | the `to_*` members |
| `refund` | `category_id` | `split_legs`, the `to_*` members |
| `transfer` | `to_account_id` (not `account_id`), `to_amount_minor`, `to_currency` | `category_id`, `split_legs`, `payee_id`, `payee_name` |

- **Payee:** at most one of `payee_id` and `payee_name` is non-null. Neither is allowed (the save
  path then adds `missing_payee`, part 4).
- **Amounts:** every amount is a safe integer ([`conventions.md`](conventions.md), section 2); one
  outside the range is `malformed`. `amount_minor` and `to_amount_minor` are at least 1. Leg amounts are
  positive, and their sum is exactly `amount_minor`. Leg categories are distinct from each other.
  When `to_currency` equals `currency`, `to_amount_minor` equals `amount_minor`. A proposal does not
  carry the accounts' currencies, so this is the only same-currency case a reader can check
  (part 4 checks the currencies against the accounts). A transfer whose two currency codes differ
  carries both amounts as the owner typed them. The phone does not check an exchange rate.
- **Text:** `payee_name` and `note` (including leg notes), when non-null, are NFC, contain no C0
  control (U+0000 to U+001F), no DEL or C1 control (U+007F to U+009F), and no bidi embedding,
  override or isolate (U+202A to U+202E, U+2066 to U+2069). They are not empty and not blank (made
  only of characters Unicode calls White_Space). The save path trims the text it stores, and the
  phone's review shows the trimmed text. `payee_name` is at most 200 Unicode scalar values
  (`PayeeStore.maximumLength` counts characters; counting scalars is the stricter and portable
  reading). `note` and each leg note are at most 400 Unicode scalar values. The Swift save path sets
  no note limit of its own, so 400 is this document's number, chosen to match the statement
  import's note limit (`StatementNoteBuilder.maximumNoteScalars`). The phone then applies the full
  text policy of part 4.
- **Tags:** `tag_ids` holds 0 to 20 unique keys. A transfer may carry tags.

### 2.4 Structural reasons and their order

A reader reports the first failure of this list. The code is `proposal.` followed by the reason;
the reason alone is what the phone stores and the mirror carries (part 4). The reasons are shared
by Go, the browser and Swift, and `proposal-v1.json` pins them.

| Order | Reason | When |
|---|---|---|
| 1 | `malformed` | not UTF-8 JSON, not an object, trailing data, a duplicate member, a missing or extra member at any level, a wrong JSON type, an unpaired surrogate escape in a string, an integer outside the safe range, a `type` or `kind` outside its format, a row key or currency outside its format, a payee with both `payee_id` and `payee_name`, a `tag_ids` that is too long or holds a duplicate |
| 2 | `unsupported` | a well-formed `kind` and `v` other than `("transaction.create", 1)` |
| 3 | `amount_invalid` | `amount_minor`, a non-null `to_amount_minor` or a leg amount that is a safe integer below 1 (an integer outside the safe range is `malformed`) |
| 4 | `split_invalid` | the combination of `category_id` and `split_legs` does not fit the type (neither or both for an expense or income, a missing category or any legs for a refund), fewer than 2 or more than 20 legs, legs that do not sum to `amount_minor`, or repeated leg categories |
| 5 | `transfer_invalid` | a transfer with a missing `to_*` member, a `to_account_id` equal to `account_id`, a non-null `category_id`, leg or payee member, a transfer whose `to_currency` equals `currency` but whose two amounts differ, or a non-transfer with a `to_*` member |
| 6 | `text_invalid` | a `payee_name` or `note` that fails the text rules of 2.3 |
| 7 | `date_invalid` | a `transaction_date` that is not `YYYY-MM-DD` or not a Gregorian date |

Step 1 checks the format of every member before any later reason. A `transaction_date` that is not a
string is `malformed`, and a string that is not a valid date is `date_invalid`.

For update, delete, review and file-import proposals, `change_invalid` sits between `unsupported`
and `amount_invalid` (part 6.5 and part 7.1). For `transaction.create` the order above is unchanged
because it never produces `change_invalid`.

## 3. Currency exponents

An amount travels as integer minor units, so a browser and a phone that disagree on a currency's
exponent would be off by a factor of 10 or 100. The table is the app's own
(`LocalSetupMoneyFormatter`, ported to `web/src/i18n/format.ts`), not Intl's CLDR digits:

| Exponent | Currencies |
|---|---|
| 0 | `BIF`, `CLP`, `DJF`, `GNF`, `ISK`, `JPY`, `KMF`, `KRW`, `PYG`, `RWF`, `UGX`, `UYI`, `VND`, `VUV`, `XAF`, `XOF`, `XPF` |
| 3 | `BHD`, `IQD`, `JOD`, `KWD`, `LYD`, `OMR`, `TND` |
| 4 | `CLF` |
| 2 | every other three-letter code |

`currency-exponents-v1.json` lists every special code plus `EUR`, `USD`, `GBP`, `RON` and `CHF`, and
all three implementations pass it. The phone does not check an amount against the exponent: the
browser converts what the owner typed, and the amount is already in minor units.

## 4. Ledger checks and results

The phone checks each structurally valid proposal against its own ledger. These checks are not
vector-tested across languages. The phone is the authority, and the browser's form applies the same
rules to the mirror so that honest entries pass.

| Reason | When |
|---|---|
| `account_unavailable` | unknown or archived account; an account type the transaction type cannot use |
| `currency_mismatch` | `currency` or `to_currency` is not that account's currency |
| `category_unavailable` | unknown or archived category, or the wrong kind (expense categories for expense and refund, income categories for income) |
| `payee_unavailable` | unknown payee, or deleted without an active merge target (a merged payee resolves to its target) |
| `tag_unavailable` | unknown or archived tag |
| `date_invalid` | after the phone's local today, or before an involved account's `balance_start_date` |
| `text_invalid` | the phone's text policy refuses the text: the `financial-plain-text-v1` policy would change it, and the phone never rewrites it |
| `unreadable` | the item is authentic (step 5 passed) and its content did not open (step 6, `content.open_failed`) |
| `transaction_unavailable` | update or review: there is no such transaction. Update or delete: it is a `balance_adjustment` or an `opening_balance` (part 6.6) |
| `change_refused` | update: the transaction cannot take this change: a receipted expense changing type or currency, an expense with linked refunds changing type, or a linked refund changing type (part 6.6) |
| `file_missing` | file import: the server has no file body for the item (part 7.3) |
| `file_invalid` | file import: the file body fails a check of part 7.3 |
| `not_accepted` | the save path refused it for any other reason |

A proposal that fails structurally (part 2, 6 or 7) is `invalid` with that structural reason:
`malformed`, `unsupported`, `change_invalid`, `amount_invalid`, `split_invalid`, `transfer_invalid`,
`text_invalid` or `date_invalid`. The reasons `date_invalid` and `text_invalid`
can therefore come from either level.

The preview's checks are a second copy of rules the save path already enforces. Each reason above
that has a `TransactionSaveError` case is pinned to it by a test in the iPhone repository: the same
entry saved through `TransactionSaveService` throws that case. `not_accepted` is the one reason the
preview cannot produce. It appears only when the save path refuses an entry inside Apply's write.

**Results.** A decided item is `applied`, `declined` (the owner unchecked it), `invalid` (with a
reason) or `conflicted` (an update or deletion whose base no longer holds and which the owner did
not apply, part 6.7). A reason is 1 to 32 bytes of `[a-z_]`. Readers show a generic message for a
reason they do not know, so newer versions may add reasons without a new minor version.

## 5. Delivery rules

The rules that the three parties rely on and that the routes of [`api.md`](api.md) do not state.

- **Identity.** An item is identified by its `item_id`. The phone decides an item once. It
  remembers every `item_id` it decided, so an item that is delivered again is acknowledged and not
  applied a second time. This holds even when the server delivers an old item again, or the
  browser sends the same bytes again.
- **Authentic and not.** An item that fails steps 1 to 5 is not authentic. The phone acknowledges
  it, drops it, records no result, and counts it in a diagnostic that carries no text. An item that
  passes step 5 is authentic: the phone lists it for the owner, and records a result for it when it
  decides (`invalid` with `unreadable` for step 6, or with the reason of step 7 or of part 4).
- **Nothing is automatic.** The phone applies an item only when the owner confirms it. One
  confirmation decides every item the review shows, in one write that is all or nothing. The review
  names the sending browser and shows every field of every proposal.
- **Results travel in the mirror.** The phone's next snapshot carries the results of
  [`mirror.md`](mirror.md), section 9. The acknowledgement carries none, and the server learns no
  result. A browser keeps showing an entry as waiting until its result arrives.
- **Withdrawal is best effort.** A browser can delete its waiting item from the server until the
  phone acknowledges it. A phone that has already fetched the item may still show it and apply
  it. The result then says so. A server can also answer that it deleted an item and keep it, so the
  browser names the items it took back in what it sends next, and the phone drops them (part 8).
- **Revocation.** A browser that is revoked can never send a verifiable item again. The phone
  forgets that browser's results.

**Rules for updates, deletions, review answers and files.**

- **Apply order.** One Apply applies new transactions first, then the other items in
  `created_at_ms` order, then by `item_id` (UTF-8 bytes). `created_at_ms` is the browser's clock,
  so the order between items of different browsers is only as good as their clocks.
- **Items for one transaction are checked against the ledger as it was when the review was
  built.** The phone's own writes in the same Apply never turn a later item into a conflict
  (part 6.7). The one exception is a deletion, below.
- **The newest item for a transaction is the current one.** Of the undecided items from one browser,
  of one kind, for one transaction, the newest by `created_at_ms`, then by `item_id` (UTF-8 bytes),
  is current. The phone marks the older ones as replaced, and they start unchecked in the review.
- **After a deletion.** A later item in the same Apply that targets a transaction an earlier item
  deleted is `invalid` with `transaction_unavailable`. A later deletion of that transaction is
  `applied`: the goal is reached (part 6.3).
- **One decision per item** stays the rule. An item that targets a transaction is decided once,
  like an entry.
- **Conflicts are decided on the phone, one by one.** A conflicted item starts unchecked in the
  review. A deletion of a combined transfer also starts unchecked. Choosing the item applies it;
  leaving it unchecked records `conflicted` (or `declined` for an item that was not a conflict).
  Nothing about a change is applied without the owner's tap, and the review names the sending
  browser and shows each change with what it was and what it becomes.
- **Files.** A file to import is decided on its own, outside the one confirmation above (part 7.5).

## 6. Changes to existing transactions

Three proposal kinds modify, delete or review an existing transaction. They travel inside the same
inbox item as `transaction.create`: the item (part 1), validation steps 1 to 6 and the server's
checks do not change, and only step 7 handles the additional kinds. Each item names exactly one
transaction. A browser sends a kind only when the snapshot's `inbox.accepts` lists it
([`mirror.md`](mirror.md), section 9).

| `kind` / `v` | `accepts` entry | What it does |
|---|---|---|
| `transaction.create` / 1 | `transaction.create.v1` | creates a new transaction (part 2) |
| `transaction.update` / 1 | `transaction.update.v1` | changes an existing transaction |
| `transaction.delete` / 1 | `transaction.delete.v1` | deletes one |
| `transaction.review` / 1 | `transaction.review.v1` | dismisses review reasons |

### 6.1 Shape and step 7

Step 7 reads the plaintext as strict JSON (part 2.1: UTF-8, one object, no trailing data, no
duplicate member, no unpaired surrogate escape, integers in the safe range). It then reads `kind` and
`v` before anything else: a `kind` or `v` outside the formats of 2.1 is `proposal.malformed`, and a
well-formed pair that is not one of the supported pairs is `proposal.unsupported`, in two ways:

- a pair whose `kind` is `transaction.update`, `transaction.delete`, `transaction.review`,
  `file.import` or `inbox.withdraw` with an unsupported `v` is `proposal.unsupported` at once, with no further shape check;
- any other pair (any other `kind`, or `transaction.create` with an unsupported `v`) checks the
  `transaction.create` top-level shape from part 2.1 first: the top level must be exactly `kind`,
  `transaction` and `v`, with `transaction` an object, or it is `proposal.malformed`; only then is
  the pair `proposal.unsupported`. `proposal-v1.json` pins this order (`order-malformed-before-unsupported`).

Only for the six supported pairs does the kind's own shape apply: a missing, extra or wrongly typed
member at any level is `proposal.malformed`.
A proposal is at most 8192 bytes for every kind, as part 1.2 states.

`transaction_id` and every row key in these kinds are mirror row-key text (1 to 128 bytes of printable
ASCII), copied from the mirror and never parsed or lowercased. `base_semantic_revision` is a safe
integer of at least 0: the transaction's `semantic_revision` in the mirror the browser used.

### 6.2 `transaction.update` v1

```json
{
  "base": {"note": null},
  "base_semantic_revision": 3,
  "changes": {"note": "Lunch with Ana"},
  "kind": "transaction.update",
  "transaction_id": "8C1F…",
  "v": 1
}
```

- **Top level:** exactly `base`, `base_semantic_revision`, `changes`, `kind`, `transaction_id` and
  `v`.
- **Groups.** `changes` holds whole groups of the fourteen members of part 2.2, never part of one,
  and `base` holds the same members:

  | Group | Members |
  |---|---|
  | date | `transaction_date` |
  | account | `account_id`, `currency` |
  | money | `type`, `amount_minor`, `category_id`, `split_legs`, `payee_id`, `payee_name`, `to_account_id`, `to_amount_minor`, `to_currency` |
  | note | `note` |
  | tags | `tag_ids` |

  A member outside the fourteen, in `changes` or in `base`, is `malformed`. A group with some of its
  members missing in `changes` is `change_invalid`. Fields outside `changes` are neither sent nor
  re-checked by the structural rules, so a transaction whose old note breaks today's text rules can
  still be recategorized.
- **`changes`** is an object. Each member's value has the format and nullability of part 2.2. An
  empty `changes` is `change_invalid` (it equals the empty `base`: a no-op).
- **The money group in `changes`** follows part 2.3 exactly, as for a new transaction: the per-type
  table, the payee rule, the amount rules, the split rules and the transfer rules. The rules that
  need a member of another group apply only when that group is in `changes` too: `to_account_id`
  differing from `account_id` (the account group), and `to_amount_minor` equal to `amount_minor`
  when `to_currency` equals `currency` (the account group). Otherwise the phone checks them on the
  merged transaction (part 6.6), with the same reasons (`transfer_invalid`).
- **Text rules** (part 2.3) apply to `changes.note`, `changes.payee_name` and the leg notes in
  `changes.split_legs`. They do not apply to `base`.
- **`base`** has exactly the member names of `changes`; any difference is `change_invalid`. The
  phone and the browser check its shape only: the JSON types and nullability of part 2.2, the
  safe-integer range, row-key and currency formats, the four values of `type`, at most 20 unique
  `tag_ids`, and at most 20 legs of the three leg members. No value rule of part 2.3 applies to
  `base`: no minimum amount, no sum, no text rule, no calendar check of `transaction_date`, no
  per-type rule. `base.payee_name` is `null`, because a stored transaction has no new-payee name;
  a non-null value is `change_invalid`.
- **A type change** (`changes.type` differs from `base.type`) is allowed only when both are among
  `expense`, `income` and `refund`. A change to or from `transfer` is `change_invalid`.
- **A no-op** is `change_invalid`: every member of `changes` equals the same member of `base`. Values
  are compared as JSON values, except that `tag_ids` is compared as a set (the order of tags has no
  meaning).
- The proposal cannot name a balance adjustment or an opening balance: `type` is one of the four
  types of part 2.1. The phone refuses an update whose target is one (part 6.6).

### 6.3 `transaction.delete` v1

```json
{"base_semantic_revision": 3, "kind": "transaction.delete", "transaction_id": "8C1F…", "v": 1}
```

Exactly these four members, with the formats of 6.1. A deletion is always whole: the phone deletes a
combined transfer with both sides. A transaction that is already gone is `applied`, because the
goal is reached. Deleting a transaction also deletes its receipt and its attachments and unlinks its
refunds; the phone's review says so in its own words.

### 6.4 `transaction.review` v1

```json
{"dismiss": ["possible_duplicate"], "kind": "transaction.review", "transaction_id": "8C1F…", "v": 1}
```

Exactly these four members. `dismiss` holds one to three unique values from `low_confidence_date`,
`missing_payee` and `possible_duplicate`. Any other value, an empty list, a duplicate or more than
three values is `malformed`. A reason that is no longer active on the transaction is skipped. If none
of the item's reasons is still active, the item is `applied` and nothing is done. A review answer
never conflicts (part 6.7).

### 6.5 Structural reasons and their order

A reader reports the first failure of this list. The code is `proposal.` followed by the reason.

| Order | Reason | Kinds and when |
|---|---|---|
| 1 | `malformed` | all: the failures of part 2.4 row 1, applied to the kind's own shape; and for review a bad `dismiss` |
| 2 | `unsupported` | all: a well-formed `kind` and `v` that is not one of the supported pairs (part 6.1 and part 7.1) |
| 3 | `change_invalid` | update only: an empty `changes`, a partial group, `base` members that are not those of `changes`, a non-null `base.payee_name`, a type change to or from `transfer` or involving a type outside `expense`/`income`/`refund`, a no-op |
| 4 | `amount_invalid` | create as in part 2.4; update: on `changes` |
| 5 | `split_invalid` | the same |
| 6 | `transfer_invalid` | the same |
| 7 | `text_invalid` | the same |
| 8 | `date_invalid` | the same |

`transaction.create` never produces `change_invalid`, so its order and every case of
`proposal-v1.json` are unchanged. `proposal-changes-v1.json` pins the new kinds. A deletion and a
review answer can fail only with `malformed` or `unsupported`.

### 6.6 Ledger checks (additions to part 4)

For an update, the phone builds the merged transaction: the stored transaction with each member of
`changes` set. It then runs part 4's checks on the merged transaction, with the reasons of part 4.
The structural and text rules apply to `changes` only; the ledger checks (accounts, currencies,
categories, payees, tags, dates) run on the merged transaction. The cross-group rules of 6.2 run on
it too, and fail with the structural reason (`transfer_invalid`). A reference the transaction
already holds passes when the save path's own rules for a manual edit let it pass; the phone
decides this and pins each case with a test. The phone checks, in this order:

1. **Availability.** No such transaction is `transaction_unavailable` for an update or a review
   answer. For an update or a deletion, a `balance_adjustment` or an `opening_balance` is
   `transaction_unavailable` too. A deletion of a transaction that is gone is `applied` instead.
2. **Conflict** (part 6.7), for an update or a deletion.
3. **The merged transaction** (update only): `change_refused` for a receipted expense changing type
   or currency, an expense with linked refunds changing type, or a linked refund changing type. An
   update to a transaction on an archived account (its source or destination) is
   `account_unavailable`, because the save path refuses manual edits there. Then the checks of
   part 4.

Any `TransactionSaveError` that the preview did not predict ends Apply's write, and the item is
reported as `not_accepted`.

### 6.7 Conflicts and results

The phone treats an update or a deletion as a **conflict** when the transaction's `semantic_revision`
is no longer `base_semantic_revision`, or (for an update) when any member of `base` differs from the
transaction as the phone has it now. Two phone writes change a transaction without advancing the
revision (tags, and a payee merge), which is why `base` is compared too. The comparison is exact
except that payees (`payee_id`) are compared after following merges, tags (`tag_ids`) as sets and
split legs in order; `payee_name` is not compared. The revision is compared strictly: any change on
the phone since counts, a review dismissal or a connector replacement included. A deletion is
compared on the revision only.

Within one Apply, the phone checks every item against the ledger as it was when the review was
built, so an earlier item of the same Apply never turns a later one into a conflict. A review answer
never conflicts.

The results are:

| Item | Result |
|---|---|
| Update, chosen | `applied`, with the transaction's ID |
| Review answer, with something dismissed or nothing to do | `applied`, with the transaction's ID |
| Deletion, chosen or already gone | `applied`, with a null `transaction_id` |
| Conflicted update or deletion, left unchecked | `conflicted`, with a null `reason` and a null `transaction_id` |
| Any item, left unchecked and not in conflict | `declined`, with a null `transaction_id` |
| Failing a structural or ledger check | `invalid`, with the reason (parts 6.5 and 6.6) |

A conflicted item that the owner chooses is applied over the transaction as it is now: the phone sets
the members of `changes` and keeps every other member of the transaction, including what the browser
cannot see. A conflicted deletion that is chosen deletes ("delete anyway"). The ledger checks of
part 6.6 (step 3) run when the owner chooses it. If they fail at Apply, the item is `not_accepted`
and the review is rebuilt.

## 7. Files dropped on the website

`file.import` v1 lets a paired browser send a bank statement PDF or CSV file for the phone to import
through its own import screens. It travels inside
the same inbox item: the item (part 1), validation steps 1 to 6 and the server's checks of the item
do not change. The file itself is not in the item. It travels as an encrypted **file body** that
the browser uploads before it posts the item ([`api.md`](api.md), `PUT /v1/inbox/{id}/file`) and
that the phone downloads when the owner imports the file. The proposal carries the key that opens
the body and the SHA-256 of the body, so the body is bound to the signed item.

| `kind` / `v` | `accepts` entry | What it does |
|---|---|---|
| `file.import` / 1 | `file.import.v1` | asks the phone to import one statement PDF or CSV file |

A browser sends it only when the snapshot's `inbox.accepts` lists `file.import.v1`
([`mirror.md`](mirror.md), section 9).

### 7.1 `file.import` v1

```json
{
  "file": {
    "body_sha256": "<43 characters of base64url>",
    "key": "<43 characters of base64url>",
    "media_type": "application/pdf",
    "name": "statement-2026-10.pdf",
    "nonce": "<16 characters of base64url>",
    "size": 312456
  },
  "kind": "file.import",
  "v": 1
}
```

- **Step 7** reads the plaintext as strict JSON and then `kind` and `v` first, as part 6.1 says. A
  `file.import` with an unsupported `v` is `proposal.unsupported` at once, with no further shape
  check, like the three kinds of part 6.1.
- **Top level:** exactly `file`, `kind` and `v`. `file` has exactly the six members above. A
  missing, extra, duplicate or wrongly typed member at either level is `proposal.malformed`.
- **`body_sha256`:** 32 bytes, written as 43 characters of base64url
  ([`conventions.md`](conventions.md), section 3): the SHA-256 of the whole file body (7.2).
- **`key`:** 32 bytes, written as 43 characters of base64url: the AES-256-GCM key of this one body.
- **`nonce`:** 12 bytes, written as 16 characters of base64url: the AES-GCM nonce of this one body.
- **`media_type`:** exactly `application/pdf` or `text/csv`. It decides which import the phone
  opens (7.4).
- **`size`:** an integer from 1 to 16,777,216 (16 MiB): the number of bytes in the file.
- **`name`:** the file's name, for display only. It follows the text rules of part 2.3 (NFC, no
  control character, no bidi control, not empty, not blank) and is at most 255 Unicode scalar
  values. The phone shows it and never uses it as a path, nor to decide the file's type.

A key, nonce or hash that is not canonical base64url of its length, a `media_type` outside the two
values and a `size` outside its range are `malformed`. A `name` that fails a text rule or the length
is `text_invalid`. The order of the structural reasons for `file.import` is therefore:

| Order | Reason | When |
|---|---|---|
| 1 | `malformed` | the failures of part 2.4 row 1, applied to this shape; and the values above |
| 2 | `unsupported` | a well-formed `kind` and `v` that is not one of the five supported pairs |
| 3 | `text_invalid` | `name` |

A `file.import` can fail only with these three reasons.

### 7.2 File body v1

```text
body              = ASCII("LNWEBFV1") || ciphertext || tag      8 + size + 16 bytes
ciphertext || tag = AES-256-GCM(key, nonce, plaintext, aad)
aad               = ASCII("LNWEB-FILE-AAD-v1") || item_id as 36 ASCII bytes
                    || installation_id as 16 raw bytes
```

- The plaintext is the file's bytes exactly as the owner dropped it: no compression, no conversion
  of the text encoding, no byte order mark added or removed.
- `item_id` is the item header's `item_id` in its lowercase text, and `installation_id` the header's
  `installation_id` as the 16 bytes of the UUID. Every component of the AAD after the prefix has a
  fixed width, so plain concatenation is unambiguous, as in the browser's outbox copy
  ([`web-pair.md`](web-pair.md), part 3).
- The tag is 16 bytes. `body_sha256` is the SHA-256 of the whole body, magic included.
- The key and the nonce belong to this one body. A browser MUST mint a fresh random key and a fresh
  random nonce for every file it sends, the same file sent again included, and MUST NOT reuse
  either.
- The body is exactly `8 + size + 16` bytes, so 25 to 16,777,240 bytes (16 MiB + 24).

The server stores the body under the item's ID and reads nothing inside it apart from its magic and
its length ([`api.md`](api.md)).

### 7.3 The phone's checks

When the owner chooses to import the file, the phone downloads its body
(`GET /v1/inbox/{id}/file`) and checks, in this order. The first failure wins.

1. **Present.** The server answers with a body. A `404 not_found` is `file_missing`. Any other
   failure (a network error, a `5xx`, a `429`) decides nothing: the phone says the server can't be
   reached, and the item stays waiting.
2. **Framing.** The body is 25 to 16,777,240 bytes long and starts with `LNWEBFV1`. The phone stops
   reading a longer answer at the cap.
3. **Hash.** The SHA-256 of the whole body equals `body_sha256`.
4. **Open.** AES-256-GCM opens it with `key`, `nonce` and the AAD of 7.2, built from the item's ID
   and the phone's installation.
5. **Length.** The plaintext is exactly `size` bytes.
6. **Content.** For `application/pdf`, the plaintext starts with the five bytes `%PDF-`. A
   `text/csv` plaintext has no content check, because the phone reads it exactly as its CSV import
   reads a file opened on the phone: as UTF-8 when it is well-formed UTF-8 (no overlong form, no
   surrogate, nothing above U+10FFFF), and otherwise as ISO 8859-1 (Latin-1). Every byte sequence
   has a Latin-1 reading, so a CSV body that passes step 5 passes step 6. Whether the text is a
   usable CSV file is the import's own question, as for a file opened on the phone.

A failure in steps 2 to 6 is `file_invalid`. Step 2 checks the length against its range only, so a
body whose hash and AEAD are right but whose length disagrees with `size` fails at step 5. 16 MiB
is below the phone's own limits for a statement PDF (20 MiB) and a CSV file (25 MiB), so a file that
passes these checks is never too large for its import.

### 7.4 Importing and results (additions to parts 4 and 5)

After the six checks the phone opens its own import with the plaintext, in memory: the statement
import for `application/pdf`, the CSV import for `text/csv`. Every step of that import is the same
as for a file the owner opens on the phone, consent and checks included. The import, not the
proposal, decides which account and which transactions.

| Item | Result |
|---|---|
| The owner completed the phone's import of the file | `applied`, with a null `transaction_id` |
| The owner declined the file | `declined`, with a null `transaction_id` |
| A body check of 7.3 failed | `invalid`, with `file_missing` or `file_invalid` |
| A structural check of 7.1 failed | `invalid`, with that reason |
| The item's content did not open (part 1.4, step 6) | `invalid`, with `unreadable`, as for any item |

A file item is never `conflicted`. Leaving the import without importing decides nothing: the item
stays waiting, and the review shows it again.

### 7.5 Delivery rules (additions to part 5)

- **Files are decided one by one.** Part 5 says that one confirmation decides every item the review
  shows, in one write. A file is the exception: the review lists files apart, each with its own
  "import" and "decline", and the one confirmation neither imports nor declines a file. A
  `file.import` that fails step 7 is listed and decided like any other item that cannot be applied.
- **The record follows the import.** When the phone's import of a file commits, the phone records
  `applied` for the item in a write of its own, then acknowledges the item. A crash between the two
  writes shows the file again. The import's own checks for rows already imported cover a second
  import.
- **Identity** holds as in part 5: an item is decided once, whatever happens to its body.
- **Withdrawal** deletes the body with the item. A phone that already downloaded the body may still
  import it, and the result then says so.
- **The body's lifetime** is the server's: it is deleted with its item, and a body that never gets
  an item is deleted after 24 hours ([`api.md`](api.md)).

### 7.6 What a browser sends

- **The type is decided by the file**, never by the type the browser reports: a file whose first
  five bytes are `%PDF-` is `application/pdf`, whatever its name; any other file whose name ends
  in `.csv` or `.txt`, in any letter case, is `text/csv`, whatever its text encoding (the phone
  reads it as UTF-8 or Latin-1, 7.3 step 6). A browser refuses every other file. It refuses a file of 0 bytes or over 16 MiB from its size, before reading it.
- **The name** is the file's own name, normalized to NFC. When that name still breaks a rule of
  7.1, the browser sends `file.pdf` or `file.csv` instead, so a drop never fails on its name.
- **The order:** mint the item ID, the key and the nonce; seal the body; upload it; and only after
  the server's `200`, build the item, store its outbox record as `queued` and post it, as for any
  other item. If the upload fails, the browser stores nothing, and the owner drops the file again.

## 8. Withdrawn items

A browser takes an item back when the owner undoes, withdraws or edits an entry. It asks the server
to delete the item, and nothing tells the phone. A server that keeps the item could deliver it later,
still signed and never decided. `inbox.withdraw` v1 lets the browser tell the phone itself: it is a
proposal of another kind plus a list of items the browser took back. The item (part 1), validation
steps 1 to 6 and the server's checks do not change.

| `kind` / `v` | `accepts` entry | What it does |
|---|---|---|
| `inbox.withdraw` / 1 | `inbox.withdraw.v1` | proposes what the proposal inside it proposes, and names withdrawn items |

A browser sends it only when the snapshot's `inbox.accepts` lists `inbox.withdraw.v1` as well as the
kind of the proposal inside ([`mirror.md`](mirror.md), section 9).

### 8.1 `inbox.withdraw` v1

```json
{
  "kind": "inbox.withdraw",
  "proposal": {"base_semantic_revision": 3, "kind": "transaction.delete", "transaction_id": "8C1F…", "v": 1},
  "v": 1,
  "withdrawn": ["5b0e…"]
}
```

- **Step 7** reads the plaintext as strict JSON and then `kind` and `v` first, as part 6.1 says. An
  `inbox.withdraw` with an unsupported `v` is `proposal.unsupported` at once, with no further shape
  check.
- **Top level:** exactly `kind`, `proposal`, `v` and `withdrawn`.
- **`withdrawn`:** 1 to 100 unique item IDs, in the text format of the header's `item_id`. With
  nothing to name, a browser sends the proposal without the wrapper.
- **`proposal`:** an object, the whole proposal of one of the other five kinds. An `inbox.withdraw`
  inside another is `malformed`.
- A failure of these rules is `proposal.malformed`. Only then does step 7 read the proposal inside,
  by its own rules, and a failure there is the item's failure with that reason.
- The whole plaintext is at most 8192 bytes, as part 1.2 states.

Everywhere else in this document, and in the results, an item of this kind counts as an item of the
kind of the proposal inside.

### 8.2 What the phone does

The phone reads the lists of all the items of one answer to `GET /v1/inbox` that pass step 7, before
it shows any of them.

- An undecided item that a list from **the same browser** names is withdrawn: the phone acknowledges
  it, never shows it, and records no result.
- The phone remembers the names in a write of its own before it acknowledges anything, so an item
  that arrives later, alone, is dropped too. It keeps at least the newest 1,000 names of each browser,
  and forgets them with the browser.
- A name has no effect on an item that the phone already decided, on an item of another browser, or
  on the item that carries it.
- The list of an item counts even when that item is withdrawn itself, declined or refused by the
  ledger checks.

`withdraw-v1.json` pins the shape and these rules.

### 8.3 What a browser sends

- The list names items that the browser took back and that the phone may not know about yet. When
  there are more than fit, it first names the ones that no item has named, then the newest.
- A browser MUST NOT name an item that it could still send again.
- It names an item again in each new item until a snapshot reports `applied`, `declined` or
  `conflicted` for an item that named it: that item was read, its list included.

### 8.4 What this does not cover

The phone learns of a withdrawal only from something the browser sends afterwards. A server can keep
back everything a browser sends after a withdrawal, and deliver the withdrawn item alone. The phone
then shows it like any other item, and the browser shows its later entries as waiting. The review
names the time each item was made.

## Constants

| Name | Value or meaning |
|---|---|
| Magic | `LNWEBIV1` |
| `v` / `protocol` | `1` / `"ln-web-inbox"` |
| Header members | `browser_device_id`, `browser_signing_key_id`, `created_at_ms`, `enc`, `installation_id`, `item_id`, `phone_inbox_key_id`, `protocol`, `v` |
| HPKE suite | KEM `0x0010`, KDF `0x0001`, AEAD `0x0002`, base mode |
| Domain strings | `LNWEBIV1`, `LNWEB-INBOX-v1`, `LNWEB-INBOX-AAD-v1`, `LNWEB-INBOX-SIG-v1`, `LNWEBFV1`, `LNWEB-FILE-AAD-v1` |
| Sizes | `H` 1 to 2048; `C` 18 to 8208; proposal 2 to 8192 bytes; `enc` 65; signature 64; item at most 10,336 bytes |
| Item error codes | `item.malformed`, `header.malformed`, `header.not_canonical`, `header.unsupported`, `header.wrong_installation`, `header.wrong_phone_key`, `header.unknown_browser`, `signature.invalid`, `content.open_failed`, `proposal.malformed`, `proposal.unsupported`, `proposal.change_invalid`, `proposal.amount_invalid`, `proposal.split_invalid`, `proposal.transfer_invalid`, `proposal.text_invalid`, `proposal.date_invalid` |
| Proposal members | `kind`, `transaction`, `v` |
| Transaction members | `account_id`, `amount_minor`, `category_id`, `currency`, `note`, `payee_id`, `payee_name`, `split_legs`, `tag_ids`, `to_account_id`, `to_amount_minor`, `to_currency`, `transaction_date`, `type` |
| Split leg members | `amount_minor`, `category_id`, `note` |
| Proposal `kind` / `v` | `"transaction.create"` / `1`, `"transaction.update"` / `1`, `"transaction.delete"` / `1`, `"transaction.review"` / `1`, `"file.import"` / `1`, `"inbox.withdraw"` / `1` |
| Update members | `base`, `base_semantic_revision`, `changes`, `kind`, `transaction_id`, `v` |
| Delete members | `base_semantic_revision`, `kind`, `transaction_id`, `v` |
| Review members | `dismiss`, `kind`, `transaction_id`, `v` |
| File import members | `file`, `kind`, `v` |
| Withdraw members | `kind`, `proposal`, `v`, `withdrawn` |
| Withdrawn items | 1 to 100 unique item IDs in one list; the phone keeps at least the newest 1,000 of each browser |
| File members | `body_sha256`, `key`, `media_type`, `name`, `nonce`, `size` |
| File media types | `application/pdf`, `text/csv` |
| File body | magic `LNWEBFV1`; AES-256-GCM with a 32-byte key, a 12-byte nonce and a 16-byte tag; AAD `LNWEB-FILE-AAD-v1` with the item ID (36 bytes) and the installation ID (16 bytes); `body_sha256` over the whole body; body `8 + size + 16` bytes |
| File limits | `size` 1 to 16,777,216 bytes (16 MiB); body 25 to 16,777,240 bytes; `name` at most 255 Unicode scalar values |
| File content | a PDF starts with `%PDF-`; a CSV has no content check and is read as UTF-8 when well-formed, otherwise as ISO 8859-1 (Latin-1) |
| Change groups | `date` (`transaction_date`); `account` (`account_id`, `currency`); `money` (`type`, `amount_minor`, `category_id`, `split_legs`, `payee_id`, `payee_name`, `to_account_id`, `to_amount_minor`, `to_currency`); `note` (`note`); `tags` (`tag_ids`) |
| Dismissible review reasons | `low_confidence_date`, `missing_payee`, `possible_duplicate` (1 to 3 unique values in `dismiss`) |
| Update types | a type change only among `expense`, `income` and `refund`; updates, deletions and answers target `expense`, `income`, `transfer` and `refund` only |
| Transaction types | `expense`, `income`, `transfer`, `refund` |
| Proposal limits | 2 to 20 split legs; 0 to 20 tags; `payee_name` at most 200 Unicode scalar values; `note` and leg `note` at most 400; `amount_minor`, `to_amount_minor` and leg amounts at least 1 and at most 2^53 - 1 (above is `malformed`) |
| Structural reasons | `malformed`, `unsupported`, `change_invalid`, `amount_invalid`, `split_invalid`, `transfer_invalid`, `text_invalid`, `date_invalid` |
| Ledger reasons | `account_unavailable`, `currency_mismatch`, `category_unavailable`, `payee_unavailable`, `tag_unavailable`, `date_invalid`, `text_invalid`, `unreadable`, `transaction_unavailable`, `change_refused`, `file_missing`, `file_invalid`, `not_accepted` |
| Results | `applied`, `declined`, `invalid`, `conflicted` |
| Reason format | 1 to 32 bytes of `[a-z_]` |
| Accepted kinds | `transaction.create.v1`, `transaction.update.v1`, `transaction.delete.v1`, `transaction.review.v1`, `file.import.v1`, `inbox.withdraw.v1` |
| Change limits | a proposal is at most 8192 bytes for every kind; `base_semantic_revision` a safe integer of at least 0; `dismiss` 1 to 3 values; the order of structural reasons is in part 6.5 |
| Exponents | 0, 2, 3 and 4 as in part 3; 17 codes at 0, 7 at 3, `CLF` at 4, every other code at 2 |
