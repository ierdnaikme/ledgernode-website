# HTTP API v1

> **Status: frozen.** API version 1.

The server is a mailbox with a "latest snapshot" slot and an inbox of encrypted items. It never
encrypts, decrypts or parses financial data. This document is the complete HTTP surface. Nothing
else is added. [`conventions.md`](conventions.md) defines the encodings,
[`web-pair.md`](web-pair.md) the claim and pairing payloads, [`envelope.md`](envelope.md) the
snapshot and [`inbox.md`](inbox.md) the inbox item.

## 1. Routes

| Route | Caller and authentication | Body cap | Rate class |
|---|---|---|---|
| `GET /healthz` | anyone; loopback `Host` only | none | none |
| `GET /v1/status` | anyone | none | default |
| `POST /v1/claim` | phone; setup token in the body | 4 KiB | strict |
| `POST /v1/pair/start` | browser; none | 4 KiB | strict |
| `GET /v1/pair/{id}/status` | browser; its token (pending, or active after completion) | none | default |
| `POST /v1/pair/{id}/complete` | phone token | 4 KiB | default |
| `DELETE /v1/pair/{id}` | phone token, or that session's browser token | none | default |
| `PUT /v1/snapshot` | phone token; `If-Match: "N"`, or `If-None-Match: *` for the first | 16 MiB + 32 KiB | default |
| `GET /v1/snapshot` | active browser token | none | default |
| `GET /v1/events` | active browser token | none | default |
| `GET /v1/devices` | phone token | none | default |
| `DELETE /v1/devices/{id}` | phone token | none | default |
| `DELETE /v1/devices/self` | active browser token | none | default |
| `POST /v1/wipe` | phone token | empty | default |
| `POST /v1/inbox` | active browser token; body `application/octet-stream`, the item | 16 KiB | inbox |
| `GET /v1/inbox/mine` | active browser token | none | default |
| `DELETE /v1/inbox/{id}` | active browser token; its own items only | none | inbox |
| `GET /v1/inbox` | phone token | none | default |
| `POST /v1/inbox/{id}/ack` | phone token | empty | inbox |
| `PUT /v1/inbox/{id}/file` | active browser token; body `application/octet-stream`, the file body | 16 MiB + 24 bytes | inbox |
| `GET /v1/inbox/{id}/file` | phone token | none | default |

`{id}` in `/v1/pair/{id}` is a pairing ID (43 characters of base64url). In `/v1/devices/{id}` it is
a device ID (UUID). In `/v1/inbox/{id}`, `/v1/inbox/{id}/ack` and
`/v1/inbox/{id}/file` it is an item ID (UUID). A malformed ID answers `404 not_found`. The
literals `self` and `mine` are not UUIDs, so they cannot clash: `GET /v1/inbox/mine` is the list,
and a malformed ID is never read as `mine`. A path that is served, `/v1/inbox/mine` included, used
with another method answers `405 method_not_allowed` (`DELETE /v1/inbox/mine` answers `405` with
`Allow: GET`, as `GET /v1/devices/self` does). The file path serves two methods, so
`POST /v1/inbox/{id}/file` answers `405` with `Allow: GET, PUT`.

Nothing is reserved: every route the API has is in the table above.

Any other path under `/v1/` answers `404 not_found`. `HEAD` is allowed on `GET /v1/status` and
`GET /healthz` only, where it answers like `GET` without a body. On every other `/v1/` route,
`HEAD` answers `405 method_not_allowed` (Go's `ServeMux` would otherwise match `HEAD` to a `GET`
pattern, so the server needs an explicit route for it). A served path used with another method
answers `405 method_not_allowed` with an `Allow` header. This holds in every state. Paths outside
`/v1/` serve the web app and accept `GET` and `HEAD` only.

## 2. Common rules

**Requests.** Request bodies are `application/json`, except the snapshot, the inbox item and the
file body, which are `application/octet-stream`. A
wrong type answers `415 unsupported_media_type`. A body over the cap answers
`413 payload_too_large`. A malformed body, or an unknown, missing or duplicate member,
answers `400 bad_request` (the strict-JSON rule of the conventions). A well-formed body with a bad
value answers `422 invalid_payload`. Routes marked "none" for the body reject any body with
`400 bad_request`. Duplicate `Content-Type` or `Authorization` headers answer `400 bad_request`.

**Authorization.** `Authorization: Bearer <token>`, where the token is 43 characters of base64url.
The server stores only the SHA-256 of a token. Failures answer, in this order:

