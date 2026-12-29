# Threat boundary

> **Status: frozen.** Shared threat boundary for protocol version 1. This is the shared
> wording the apps, the server's documentation and the privacy policy use. Product copy may be
> shorter. It may not claim more.

The constructions referenced here are in [`web-pair.md`](web-pair.md), [`envelope.md`](envelope.md),
[`mirror.md`](mirror.md) and [`inbox.md`](inbox.md). The decisions behind them are D1 to D10 in the proposal.

## 0. Terminology

| Term | Meaning | Do not call it |
|---|---|---|
| Installation | One ln-web server with its one phone and its paired browsers | Account, tenant |
| Mirror | The encrypted snapshot of the core ledger that the phone publishes | Backup, sync database |
| Inbox item | One encrypted, signed proposal, sent by a paired browser and waiting on the server for the phone: a new transaction, a change to one existing transaction, its deletion, the dismissal of its review reasons, or a file to import | Sync change, upload |
| File body | The encrypted bytes of a statement PDF or CSV file dropped on the website, stored on the server beside its inbox item until the phone acknowledges the item | Attachment, upload |
| Setup token | The one-time secret in the setup address that lets the first phone claim | Password, pairing code |
| Pairing secret | The one-time secret in a browser's pairing QR code | PIN, SAS |
| Pinned keys | The keys one side stored at pairing and checks every later message against | Trusted keys |
| Wrapped keys | The browser's private keys, encrypted under a key from the passkey's PRF output | Stored keys |

## 1. What the server sees

The server stores and relays ciphertext. It sees:

- how many browsers there are, and their labels (a short fixed list, such as "Safari on Mac");
- the public keys of the phone and of every browser;
- the size and the time of each snapshot, and the version number;
- how many inbox items are waiting, their sizes and times, which browser sent each, and when the
  phone acknowledges or a browser deletes one. It does not see what kind an item is or what it
  changes. A burst of items shows that a bulk change was sent, and an item's size can hint at its
  kind;
- the size of each file body, which is the file's size plus 24 bytes, when it arrived,
  which browser sent it, and which item ID it belongs to. It does not see the file's name, its
  type or anything in it;
- the time of each request, and when each device was last seen;
- tailnet logins and IP addresses, in the rate limiter's memory only;
- the setup token's hash, and every token's hash.

The setup address is logged once, by the server itself, at start. It is operator material and gets
the same handling as a password until the installation is claimed or the one-time setup token it
carries expires, one hour after it was made. The server never logs any other token, a request body,
an envelope or an `Authorization` header.

It does not see any amount, account, payee, note, category or date of the ledger, or of an inbox
item, and it does not see what the phone decided. It holds no key that opens a snapshot or an item
(D1).

## 2. What the server can do

- Withhold or delay snapshots. The browser shows when it last synced.
- Serve hostile JavaScript. A server that is under an attacker's control can send a page that
  reads the plaintext after the browser has decrypted it. This is the known limit of encryption in
  web apps (proposal, section 12). Embedding the assets in a signed, digest-pinned, read-only image
  raises the bar. Nothing removes it.
- Make browsers erase their cache, by answering `unknown_device` or `device_revoked`, or by sending
  `device.revoked`. Erasing costs a re-pair, not data.
- Refuse to pair, or refuse to accept snapshots.
- Withhold, delay, reorder, drop or deliver again an inbox item, and refuse or delete inbox items.
  A browser keeps its own copy of each entry and shows it as waiting until a result arrives.
- Keep an item that the owner took back, and deliver it later. The browser names such items, signed,
  in what it sends next, and the phone then drops them for good. Until something later reaches the
  phone, the phone shows the item like any other, with the time it was made. The browser tells the
  owner if the phone applied it.
- Withhold, delay, drop or delete a file body, or serve a damaged or different one. The
  phone then reports the file as missing or invalid and imports nothing from it.
- Delete everything it stores. The phone still holds the ledger.

## 3. What the server cannot do

- **Read the ledger.** It holds no content key, no browser private key and no phone private key.
- **Forge a snapshot.** Every envelope is signed with the phone's key, which stays in the Secure
  Enclave, and the browser checks the signature against the key it pinned at pairing.
- **Roll back a snapshot.** A browser refuses a version lower than the highest it has seen, and
  refuses the same version with different bytes. A browser that has never seen a newer version
  cannot tell, so a freshly paired browser is not protected until it has fetched once.
