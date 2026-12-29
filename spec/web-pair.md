# web-pair v1: claim and pairing

> **Status: frozen.** Pairing and browser key-storage specification version 1. Part 3 is local to the
> browser. It is not a wire format, but its domain strings are frozen with the rest.

This document covers how the phone claims an installation, how it pairs a browser, and how a
browser stores its keys. [`conventions.md`](conventions.md) defines the encodings, and
[`api.md`](api.md) defines the routes and statuses.

Any incompatible change needs a new `v` and new `protocol` strings. A reader MUST reject an
unknown `v` or `protocol`. There is no negotiation and no downgrade.

## 1. Claim

An installation starts unclaimed. The first phone to present the setup token claims it.

1. **Setup token.** The server makes 32 random bytes and stores only their SHA-256. It logs the
   setup address `https://<public-host>/#setup=<setup_token>` once (or
   `http://localhost:<port>/#setup=<setup_token>` when `--public-host` is not set). Every start of an unclaimed
   installation makes a fresh token and replaces the old hash. Wipe and reset do the same. A token
   expires one hour after it was made. An expired token is a wrong one (`401 bad_setup_token`), and
   a restart makes the next.
2. **Claim QR code.** A page opened with `#setup=` MUST first remove the fragment with
   `history.replaceState`. It then shows a QR code and the same text with a copy button. The text
   is this object, with members in this order and no whitespace:

   ```json
   {"origin":"<origin>","protocol":"ln-web-claim","setup_token":"<43 characters>","v":1}
   ```

3. **Claim request.** The phone validates the text, then sends `POST /v1/claim`:

   ```json
   {"phone_inbox_public_key":"<87 characters>","phone_signing_public_key":"<87 characters>","protocol":"ln-web-claim","setup_token":"<43 characters>","v":1}
   ```

   The response is `200` with `{"installation_id","phone_device_id","token"}`. The token is 32
   random bytes. The server stores only its SHA-256.
4. **Pinning.** The phone pins the origin and the installation ID, and keeps the token in the
   Keychain. The phone MUST send no `Origin` header.

The server MUST compare token hashes in constant time. On claim it checks, in order: the payload
(`422 invalid_payload`), then whether the installation is claimed (`409 already_claimed`), then
the setup token (`401 bad_setup_token`).

The inbox key is a P-256 key-agreement key used to seal inbox items. The signing
key is an ECDSA P-256 key. It signs snapshots.

## 2. Pairing

A browser that is already enrolled (it has its passkey and its wrapped keys, part 3) pairs with
the phone like this.

1. **Start.** The browser sends `POST /v1/pair/start` with no credentials:

   ```json
   {"browser_label":"Safari on Mac","browser_recipient_public_key":"<87 characters>","browser_signing_public_key":"<87 characters>","protocol":"ln-web-pair","v":1}
   ```

   The response is `200` with `{"browser_device_id","expires_at_ms","pairing_id","token"}`.
   The server mints the device ID. The pairing ID is 32 random bytes.
2. **Pending browsers.** At this point the browser is **pending**, and it exists only in the
   server's memory, inside its pairing session. Its row is inserted into `devices` at
   completion and not before. Its token works only on `GET /v1/pair/{pairing_id}/status` and
   `DELETE /v1/pair/{pairing_id}` for its own session. A session expires after 10 minutes,
   completes at most once, and leaves nothing behind when it expires or is cancelled. A restart
   cancels every session.
3. **Limits.** The server holds at most 8 waiting sessions. A ninth start answers
   `429 rate_limited`. It holds at most 16 browsers. Start checks that active browsers plus
   waiting sessions are fewer than 16, and answers `409 too_many_devices` otherwise. Completion
   checks that active browsers are fewer than 16, and answers `409 too_many_devices` otherwise.
   A revoked browser does not count.
4. **Pairing QR code.** The browser makes a 32-byte `pairing_secret` and MUST NOT send it to the
   server. It shows a QR code and the same text, copyable. The text is this object, with members
   in this order and no whitespace:

   ```json
   {"browser_device_id":"<uuid>","browser_label":"<label>","browser_recipient_public_key":"<87 characters>","browser_signing_public_key":"<87 characters>","origin":"<origin>","pairing_id":"<43 characters>","pairing_secret":"<43 characters>","protocol":"ln-web-pair","v":1}
   ```

   The QR code carries the browser's full public keys, so the phone needs no server round trip
   to learn them.