- no header, or a malformed one: `401 unauthorized`;
- a token the server does not know: `401 unknown_device`;
- a revoked browser's token: `401 device_revoked`;
- a valid token of the wrong kind for the route (a phone token on a browser route, a browser
  token on a phone route, or a pending token anywhere but its own session's status and cancel
  routes): `403 forbidden`.

**`Origin`.** A request that carries an `Origin` header MUST carry the server's own origin, or
`403 forbidden_origin` follows. In production the server's origin is
`https://<public-host>`. Without `--public-host`, loopback origins are accepted on loopback hosts
instead. The phone sends no `Origin`.

**`Host`.** Without `--public-host`, the server accepts only the loopback
hosts `127.0.0.1`, `::1` and `localhost`, and answers `421 misdirected` to any other, and to any
request that carries `Tailscale-User-Login` with a loopback host. With the option, the server
accepts only `<public-host>` and `<public-host>:443`. `GET /healthz` is the exception: with or
without the option, it answers only on a loopback host and only without `Tailscale-User-Login`.
A server that listens on a Unix socket, which needs `--public-host`, applies these rules to
`X-Forwarded-Host` instead: `tailscale serve` sends `Host: localhost` to a socket and writes the host
its caller used in that header, in place of anything the caller wrote there. It must appear exactly
once and name the public host. A request without it is not from `tailscale serve` and gets
`GET /healthz` only.

**Rate limits.** The classes are "strict", 6 requests a minute, "default", 120, and
"inbox", 600, per key and per class. The `inbox` class covers `POST /v1/inbox`,
`DELETE /v1/inbox/{id}` and `POST /v1/inbox/{id}/ack`, which no longer count against `default`;
every other route keeps the class the table in section 1 gives it. A bulk change is one item per
transaction, and the key is shared by the phone and every browser, so 120 a minute would throttle a
150-row action and then the phone's 150 acknowledgements. The key is `Tailscale-User-Login` when present, and otherwise the remote IP. In
production every request arrives through `tailscale serve`, so the connection's own IP would
put everyone in one bucket. On a Unix socket the remote IP is therefore the one that `tailscale serve`
writes in `X-Forwarded-For`; on a loopback port that header is ignored. Production SHOULD use the
socket: with Tailscale in userspace networking mode a device on the tailnet can connect to a loopback
port directly, past `tailscale serve`, and choose its own `Tailscale-User-Login` for each request.
Over the limit: `429 rate_limited`. The limiter is bounded in memory.
The `inbox` class also covers `PUT /v1/inbox/{id}/file`, so a file costs the browser
two requests of that class: its body and its item.

**Large transfers.** `PUT /v1/snapshot`, `GET /v1/snapshot`, `PUT /v1/inbox/{id}/file` and
`GET /v1/inbox/{id}/file` can each hold up to 16 MiB in memory, for minutes on a slow path. So the
server also limits how many are open at once: 3 per device, and 6 for all browsers together. The
phone has only its own limit, so browsers can never hold it up. A transfer over a limit waits up to
5 seconds for another to end, and then answers `429 rate_limited` with `Retry-After: 5`. The wait
comes after the checks of the token, the media type and the declared size, and before the server
reads the body. A `GET /v1/snapshot` that answers `304` or `404 no_snapshot` does not count.

**Every response,** errors included, carries `Cache-Control: no-store`, `Referrer-Policy:
no-referrer`, `X-Content-Type-Options: nosniff`, and a Content-Security-Policy that is exactly:

```text
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
```

JSON responses use `Content-Type: application/json`.

**Logging.** The server logs the method, the route pattern, the status and the duration. It MUST
NOT log tokens, request bodies, envelopes or `Authorization`. The one exception is the setup
address line ([`web-pair.md`](web-pair.md), section 1).

## 3. Errors

The body is `{"error":"<code>"}` and nothing else, with three exceptions:

- `412 version_conflict` adds `"current_version"`, an integer (0 when there is no snapshot);
- `422 invalid_envelope` adds `"reason"`, the envelope validation code ([`envelope.md`](envelope.md),
  section 7). The server runs steps 1 to 5 only, so the reason is one of `envelope.malformed`,
  `header.malformed`, `header.not_canonical`, `header.unsupported`, `header.wrong_installation`,
  `header.wrong_phone_key` and `signature.invalid`. It is not secret.
- `422 invalid_item` adds `"reason"`, the item validation code ([`inbox.md`](inbox.md), part 1).
  The server runs steps 1 to 5 only, so the reason is one of `item.malformed`, `header.malformed`,
  `header.not_canonical`, `header.unsupported`, `header.wrong_installation`,
  `header.wrong_phone_key`, `header.unknown_browser` and `signature.invalid`. It is not secret.

The closed set of codes:

| Status | Codes |
|---|---|
| 400 | `bad_request` |
| 401 | `unauthorized`, `unknown_device`, `device_revoked`, `bad_setup_token` |
| 403 | `forbidden`, `forbidden_origin` |
| 404 | `not_found`, `pairing_expired`, `no_snapshot` |
| 405 | `method_not_allowed` |
| 409 | `already_claimed`, `not_claimed`, `too_many_devices`, `pairing_state`, `inbox_full`, `item_conflict` |
| 412 | `version_conflict` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 421 | `misdirected` |
| 422 | `invalid_payload`, `invalid_envelope`, `invalid_item` |
| 428 | `precondition_required` |
| 429 | `rate_limited` |
| 500 | `internal` |

`spec/vectors/api-errors-v1.json` lists them for the Swift tests.

**Erasing.** A browser erases its whole local state when it gets `unknown_device` or
`device_revoked`, or the `device.revoked` or `installation.wiped` event. It never erases on
network errors or `5xx`.

## 4. Route details

Success statuses: `200` with a JSON body where this section names one, and `204` with no body
otherwise.

**`GET /healthz`** answers `200` with `{"status":"ok"}`.

**`GET /v1/status`** answers `200` with `{"state":"unclaimed"}` or `{"state":"claimed"}`.

**`POST /v1/claim`** is defined in [`web-pair.md`](web-pair.md), section 1. Response members:
`installation_id`, `phone_device_id`, `token`. Errors: `401 bad_setup_token`,
`409 already_claimed`, `422 invalid_payload`.

**`POST /v1/pair/start`** answers `409 not_claimed` on an unclaimed installation, and otherwise
as in [`web-pair.md`](web-pair.md), section 2: `200`, `409 too_many_devices`, `422 invalid_payload`,
`429 rate_limited`.

**`GET /v1/pair/{id}/status`** answers with the three states of web-pair section 2, or
`404 pairing_expired`. A token that does not belong to this session's browser answers
`403 forbidden`.

**`POST /v1/pair/{id}/complete`** answers `204`. Errors: `404 pairing_expired` (no such session,
or it expired), `409 pairing_state` (not waiting: already completed or cancelled),
`409 too_many_devices`, `422 invalid_payload` (the phone payload is malformed or does not equal
the registered phone).

**`DELETE /v1/pair/{id}`** answers `204`. A session that is already ended and still readable
answers `204` and is cancelled only if it was waiting. An unknown or expired session answers
`404 pairing_expired`.

**`PUT /v1/snapshot`** checks, in this order:

1. the phone token (`401`, `403`);
2. the precondition: neither header gives `428 precondition_required`; both give `400 bad_request`;
3. the media type and size (`415`, `413`);
4. the precondition against the stored version, `If-Match: "N"` meaning N equals the stored
   version, and `If-None-Match: *` meaning there is none: `412 version_conflict`;
5. envelope steps 1 to 5 against the claimed installation and phone signing key
   (`422 invalid_envelope` with `reason`);
6. a version greater than the stored one (`412 version_conflict`).

On success the server moves `latest` to `previous` and stores the new envelope in one
transaction, then notifies streams. The answer is `200` with `{"version":N}`. Concurrent `PUT`s
are serialized.

**`GET /v1/snapshot`** answers `200` with the stored envelope as `application/octet-stream` and
`ETag: "N"`. With `If-None-Match: "N"` for the stored version it answers `304` with no body.
`404 no_snapshot` when there is none.

**`GET /v1/devices`** answers `200` with a JSON array of browsers, active and revoked, in creation
order. The phone is not listed. Each element has exactly `device_id`, `label`,
`recipient_public_key`, `signing_public_key`, `created_at_ms`, `last_seen_at_ms` (integer or
`null`) and `revoked_at_ms` (integer or `null`).

**`DELETE /v1/devices/{id}`** revokes a browser and answers `204`. Revoking a browser that is
already revoked answers `204`. An unknown ID answers `404 not_found`. The phone's own ID answers
`403 forbidden`. The server sends `device.revoked` to that browser's streams.

**`DELETE /v1/devices/self`** revokes the calling browser and answers `204`.

**`POST /v1/wipe`** takes an empty body. It deletes every device, snapshot and pairing session,
sends `installation.wiped` to every stream, makes a new setup token, logs the setup address, and
leaves the installation unclaimed. The answer is `204`.

**`POST /v1/inbox`** stores one inbox item. It checks, in this order:

1. the token (`401`, `403`);
2. the media type and size (`415`, `413`);
3. item steps 1 to 5 ([`inbox.md`](inbox.md), part 1), against the claimed installation, the phone's
   inbox key and the authenticated browser (`422 invalid_item` with `reason`);
