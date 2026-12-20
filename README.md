# LedgerNode Website

A self-hosted encrypted website for the LedgerNode iPhone app. Your iPhone publishes an encrypted
copy of its ledger while the app is open, and a paired browser opens it locally: the server never
sees plaintext.

Install from the signed container image pinned in
[deploy/compose.release.yaml](deploy/compose.release.yaml) (or build from source) using the guide
in [docs/guide](docs/guide/README.md). The protocol is frozen in [spec/](spec/README.md).

## What it does

- **You run it.** Website runs as a container on your own server or NAS behind a Tailscale Serve
  sidecar with no public host port.
- **End-to-end encrypted.** The iPhone encrypts every ledger snapshot and the browser decrypts it
  locally with a passkey-wrapped key; the server stores only ciphertext.
- **Your iPhone stays the source of truth.** Paired browsers can view accounts, transactions,
  reports and receipts, and queue proposed entries, edits, deletions, review answers and receipt
  files for the iPhone to review and apply.
- **One command to build, pure Go server.** `cmd/lnweb` serves the embedded browser bundle built
  from `web/` (TypeScript, Preact, SQLite in a worker) with zero runtime dependencies.

LedgerNode Website must always be software that users run themselves. LedgerNode does not operate,
and will not accept contributions that create, a hosted relay or multi-tenant service.

LedgerNode Website is independent software. Tailscale does not endorse or support it.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. Report security problems
privately, as described in [SECURITY.md](SECURITY.md). Never post ledger data, keys or tokens in an
issue.

## License and development disclosure

LedgerNode Website is released under the [MIT License](LICENSE).

This project is developed with extensive AI assistance under the author's direction and review.