5. **Phone checks.** The phone scans the code and validates every member. The origin MUST equal
   its pinned origin, otherwise the error is `pair.origin_mismatch`. The phone shows
   "Pair <label>?" and runs device-owner authentication. It then builds the phone payload:

   ```json
   {"installation_id":"<uuid>","phone_device_id":"<uuid>","phone_inbox_public_key":"<87 characters>","phone_signing_public_key":"<87 characters>","protocol":"ln-web-pair","v":1}
   ```

   It computes the MAC (below) and sends `POST /v1/pair/{pairing_id}/complete` with
   `{"confirmation_mac":"<43 characters>","phone":{ ... }}`. Authentication is the phone's token.
   The MAC is 43 characters of canonical base64url that decode to 32 bytes. The server checks that
   and answers `422 invalid_payload` otherwise.
6. **Server checks.** The server checks that the session is waiting and that the phone payload
   equals the registered phone. Equality is on decoded values: UUID text and key bytes. It is
   not on the JSON bytes. The server MUST NOT require the payload members to arrive in a
   particular order, and MUST apply the strict-JSON rules of the conventions. It then inserts
   the browser into `devices`, activates the token, and marks the session completed. It cannot
   check the MAC and MUST NOT try.
7. **Browser polling.** The browser polls `GET /v1/pair/{pairing_id}/status` every second with
   its token. The answers are:

   ```json
   {"state":"waiting"}
   {"confirmation_mac":"<43 characters>","phone":{ ... },"state":"completed"}
   {"state":"cancelled"}
   ```

   and `404 pairing_expired` once the session is gone. After completion the token is an ordinary
   active browser token, and it still reads the status. A completed or cancelled session stays
   readable, any number of times, for 120 seconds after it ended. Then the answer is
   `404 pairing_expired`. A waiting session that reaches 10 minutes answers
   `404 pairing_expired` too. Completed and cancelled sessions do not count towards the limit of
   8 waiting sessions.
8. **Pinning.** The browser validates the phone payload, then verifies the MAC. Only then does
   it pin the installation ID, the phone's device ID and both phone keys. If the MAC check
   fails, it shows an error, calls `DELETE /v1/devices/self` and erases everything, so the next
   attempt starts with new keys.
9. **Cancelling.** Either side may send `DELETE /v1/pair/{pairing_id}`: the phone with its
   token, the browser with its pending token. The answer is `204`.

### The MAC

```text
canonical_browser = frame(v) || frame(protocol) || frame(origin) || frame(pairing_id)
                 || frame(browser_device_id) || frame(browser_label)
                 || frame(browser_recipient_public_key) || frame(browser_signing_public_key)
canonical_phone   = frame(v) || frame(protocol) || frame(installation_id) || frame(phone_device_id)
                 || frame(phone_signing_public_key) || frame(phone_inbox_public_key)
mac_input         = ASCII("LNWEB-PAIR-CONFIRM-v1") || frame(canonical_browser) || frame(canonical_phone)
confirmation_mac  = HMAC-SHA256(key = the raw 32-byte pairing_secret, mac_input)
```

Each framed value is the field's canonical text (conventions, section 9): keys and the pairing ID
as base64url text, UUIDs as lowercase text, `v` as `1`. Note the phone's member order in
`canonical_phone`: signing key first, then inbox key. It differs from the JSON member order.

The browser MUST compare the MAC in constant time. It builds `canonical_phone` from the phone
payload it received, not from anything it stored earlier.

### Why a secret, not a short code

A short code that both screens show and the owner compares can be beaten over the server path.
The server sees the browser's keys and the phone's keys before it passes the phone's keys on. It
can generate substitute phone keys until its own six digits equal the real ones, about a million
tries. The QR code never passes through the server. The MAC proves that the sender of the phone
payload saw the QR code, and so a substituted key fails every time.

### Payload error codes

Shared by all three implementations, in this check order for each payload: `payload.malformed`
(JSON, member set or types), `payload.unsupported` (`v` or `protocol`), then the member checks
`payload.bad_origin`, `payload.bad_key` (not a valid point), `payload.bad_label`, `payload.bad_id`,
`payload.bad_secret`, `payload.bad_token`, `payload.bad_mac` (a `confirmation_mac` that is not 43
characters of canonical base64url decoding to 32 bytes; it applies to the complete request and to
the completed status answer that the browser validates). Pairing adds `pair.origin_mismatch` and
`pair.mac_mismatch`, which is the code for a well-formed MAC that does not verify. Member checks run in the order the members appear in that payload's JSON text in this
document (alphabetical), and the first failure wins. In a complete request and a completed status
answer, the nested `phone` object's member set and types are checked (`payload.malformed`) before
`confirmation_mac`, and the phone's member values are checked after it.

