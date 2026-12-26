# Conventions

> **Status: frozen.** Protocol version 1 conventions and domain strings.

Rules shared by every ln-web spec document. The words MUST, MUST NOT, SHOULD and MAY are normative.
A conforming implementation follows every MUST. There are three: Go (the reference, which also
runs the server), the browser (TypeScript, WebCrypto) and the iPhone app (Swift, CryptoKit).

## 1. JSON

- Every web-pair payload and every API request body is UTF-8 JSON holding one object of at most
  16 KiB, with no byte order mark.
- Go and Swift MUST reject unknown members, missing members, duplicate members and trailing data.
- The browser parses with `JSON.parse` and MUST check the exact member set. It cannot see
  duplicates. That is safe, because every check the browser relies on runs over parsed values (the
  MAC) or over exact bytes (the envelope header's canonical form, which rejects duplicates).
- No payload member is ever `null`, unless a document says so. Mirror rows use `null` for NULL.

## 2. Integers

A JSON integer is a number with no fraction and no exponent, within plus or minus
(2^53 - 1). A reader MUST reject `1.0`, `1e3`, `-0` and anything outside the range.

## 3. Binary values

Binary values are RFC 4648 base64url without padding. They are canonical: decoding and re-encoding
MUST give the same text. Each field has one fixed length. A reader MUST reject padding, the
standard alphabet (`+` and `/`), whitespace and non-zero trailing bits.

## 4. Identifiers

- **Protocol UUIDs** are lowercase, hyphenated, canonical text. This covers the installation ID,
  device IDs and inbox item IDs, and nothing else. The server mints the first two as version 4. A
  browser mints an item ID as version 4 ([`inbox.md`](inbox.md)). Readers check the text format and
  do not check the version nibble.
- **Pairing IDs** and **tokens** are 32 random bytes, written as 43 characters of base64url.
- **Key IDs** are the SHA-256 of a public key's 65 bytes, written as 43 characters of base64url
  in JSON and used as 32 raw bytes in framing and AAD.
- **Mirror row keys** are not protocol UUIDs. They are the text the app stores, which is Swift's
  upper-case `uuidString` for most rows, and longer import IDs for some imported rows. A proposal
  carries them as 1 to 128 bytes of printable ASCII ([`inbox.md`](inbox.md), part 2).
  [`mirror.md`](mirror.md) says how a reader treats them.

## 5. P-256 public keys

A public key is the 65-byte SEC 1 uncompressed point `0x04 || X || Y`. It MUST lie on the curve.
Compressed points, the point at infinity and any other length MUST be rejected. Keys are written
as 87 characters of base64url.

## 6. Origin

An origin is `https://` followed by a lowercase DNS name with at least one dot and no trailing dot.
It has no port, path (not even `/`), query, fragment or userinfo. Test tools (`phonesim`, the
browser test suite) also accept `http://localhost:<port>` and `http://127.0.0.1:<port>`. The app
MUST accept `https` only.

## 7. Browser label

A browser label is 1 to 64 bytes of printable ASCII (0x20 to 0x7E) with no leading or trailing
space. A browser MUST send one of these values and no other, so that no implementation needs
Unicode normalization:

`Safari on Mac`, `Firefox on Mac`, `Chrome on Mac`, `Chrome on iPad`, `Safari on iPad`,
`Web browser`.

A server and a phone MUST accept any label that meets the first rule. They display it as text.

## 8. Time

Time is an integer count of milliseconds since the Unix epoch, UTC. Members that carry it end in
`_ms`.

## 9. Framing and canonical text

```text
frame(x) = uint32_be(len(x)) || x
```

When a value enters a frame, its canonical text is:

- an integer: its minimal ASCII decimal;
- a UUID: its lowercase text;
- binary: its canonical base64url text, not the raw bytes;
- any other text: its UTF-8 bytes. Every such field in v1 is ASCII.

Canonical payloads are the concatenation of framed values in the order a document lists. JSON
member order and JSON whitespace never enter a transcript.

## 10. Domain strings

Domain strings are ASCII with no terminator. The table below is the only list. No string is reused
for a second purpose, and a new string needs a new row.

## Constants

| String | Where it is used | Purpose |
|---|---|---|
| `LNWEB-PAIR-CONFIRM-v1` | web-pair | Prefix of the pairing MAC input. |
| `LNWEB-MIRROR-KEY-v1` | envelope | HPKE `info` for the per-recipient key wrap. |
| `LNWEB-MIRROR-KEY-AAD-v1` | envelope | Prefix of the HPKE AAD for the key wrap. |
| `LNWEB-MIRROR-CONTENT-v1` | envelope | Prefix of the AES-GCM AAD for the content. |
| `LNWEB-MIRROR-SIG-v1` | envelope | Prefix of the signed bytes of an envelope. |
| `LNWEB-UNLOCK-v1` | web-pair, browser keystore | HKDF `info` that turns the passkey's PRF output into the wrapping key. |
| `LNWEB-KEYWRAP-v1/recipient` | web-pair, browser keystore | AES-GCM additional data for the wrapped browser recipient key. |
| `LNWEB-KEYWRAP-v1/signing` | web-pair, browser keystore | AES-GCM additional data for the wrapped browser signing key. |
| `LNWEBMV1` | envelope | The 8-byte magic that opens a mirror envelope. |
| `LNWEBIV1` | inbox | The 8-byte magic that opens an inbox item. |
| `LNWEB-INBOX-v1` | inbox | HPKE `info` for an inbox item. |
| `LNWEB-INBOX-AAD-v1` | inbox | Prefix of the HPKE AAD for an inbox item. |
| `LNWEB-INBOX-SIG-v1` | inbox | Prefix of the signed bytes of an inbox item. |
| `LNWEB-OUTBOX-v1` | web-pair, browser outbox | HPKE `info` for the browser's own copy of a proposal. |
| `LNWEB-OUTBOX-AAD-v1` | web-pair, browser outbox | Prefix of the HPKE AAD for that copy. |
| `LNWEB-TOKEN-v1` | web-pair, browser keystore | HPKE `info` for the browser's stored bearer token. |
| `LNWEB-TOKEN-AAD-v1` | web-pair, browser keystore | Prefix of the HPKE AAD for that token. |
| `LNWEBFV1` | inbox | The 8-byte magic that opens a file body. |
| `LNWEB-FILE-AAD-v1` | inbox | Prefix of the AES-GCM AAD for a file body. |

Fixed identifier values (`protocol`, `v`) are listed in the Constants table of the document that
uses them.

## 11. Errors

Every document that rejects input names its codes in its Constants table. A code is a stable
lowercase ASCII string. It is part of the contract. Error codes are not translated, and user
interfaces map them to catalog strings.
