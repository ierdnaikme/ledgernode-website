# LedgerNode Website specifications

> **Status: frozen.** These specifications define protocol version 1 and its shared test vectors.
> Any incompatible change requires a version bump and new vectors.

These documents define everything the three implementations must agree on: Go (the reference, and
the server), the browser (TypeScript) and the iPhone app (Swift). The words MUST, MUST NOT, SHOULD
and MAY are normative.

## Files

- [`conventions.md`](conventions.md): JSON, integers, binary, identifiers, keys, origins, labels,
  framing, and the one table of every domain string;
- [`web-pair.md`](web-pair.md): web-pair v1. The claim, the pairing, the confirmation MAC, and the
  browser's local key storage;
- [`envelope.md`](envelope.md): mirror envelope v1. The byte layout, the canonical header, the key
  wrap, the content, the signature and the validation order;
- [`mirror.md`](mirror.md) and [`mirror-schema-v1.json`](mirror-schema-v1.json): mirror content
  schema 1.0 through 1.5;
- [`inbox.md`](inbox.md): inbox v1. The item format, proposals for creating, updating, deleting and
  reviewing transactions, file imports and encrypted file bodies, withdrawn items, currency
  exponents, the phone's ledger checks and the delivery rules;
- [`api.md`](api.md): API v1. The routes, the limits, the errors, the file body routes and the event
  stream;
- [`threat-boundary.md`](threat-boundary.md): what the server sees, can do and cannot do;
- [`vectors/`](vectors/): deterministic valid, rejection and mutation cases, which Go, the browser
  and Swift all consume. [`vectors/README.md`](vectors/README.md) lists the files.

Each of conventions, web-pair, envelope, mirror, api and inbox has one "Constants" table. It lists
every member name, domain string and error code that document uses.

## Versioning

| Part | Identifier | Rule |
|---|---|---|
| web-pair | `v` = 1, `protocol` = `ln-web-claim` / `ln-web-pair` | Any incompatible change needs a new `v` and new protocol strings. Readers reject unknown values. There is no negotiation. |
| Envelope | magic `LNWEBMV1`, header `v` = 1, `protocol` = `ln-web-mirror` | Any incompatible change needs a new magic and a new `v`. |
| Mirror schema | `mirror_schema_major` = 1, `mirror_schema_minor` 0 to 5 | Minor versions only add top-level members and tables, under the minor rule in `mirror.md`. Anything else is a new major version and a new envelope version. |
| Inbox item | magic `LNWEBIV1`, header `v` = 1, `protocol` = `ln-web-inbox` | Any incompatible change needs a new magic and a new `v`. A new proposal kind is a new `kind` and `v` inside the content, and a new entry in `inbox.accepts`. |
| File body | magic `LNWEBFV1`, the `file.import` proposal's `v` = 1 | Any incompatible change needs a new magic, a new domain string and a new `v` of `file.import`. |
| API | the `/v1/` path prefix | An incompatible change moves routes to `/v2/`. Error codes are a closed set. |

Domain strings carry a `-v1` suffix. A new version uses new strings and never reuses an old one.

## Vectors

Vectors are rebuilt deterministically from the repository root:

```text
go run ./internal/cmd/vectorgen
```

`spec/vectors/reports-v1.json` and `spec/vectors/reports-payees-v1.json` are written by hand and the
generator leaves them alone. Review and commit any JSON diff together with a versioned specification
change. An implementation that disagrees with a vector is wrong. Never change a vector to make an
implementation pass.

## Specification decisions

Normative design choices that resolve edge cases across the server, browser and iPhone
implementations:

1. **Row key format.** Mirror TEXT key columns carry the app's stored text, which is Swift's upper-case `uuidString` today. The lowercase-UUID rule covers protocol IDs only (installation, device and pairing IDs). A reader checks row values only through the DDL (types, CHECK, UNIQUE and foreign keys).
2. **Row order.** Writers order rows by the UTF-8 bytes of the primary key (SQLite BINARY collation, equal to ASCII order for ASCII text). A reader does not check the order.
3. **Pending browsers.** A pending browser lives only in the in-memory session. Its device ID is minted at start and its `devices` row is inserted at completion. Its token works only on its own status and cancel routes.
4. **Browser limits.** Start counts active browsers plus waiting sessions against 16 and answers `409 too_many_devices`. Completion counts active browsers only and answers the same. A ninth waiting session answers `429 rate_limited`, because the closed error set has no capacity code.
5. **Status after completion.** A completed or cancelled session stays readable for 120 seconds after it ended, any number of times, using the same token (which is an active browser token after completion). Then it answers `404 pairing_expired`. Completed and cancelled sessions do not count towards the 8 waiting sessions.
6. **Content bytes.** Only the envelope header is byte-canonical. The content JSON is not, and nothing compares content bytes across implementations. Vectors and tests compare parsed values. The phone's `last_digest` is its own business.
7. **Recipient binding.** The browser's entry must match on both key ID and device ID. If only one matches, the result is `recipient.missing`.
8. **Phone payload equality.** On `complete`, the server compares the phone payload with the registered phone on decoded values (UUID text, key bytes), not on JSON bytes, and does not require a member order.
9. **Claim check order.** Payload (`422`), then claimed (`409 already_claimed`), then the setup token (`401 bad_setup_token`).
10. **400 and 422.** A body that is not strict JSON, or has an unknown, missing or duplicate member, is `400 bad_request`. A well-formed body with a bad value (a bad key, token or label) is `422 invalid_payload`.
11. **Success statuses.** `200` with a JSON body for health, status, claim, pair start, pair status, `PUT /v1/snapshot` (`{"version":N}`) and the device list. `200` with the envelope for `GET /v1/snapshot`. `204` for pair complete, both deletes, device revoke and wipe.
12. **Device list.** `GET /v1/devices` is a JSON array of browsers, active and revoked, without the phone. Members: `device_id`, `label`, `recipient_public_key`, `signing_public_key`, `created_at_ms`, `last_seen_at_ms`, `revoked_at_ms`.
13. **Device revocation.** An unknown ID is `404 not_found`, a revoked browser is `204` (idempotent) and the phone's own ID is `403 forbidden`.
14. **Duplicate header member.** See item 27: a duplicate is `header.not_canonical`, and only when the format checks pass first.
15. **Header ranges.** `created_at_ms` is from 0; `content_length` is from 2 to 64 MiB; `mirror_schema_minor` is from 0 to 1000; recipients are sorted by the base64url text of the key ID, not by the raw bytes.
16. **Events on connect.** The server sends nothing when a stream opens. The browser fetches the snapshot after every (re)connect.
17. **Snapshot `PUT` order.** Phone token, then precondition presence (`428`; both headers is `400`), then media type and size, then the precondition against the stored version (`412`), then envelope steps 1 to 5 (`422`), then a version greater than the stored one (`412`).
18. **Payload check order.** For each pairing and claim payload the checks run as: `payload.malformed`, `payload.unsupported`, then member checks in alphabetical member order. The first failure wins.
19. **Malformed path IDs.** A malformed pairing ID or device ID in a path is `404 not_found`.
20. **`DELETE /v1/devices/self`.** Active browser tokens only. A pending token gets `403 forbidden`. A browser that fails the MAC check is already active by then, so it can use this route.
21. **Labels.** Browsers send one of six fixed labels. The server and the phone accept any 1 to 64 bytes of printable ASCII, so a future browser label needs no spec change.
22. **JSON Schema and the minor rule.** JSON Schema cannot state "ignore what a lower reader does not know". `mirror-schema-v1.json` therefore validates exact minor shapes, and `mirror.md` states the minor compatibility rule in prose.
23. **Reference DDL in `mirror.md`.** The mirror table DDL (without `source_text` and without non-unique indexes) is carried in `mirror.md`, so the CHECK, UNIQUE and foreign key rules live in the frozen spec.
24. **Anchor mismatch.** A mismatch is a banner, not an envelope error. The sort order of anchor rows is not checked.
25. **Browser storage in `web-pair.md`.** The local storage and key-wrap rules (part 3) sit in `web-pair.md`, not in `threat-boundary.md`, because they define four of the domain strings. A browser also erases on a failed MAC check.
26. **Threat boundary: fresh browsers.** A freshly paired browser has seen no version, so it cannot detect a rollback until it has fetched once. `threat-boundary.md` says so.
27. **Header step 2 in two phases.** (a) Parse with the last occurrence of a duplicate winning, as in `JSON.parse`, then check member set, types and formats (`header.malformed`). (b) Re-encode and compare (`header.not_canonical`). A parser that sees a duplicate holds that result back until (a) passes. Each rejection vector has exactly one defect.
28. **`v`, `mirror_schema_major` and `protocol` formats.** Step 2 checks only the format: `v` and `mirror_schema_major` are integers of at least 1, and `protocol` is 1 to 32 bytes of `[a-z0-9-]`. The values are step 3, `header.unsupported`. So `v` = 2 and major 2 give `header.unsupported`.
29. **DEFLATE edge cases.** Bytes after the final block, and a stream that ends before its final block, are `content.inflate_failed`. Output that reaches `content_length + 1` bytes is `content.length_mismatch` even if the stream would fail later. A valid stream that ends short is `content.length_mismatch`. Go's `compress/flate` accepts trailing bytes, so the Go reader checks for them explicitly.
30. **`payload.bad_mac`.** A `confirmation_mac` that is not 43 characters of canonical base64url decoding to 32 bytes is `payload.bad_mac`, both in the complete request and in the completed status answer. `pair.mac_mismatch` stays for a well-formed MAC that does not verify. The server answers `422 invalid_payload` for a bad MAC in the request.
31. **`HEAD`.** `HEAD` is allowed on `GET /v1/status` and `GET /healthz` only. Every other `/v1/` route answers `405 method_not_allowed` to `HEAD`, because Go's `ServeMux` would match `HEAD` to a `GET` pattern and a `HEAD` on the event stream or the snapshot makes no sense.
32. **Threat boundary wording.** The server can mint tokens and mark any browser active in its own table. What it cannot do is make the phone encrypt to a browser it chose, so the claim is "add a reader", not "pair a browser".
33. **Recipient order and uniqueness in the header.** Duplicate key IDs or device IDs are `header.malformed` (phase a). An unsorted recipient list is `header.not_canonical` (phase b), because re-encoding keeps the received order and the sort is part of the canonical form.
34. **Nested phone check order.** In `complete` and in a completed status answer, the nested `phone` object's shape (`payload.malformed`) is checked before `confirmation_mac` (`payload.bad_mac`), and the phone's member values after it.
35. **Months.** `anchors.months` must be strictly ascending. A reader does not require them to be consecutive.
36. **Lone surrogates.** Go's JSON tokenizer turns a lone surrogate escape (`\ud800`) into U+FFFD where `JSON.parse` keeps it. No field of these specs can hold one (every protocol field has a fixed ASCII alphabet), but mirror TEXT values could. The spec does not forbid it.
37. **Envelope reasons in API errors.** `invalid_envelope`'s `reason` is one of the seven codes of validation steps 1 to 5, because the server runs no later step. `api-errors-v1.json` lists them.
38. **Recipient order in vector expectations.** A vector's `recipient_device_ids` is in header order (sorted by the base64url text of the key IDs), not in the order of the browser names, so a reader compares the list as it is.
39. **Names and quantities come from the phone.** The mirror carries a product's finished name and a line's total quantity, not the parts the phone made them from (brand, pack size, printed count). The rules for both live in one place, and a reader cannot come to another result.
