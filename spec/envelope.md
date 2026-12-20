# Mirror envelope v1

> **Status: frozen.** Mirror envelope version 1.

The envelope is the file the phone uploads and the browser opens. It carries one compressed,
encrypted mirror snapshot ([`mirror.md`](mirror.md)), a key wrap for each paired browser and the
phone's signature. [`conventions.md`](conventions.md) defines the encodings and lists every
domain string.

Any incompatible change to this document or its vectors needs a new envelope version. Readers
reject unknown values. They never negotiate or downgrade.

## 1. Cryptographic suite

- HPKE (RFC 9180) base mode with DHKEM(P-256, HKDF-SHA256) `0x0010`, HKDF-SHA256 `0x0001` and
  AES-256-GCM `0x0002`, for the key wrap;
- AES-256-GCM for the content;
- ECDSA P-256 with SHA-256 for the signature;
- SHA-256 key IDs.

The phone's signing key and every browser recipient key are P-256 keys, so no key has to be
extractable on either side.

## 2. Layout

```text
envelope = ASCII("LNWEBMV1")                    8 bytes
        || uint32_be(H) || header               1 <= H <= 16 384
        || uint32_be(C) || ciphertext           17 <= C <= 16 MiB
        || signature                            64 bytes
```

The total length MUST be exactly `8 + 4 + H + 4 + C + 64`. Nothing trails and nothing is missing.
A reader does checked arithmetic on the lengths before it allocates or slices. A reader MUST NOT
read a length field without first checking that enough bytes remain.

## 3. Header

The header is canonical JSON with exactly the members below. Here "bytes" is the size of the
decoded value.

| Member | Value |
|---|---|
| `content_length` | Length in bytes of the inflated mirror JSON, from 2 to 64 MiB (67 108 864) |
| `created_at_ms` | Integer, from 0. When the phone built the snapshot |
| `installation_id` | UUID |
| `mirror_schema_major` | Integer, at least 1. Version 1 supports only `1` |
| `mirror_schema_minor` | Integer, from 0 to 1000 |
| `nonce` | 12 bytes, for the content AEAD |
| `phone_signing_key_id` | 32 bytes |
| `protocol` | String of 1 to 32 bytes of `[a-z0-9-]`. Version 1 supports only `"ln-web-mirror"` |
| `recipients` | 1 to 16 objects, see below |
| `v` | Integer, at least 1. Version 1 supports only `1` |
| `version` | Integer, 1 or more. Strictly increasing per installation |

Each recipient has exactly the members `browser_device_id` (UUID), `browser_recipient_key_id` (32
bytes), `enc` (65 bytes) and `wrapped_key` (48 bytes). Recipients are sorted by the ASCII bytes of
`browser_recipient_key_id` as written (base64url text). Key IDs are unique, and device IDs are
unique.

### Canonical form

A header is canonical when:

- members appear in the ASCII byte order of their names, nested objects included;
- there is no insignificant whitespace;
- integers are minimal decimals;
- every string uses only its field's alphabet (base64url, UUID or a fixed ASCII value), so no
  escaping ever occurs.

Producers MUST build the header bytes by hand in a fixed member order. They MUST NOT rely on an
encoder's key sorting. Verifiers MUST parse the header, re-encode it from the parsed values, and
require the result to equal the received bytes. That rejects duplicates, reordered members,
whitespace and escapes in every implementation, the browser included.

**Two phases.** Step 2 of the validation order runs in two phases, so that every implementation
gives the same code:

- (a) Parse the header. When a member occurs twice, the last occurrence wins, as in `JSON.parse`.
  Then check the member set, the types and the formats. A failure is `header.malformed`.
- (b) Re-encode the parsed values and compare with the received bytes. A difference is
  `header.not_canonical`.

A duplicate member is therefore `header.not_canonical`, and only when phase (a) passes. A parser
that notices a duplicate MUST hold that result back until phase (a) has passed. Phase (a) checks
the format of `v`, `mirror_schema_major` and `protocol` only. Their values are step 3's job.

Phase (a) also checks that the recipients' key IDs are unique and that their device IDs are
unique (`header.malformed`). Phase (b) also checks that the recipients are sorted by the base64url
text of `browser_recipient_key_id`. Re-encoding keeps the received order, so the sort is a check of
its own, and an unsorted list is `header.not_canonical`.

Each rejection vector has exactly one defect, so that no vector depends on this order.

## 4. Key wrap, one per recipient

For each recipient the phone runs HPKE base mode. The values:

```text
info = ASCII("LNWEB-MIRROR-KEY-v1")
aad  = ASCII("LNWEB-MIRROR-KEY-AAD-v1")
       || installation_id as 16 raw bytes
       || uint64_be(version)
       || browser_recipient_key_id as 32 raw bytes
```

The plaintext is the 32-byte content key, sealed as the context's first and only message. `enc`
is the 65-byte encapsulated key, and `wrapped_key` is the 48-byte ciphertext with its tag. Every
component of `aad` has a fixed width, so plain concatenation is unambiguous.

The 48 bytes of `wrapped_key` are a 32-byte content key and a 16-byte tag, so a successful HPKE
open always yields 32 bytes. The length check in step 8 is defensive.

The recipient key is the key whose SHA-256 is `browser_recipient_key_id`. The browser finds its
entry by key ID **and** device ID, both from its own store. If one matches and the other does not,
the entry does not count, and the result is `recipient.missing`.