## 3. Browser storage and key wrap (local, not a wire format)

This part is not exchanged with any other party. It is frozen because the domain strings and
the layouts below protect the browser's private keys, and because two implementations of the
browser could otherwise not read each other's stores.

The browser uses one IndexedDB database named `ln-web`, at version 2, with three object stores:
`device`, `mirror`, and `outbox`. An older version 1 database upgrades in place by creating `outbox`
and keeping the other two stores as they are. The database holds no plaintext ledger data anywhere.

**`device`**, one record under the key `"self"`:

| Member | Meaning |
|---|---|
| `stage` | `"enrolled"` or `"paired"` |
| `credentialId`, `prfSalt`, `label` | the passkey credential ID; 32 random bytes used as the PRF `eval.first` input; the browser label |
| `recipientPublicKey`, `signingPublicKey` | 65 bytes each |
| `wrappedRecipientKey`, `wrappedSigningKey` | each `{iv, bytes}`: the private key as `pkcs8`, wrapped with AES-256-GCM, additional data `ASCII("LNWEB-KEYWRAP-v1/recipient")` or `ASCII("LNWEB-KEYWRAP-v1/signing")` |
| once paired: `origin`, `installationId`, `deviceId`, `sealedToken`, `phoneDeviceId`, `phoneSigningPublicKey`, `phoneInboxPublicKey`, `pairedAtMs` | the pins, and the bearer token as `{enc, ciphertext}` |

The bearer token's 43 characters are sealed with HPKE to the browser's own recipient key (base mode,
the suite of the envelope, one message), with `info = ASCII("LNWEB-TOKEN-v1")` and
`aad = ASCII("LNWEB-TOKEN-AAD-v1") || 0x00 || deviceId || 0x00 || installationId`, both IDs as 36
ASCII bytes. `enc` is 65 bytes and `ciphertext` 59. The worker opens it at unlock, and the token in
clear exists only in the page's memory while the browser is unlocked. Earlier builds stored `token`
in clear instead. A browser that finds one at unlock replaces it with `sealedToken`.

A pairing in progress lives in memory only. Reloading the page starts again, and the old session
expires.

**`mirror`**, two records. Under the key `"latest"`: `highestVersion`, `envelope` (the ciphertext),
`envelopeVersion`, `createdAtMs` and `interfaceLanguage`. The language is not secret, and it lets
the lock screen use the phone's language. Under the key `"withdrawn"`: a list of
`{itemId, withdrawnAtMs}`, the last 1,000 items the browser withdrew or replaced. The browser tells
the phone about them ([`inbox.md`](inbox.md), part 8). `carriedBy` is the ID of the last item that
named one, and `known` is `true` once the phone decided that item; both are absent before. Withdrawal
is best effort, so when a snapshot reports a listed item as `applied`, the browser tells the user and
drops it from the list.

**`outbox`** (version 2), one record per item the browser has proposed, keyed by `itemId`. It
lets the browser show its entries again after a reload or a relock, and it holds no plaintext: the
signed item can only be opened by the phone, and the browser's own copy of the proposal is sealed
to the browser's recipient key.

| Member | Meaning |
|---|---|
| `itemId` | the item's UUID, as in the header |
| `createdAtMs`, `updatedAtMs` | the header's `created_at_ms`; the time of the last state change |
| `state` | `queued` (stored, not yet accepted by the server), `sent` (the server accepted it), `processed` (no longer on the server and no result yet), `withdrawn`, `declined`, `invalid`, `failed` (the server refused it for good), and `conflicted` (the phone kept its own version of the transaction, because the change no longer held) |
| `reason` | for `invalid`, the result's reason; for `failed`, the server's error code; otherwise `null`, `conflicted` included |
| `item` | the signed item bytes ([`inbox.md`](inbox.md), part 1) |
| `local` | `{enc, ciphertext}`: the proposal JSON, without an `inbox.withdraw` around it, sealed with HPKE to the browser's own recipient key (base mode, the suite of the envelope, one message) |

The local copy is sealed with `info = ASCII("LNWEB-OUTBOX-v1")` and
`aad = ASCII("LNWEB-OUTBOX-AAD-v1") || item_id as 36 ASCII bytes || installation_id as 16 raw bytes`.
`enc` is 65 bytes. Every component of the AAD after the prefix has a fixed width, so plain
concatenation is unambiguous. The worker opens a `local` copy only after unlock, with the recipient
key it unwrapped.