4. whether the same `item_id` is already stored. With identical bytes the answer is `200` with the
   same body as the first time. With different bytes it is `409 item_conflict`;
5. the caps: 256 waiting items for this browser and 256 in total (`409 inbox_full`).

On success the answer is `200` with `{"item_id","received_at_ms"}`. `received_at_ms` is the time the
server first stored the item. An `item_id` that was stored and then acknowledged or withdrawn is
not remembered, so posting it again stores it again: the phone, not the server, keeps the record
that an item was decided.

**`GET /v1/inbox/mine`** answers `200` with `{"items":[{"item_id","received_at_ms"}]}`: this
browser's waiting items, oldest first.

**`DELETE /v1/inbox/{id}`** answers `204` when it deleted this browser's waiting item, and
`404 not_found` when there is no such waiting item from this browser, another browser's item
included.

**`GET /v1/inbox`** answers `200` with `{"items":[{"item","item_id","received_at_ms"}]}`: every
waiting item, oldest first. `item` is the item in base64url without padding. It has no fixed length,
and its decoded size is at most 10,336 bytes. The answer is at most about 3.5 MB (256 items).

**`POST /v1/inbox/{id}/ack`** deletes the item and answers `204`. It also answers `204` for a
well-formed ID that is not stored, so the phone can acknowledge again after a crash.

"Oldest first" means in the order the server stored the items. Revoking a browser
(`DELETE /v1/devices/{id}` or `DELETE /v1/devices/self`) deletes that browser's waiting items in the
same step as the revocation, and `POST /v1/wipe` deletes every item. `lnweb reset` deletes them too.

Revoked browser rows are kept, so their tokens answer `device_revoked` and not `unknown_device`.
A wipe deletes them, and after a wipe every token answers `unknown_device`. `last_seen_at_ms` is
updated at most once a minute for each device.

### File bodies

A file dropped on the website travels as an inbox item plus an encrypted file body
([`inbox.md`](inbox.md), part 7). The browser uploads the body first, under the item ID it minted,
and posts the item after that. The server stores the body beside the item and reads nothing inside
it apart from its magic and its length. `POST /v1/inbox`, `GET /v1/inbox` and their answers are
unchanged: the server does not know which items have a body, and the phone learns about a file from
the proposal.

**`PUT /v1/inbox/{id}/file`** stores the file body for the item ID `{id}`. It checks, in this
order:

1. the token (`401`, `403`);
2. the media type and size (`415`; `413` over 16 MiB + 24 bytes);
3. the framing: a body shorter than 25 bytes, or one that does not start with `LNWEBFV1`, answers
   `422 invalid_payload`;
4. whether a body or a waiting item with that ID is already stored. A body with identical bytes from
   this browser answers `200` with the same answer as the first time. A body with different bytes, a
   body from another browser, or another browser's waiting item with that ID answers
   `409 item_conflict`;
5. the caps: with the new body, the bodies this browser has stored add up to at most 64 MiB
   (67,108,864 bytes), and all stored bodies to at most 128 MiB (134,217,728 bytes). There are also
   at most 256 stored bodies for this browser and 256 in total (`409 inbox_full`).

On success the answer is `200` with `{"item_id","received_at_ms"}`. `received_at_ms` is the time the
server first stored the body. A body that was stored and then deleted is not remembered, so uploading
it again stores it again. This browser's own waiting item with that ID does not stop the upload.

**`GET /v1/inbox/{id}/file`** answers `200` with the body as `application/octet-stream` when an item
with that ID is waiting and the browser that sent the item stored the body. It answers
`404 not_found` otherwise: no such item, no body, or a body from another browser.

**Deleting bodies.** A body is deleted with its item, in the same step:

- `POST /v1/inbox/{id}/ack` deletes the item and its body;
- `DELETE /v1/inbox/{id}` deletes this browser's waiting item and the body this browser stored under
  that ID. Its answers are unchanged: `204` when it deleted the item, `404 not_found` when there is
  no such waiting item from this browser;
- revoking a browser deletes every body that browser stored, `POST /v1/wipe` deletes every body, and
  `lnweb reset` deletes them too.

A body for which no waiting item with its ID exists, and which was stored more than 24 hours ago, is
deleted. The server has no scheduler: it deletes such bodies when it starts, and on every upload
before it checks the caps. The bodies of waiting items count against the caps for as long as their
items wait.

**Deadlines.** A 16 MiB body can take longer than the server-wide read and write timeouts over a
relayed tailnet path. The upload sets its own read deadline and the download its own write deadline,
each five minutes. A server-wide `ReadTimeout` or `WriteTimeout` MUST NOT cut them.