- **Read an inbox item.** It is sealed to the phone's inbox key, which stays in the Secure Enclave.
- **Forge an inbox item.** Each item is signed with a browser's signing key, which only that
  browser holds, and the phone checks the signature against the key it stored at pairing.
- **Read, swap or forge a file.** A file body is encrypted with a key that only the
  item's sealed and signed proposal carries, and that proposal also carries the body's SHA-256. The
  body's additional data names the item and the installation. The server can therefore neither
  open a body, nor move it to another item, nor make one the phone accepts.
- **Make the phone apply an item twice.** The phone remembers every item it decided and
  acknowledges an item it already decided without applying it.
- **Learn the results.** What the phone decided travels inside the encrypted mirror.
- **Apply anything without the owner.** The phone applies an item only after the owner reviews it
  and confirms. This holds for changes and deletions too: the server cannot turn an item into a
  different change, because the content is sealed and signed.
- **Swap the phone's keys during pairing.** The phone's reply is authenticated with an HMAC over
  the whole transcript, under a secret that only travels in the QR code. The server never sees it.
  A substituted key fails the check every time.
- **Learn the pairing secret.** The secret never leaves the browser and the phone's camera.
- **Add a reader.** The phone adds a browser as a recipient only from a QR code it scanned
  itself, after device-owner authentication (P10). A browser that the server activates on its own
  gets envelopes it cannot open. (The server can mint tokens and mark any browser active in its
  own table. It cannot make the phone encrypt to a browser the server chose.)

## 4. What a browser protects

- **A copied browser profile or a Time Machine backup** holds only wrapped keys, ciphertext, a token
  sealed to the browser's own key, and the random IDs and times of withdrawn items. The secret that
  unwraps the keys stays with the passkey provider, and a browser without PRF is never paired (D2).
- **Private keys cannot be exported** from the page: they are non-extractable once unwrapped.
- **The plaintext ledger** exists only in worker memory while the tab is unlocked. Closing the tab
  locks, and the page locks after 15 idle minutes.
- **A dropped file** is read, encrypted and uploaded from worker memory. The browser keeps
  no copy of its bytes. Its outbox record holds the proposal, the file's name and body key
  included, sealed to the browser's own key.

## 5. What it does not protect

- **A live compromised Mac,** or malware that runs as the user. It can read the page while it is
  unlocked.
- **Anyone who can unlock the passkey.** On a Mac without Touch ID this may include anyone who
  knows the login password (D2).
- **A stolen, unlocked phone with Face ID or passcode known.** That person can pair a browser.
- **A paired browser, or a hostile page running in it while it is unlocked.** It can propose any
  entry that passes the checks of [`inbox.md`](inbox.md). It can also propose changes
  to, and deletions of, any income, expense, transfer or refund in the ledger (not balance
  adjustments or opening balances), and the dismissal of review reasons, up to 256 items waiting at
  once. The phone's review names the browser and shows every change with what it was and what it
  becomes; deletions are listed apart, and changes that conflict with the phone's own version
  start unchecked. Nothing applies without the owner's tap. The owner can still approve a harmful
  entry, change or deletion by mistake, and the phone has no undo for an applied edit or deletion.
  It can also send a PDF or CSV file of up to 16 MiB for the phone to import. The phone
  checks that a PDF starts like one, reads a CSV file as UTF-8 or Latin-1 as it does any CSV file,
  and opens every file only in its own import screens, which show everything before
  anything is imported and ask for the same consent as a file opened on the phone (a statement's
  text goes to the AI provider only after that consent). The file still reaches the phone's PDF and
  CSV readers, the same ones that read a file the owner opens from Files.
- **Traffic analysis.** The sizes and times of snapshots reveal when the ledger changes and
  roughly how large it is. The exact size of every dropped file is visible too.
- **Delivery.** There is no push to a locked phone. Uploads happen only while the app is open.
- **A lost phone.** Without the phone nothing new is published. Browsers keep showing the last
  snapshot until the owner resets the server. A new phone starts over (D6).

## 6. Metadata that remains observable

The envelope header is signed and not encrypted. It exposes the installation ID, the version, the
creation time, the content length, the schema minor, the phone's key ID, and each recipient's
device ID and key ID. The slot sizes expose the ciphertext size. None of this exposes an amount, an
account, a payee or any other ledger value. A file body exposes only its magic and its
length, from which the file's exact size follows.