- An `applied` result deletes the record. `declined` and `invalid` results update it. A
  `conflicted` result sets the state `conflicted`; the browser then offers "Edit again" (a new
  change built from the current mirror) and "Dismiss" (deletes the record). A record's kind is not
  a member: the browser reads it from the local copy after unlock, as it reads the proposal.
  IndexedDB stays at version 2 and no store changes.
- A record can hold a `file.import` proposal ([`inbox.md`](inbox.md), part 7).
  Its local copy holds the proposal, the file's name and its body key included, and never the
  file's bytes: the encrypted body is only on the server. The browser stores the record only after
  the server has accepted the body. No store changes.
- Locking leaves the outbox in place. Erasing clears it.

**The wrapping key.** HKDF-SHA256 with the 32-byte PRF output as input key material, an empty
salt and `info = ASCII("LNWEB-UNLOCK-v1")`, giving an AES-256-GCM key. The key is non-extractable,
with the usages `wrapKey` and `unwrapKey` at enrollment and `unwrapKey` only at unlock. The browser
MUST zero the PRF bytes after import. A browser whose passkey gives no 32-byte PRF output MUST NOT
be enrolled, and no weaker fallback exists (D2).

**Who does what.** WebAuthn runs on the main thread, which derives the wrapping key and posts the
`CryptoKey` to the worker. The worker reads the wrapped keys from IndexedDB, unwraps them as
non-extractable keys (`deriveBits` for the recipient key, `sign` for the signing key), and holds
them in memory until it is terminated. A key pair is generated extractable only long enough to
wrap it.

**Locking.** After 15 minutes without pointer, keyboard, wheel or touch input, the page locks. A
hidden tab counts as idle. Locking terminates the worker and drops the UI state. Closing the tab
locks too.

**Erasing.** A browser erases its whole local state (every store, the outbox included) on
`unknown_device`, `device_revoked`, the `device.revoked` or `installation.wiped` event, or a failed
MAC check. It MUST NOT erase on a network error or a `5xx`.

## Constants

| Name | Value or meaning |
|---|---|
| `v` | `1` |
| `protocol` | `"ln-web-claim"` (claim), `"ln-web-pair"` (pairing) |
| Claim QR members | `origin`, `protocol`, `setup_token`, `v` |
| Claim request members | `phone_inbox_public_key`, `phone_signing_public_key`, `protocol`, `setup_token`, `v` |
| Claim response members | `installation_id`, `phone_device_id`, `token` |
| Pair start request members | `browser_label`, `browser_recipient_public_key`, `browser_signing_public_key`, `protocol`, `v` |
| Pair start response members | `browser_device_id`, `expires_at_ms`, `pairing_id`, `token` |
| Pairing QR members | `browser_device_id`, `browser_label`, `browser_recipient_public_key`, `browser_signing_public_key`, `origin`, `pairing_id`, `pairing_secret`, `protocol`, `v` |
| Phone payload members | `installation_id`, `phone_device_id`, `phone_inbox_public_key`, `phone_signing_public_key`, `protocol`, `v` |
| Complete request members | `confirmation_mac`, `phone` |
| Status answer members | `state` (`waiting`, `completed`, `cancelled`); with `completed`: `confirmation_mac`, `phone` |
| Domain strings | `LNWEB-PAIR-CONFIRM-v1`, `LNWEB-UNLOCK-v1`, `LNWEB-KEYWRAP-v1/recipient`, `LNWEB-KEYWRAP-v1/signing`, `LNWEB-OUTBOX-v1`, `LNWEB-OUTBOX-AAD-v1`, `LNWEB-TOKEN-v1`, `LNWEB-TOKEN-AAD-v1` |
| IndexedDB | database `ln-web` version 2 (version 1 had the first two stores); stores `device` (key `self`), `mirror` (keys `latest` and `withdrawn`) and `outbox` (key `itemId`) |
| Outbox record members | `itemId`, `createdAtMs`, `updatedAtMs`, `state`, `reason`, `item`, `local` (`enc`, `ciphertext`) |
| Outbox states | `queued`, `sent`, `processed`, `withdrawn`, `declined`, `invalid`, `failed`, `conflicted` |
| Lifetimes and limits | setup token 1 hour; session 10 minutes; completed or cancelled session readable 120 s; 8 waiting sessions; 16 browsers; idle lock 15 minutes; poll every 1 s |
| Payload error codes | `payload.malformed`, `payload.unsupported`, `payload.bad_origin`, `payload.bad_key`, `payload.bad_label`, `payload.bad_id`, `payload.bad_secret`, `payload.bad_token`, `payload.bad_mac`, `pair.origin_mismatch`, `pair.mac_mismatch` |