## 5. Events

`GET /v1/events` answers `200` with `Content-Type: text/event-stream`. The events are:

```text
event: snapshot.published
data: {"version":N}

event: device.revoked
data: {}

event: installation.wiped
data: {}
```

- There are no inbox events. The phone publishes a snapshot after it decides items, which sends
  `snapshot.published`. A browser that has items waiting asks `GET /v1/inbox/mine` after each
  snapshot it ingests, after each reconnect and after unlock.
- The server sends nothing when a stream opens. After every (re)connect the browser MUST fetch
  `GET /v1/snapshot` with `If-None-Match`, so a snapshot published while it was away is not
  missed.
- The server sends a `: ping` comment every 20 seconds and checks the stream's token again at each
  one. A reset or revocation made by another process closes the stream within one interval.
- A stream ends after `device.revoked` or `installation.wiped`.
- A device may hold at most 4 streams. Opening a fifth closes the oldest.
- Streams set their own write deadlines. A server-wide `WriteTimeout` MUST NOT cut a long-lived
  response.
- The browser reads the stream with `fetch`, so the token goes in a header and not in a cookie.
  It reconnects after 1, 2, 5, 10, then 30 seconds.

## Constants

| Name | Value or meaning |
|---|---|
| Routes | `GET /healthz`, `GET /v1/status`, `POST /v1/claim`, `POST /v1/pair/start`, `GET /v1/pair/{id}/status`, `POST /v1/pair/{id}/complete`, `DELETE /v1/pair/{id}`, `PUT /v1/snapshot`, `GET /v1/snapshot`, `GET /v1/events`, `GET /v1/devices`, `DELETE /v1/devices/{id}`, `DELETE /v1/devices/self`, `POST /v1/wipe`, `POST /v1/inbox`, `GET /v1/inbox/mine`, `DELETE /v1/inbox/{id}`, `GET /v1/inbox`, `POST /v1/inbox/{id}/ack`, `PUT /v1/inbox/{id}/file`, `GET /v1/inbox/{id}/file` |
| Rate classes | strict 6 per minute; default 120 per minute; inbox 600 per minute (`POST /v1/inbox`, `DELETE /v1/inbox/{id}`, `POST /v1/inbox/{id}/ack`, `PUT /v1/inbox/{id}/file`) |
| Large transfers open at once | 3 per device; 6 for all browsers together; wait at most 5 s, then `429 rate_limited` with `Retry-After: 5` |
| Body caps | 4 KiB (claim, pair start, pair complete); 16 MiB + 32 KiB (snapshot); 16 KiB (inbox item); 16 MiB + 24 bytes (file body) |
| Inbox limits | 256 waiting items per browser; 256 in total; item at most 10,336 bytes |
| File body limits | 25 bytes to 16 MiB + 24 bytes, starting with `LNWEBFV1`; stored bodies at most 64 MiB per browser and 128 MiB in total, and at most 256 bodies per browser and 256 in total; a body without a waiting item deleted 24 hours after it was stored; upload and download deadlines five minutes |
| Error members | `error`; with `version_conflict`: `current_version`; with `invalid_envelope` and `invalid_item`: `reason` |
| Error codes | `bad_request`, `unauthorized`, `unknown_device`, `device_revoked`, `bad_setup_token`, `forbidden`, `forbidden_origin`, `not_found`, `pairing_expired`, `no_snapshot`, `method_not_allowed`, `already_claimed`, `not_claimed`, `too_many_devices`, `pairing_state`, `inbox_full`, `item_conflict`, `version_conflict`, `payload_too_large`, `unsupported_media_type`, `misdirected`, `invalid_payload`, `invalid_envelope`, `invalid_item`, `precondition_required`, `rate_limited`, `internal` |
| Inbox answer members | `item_id`, `received_at_ms`; the phone's list adds `item`; the file upload answers with `item_id`, `received_at_ms` |
| Status members | `state` (`unclaimed`, `claimed`) |
| Health members | `status` |
| Snapshot answer members | `version` |
| Device list members | `device_id`, `label`, `recipient_public_key`, `signing_public_key`, `created_at_ms`, `last_seen_at_ms`, `revoked_at_ms` |
| Events | `snapshot.published` (`version`), `device.revoked`, `installation.wiped` |
| Event timing | ping every 20 s; 4 streams per device; reconnect 1, 2, 5, 10, 30 s |
| Headers | `Authorization`, `Origin`, `Host`, `Tailscale-User-Login`, `If-Match`, `If-None-Match`, `ETag`, `Cache-Control`, `Allow`, `Retry-After` |