## 5. Content

- The plaintext is the mirror JSON in UTF-8.
- It is compressed with raw DEFLATE (RFC 1951). That is `COMPRESSION_ZLIB` on iOS, `compress/flate`
  in Go and `deflate-raw` in browsers.
- A reader inflates exactly one complete DEFLATE stream. Bytes after the final block, and a stream
  that ends before its final block, are `content.inflate_failed`. A browser's `DecompressionStream`
  rejects trailing bytes by itself. Go's `compress/flate` reader does not, so a Go reader MUST check
  for them.
- `ciphertext` is AES-256-GCM(content key, `nonce`, aad, compressed bytes), with the 16-byte tag
  at the end. Here `aad = ASCII("LNWEB-MIRROR-CONTENT-v1") || uint32_be(H) || header`.

The content key is 32 random bytes and the nonce is 12 random bytes, new for every envelope.

**What is canonical.** Only the header is byte-canonical. The content JSON is not: Go and Swift
escape differently and may order members differently. Nothing compares content bytes across
implementations. Vectors and tests compare parsed values. The phone's digest of its own
plaintext (`last_digest`) is the phone's private business.

## 6. Signature

ECDSA P-256 with SHA-256, written as raw `r || s`, 32 bytes each, big-endian, over:

```text
ASCII("LNWEB-MIRROR-SIG-v1") || envelope[8 : len(envelope) - 64]
```

That covers both length prefixes, the header and the ciphertext exactly as they appear. A verifier
accepts any valid signature, high-S or low-S. A verifier MUST reject an `r` or `s` that is zero or
not below the group order. The key is the phone's pinned signing public key.

## 7. Validation order

The first failure wins, and its code is part of the contract.

1. `envelope.malformed`: too short, wrong magic, `H` or `C` out of range, or wrong total length.
2. `header.malformed`: not ASCII, not a JSON object, wrong member set, a wrong type, or a wrong
   value format (including a count, length or range this document sets, and a minor above 1000).
   Then `header.not_canonical`: the re-encoding differs from the received bytes. The two phases
   are defined in section 3. This step checks the format of `v`, `mirror_schema_major` and
   `protocol` and not their values.
3. `header.unsupported`: `v`, `protocol` or `mirror_schema_major` is not a supported value (a
   well-formed `v` of 2 is here, not in step 2).
4. `header.wrong_installation` and `header.wrong_phone_key`, checked against the pins.
   `phone_signing_key_id` MUST equal the SHA-256 of the pinned signing public key.
5. `signature.invalid`.
6. `version.rollback`: the version is lower than the highest the reader has seen.
   `version.replay`: the same version with bytes that differ from the cached envelope. The same
   version with identical bytes is a no-op, not an error.
7. `recipient.missing`: no entry has this browser's key ID and device ID.
8. `recipient.open_failed`: HPKE fails, or the plaintext is not 32 bytes.
9. `content.open_failed`: AES-GCM fails.
10. `content.inflate_failed`: the compressed bytes are not one valid, complete DEFLATE stream
    (invalid data, a stream that ends before its final block, or bytes after the final block).
    `content.length_mismatch`: the inflated length differs from `content_length`, including a
    valid stream that ends short. Inflation MUST stop at `content_length + 1` bytes, and output
    that reaches that size is `content.length_mismatch` even if the stream would have failed
    later. A decompression bomb therefore never gets further.
11. `mirror.malformed`: JSON, shape, member set or types. `mirror.constraint`: a SQLite load
    failure, reported with the table and the row index.

The browser stores the highest version seen after step 5 passes, whatever happens later.

**The server.** The server runs steps 1 to 5 on `PUT`, using the claimed installation and phone
key as its pins, and then checks that the version is greater than the stored one (`412
version_conflict`, see [`api.md`](api.md)). It reads nothing inside the ciphertext. The step 6
rules about a cached envelope are the browser's.

## Constants

| Name | Value or meaning |
|---|---|
| Magic | `LNWEBMV1` |
| `v` / `protocol` | `1` / `"ln-web-mirror"` |
| Header members | `content_length`, `created_at_ms`, `installation_id`, `mirror_schema_major`, `mirror_schema_minor`, `nonce`, `phone_signing_key_id`, `protocol`, `recipients`, `v`, `version` |
| Recipient members | `browser_device_id`, `browser_recipient_key_id`, `enc`, `wrapped_key` |
| HPKE suite | KEM `0x0010`, KDF `0x0001`, AEAD `0x0002`, base mode |
| Domain strings | `LNWEB-MIRROR-KEY-v1`, `LNWEB-MIRROR-KEY-AAD-v1`, `LNWEB-MIRROR-CONTENT-v1`, `LNWEB-MIRROR-SIG-v1`, `LNWEBMV1` |
| Sizes | `H` 1 to 16 384; `C` 17 to 16 MiB; `content_length` 2 to 64 MiB; nonce 12; `enc` 65; `wrapped_key` 48; signature 64; recipients 1 to 16 |
| Error codes | `envelope.malformed`, `header.malformed`, `header.not_canonical`, `header.unsupported`, `header.wrong_installation`, `header.wrong_phone_key`, `signature.invalid`, `version.rollback`, `version.replay`, `recipient.missing`, `recipient.open_failed`, `content.open_failed`, `content.inflate_failed`, `content.length_mismatch`, `mirror.malformed`, `mirror.constraint` |
