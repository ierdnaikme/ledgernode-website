# LedgerNode Website

**Your LedgerNode ledger in the browser, on your own server, end-to-end encrypted.**

Your iPhone publishes an encrypted copy of its ledger while the app is open. A paired browser decrypts
it locally, so the server never sees plaintext.

[Install](docs/guide/README.md) · [Protocol](spec/README.md) · [Contributing](CONTRIBUTING.md) ·
[Security](SECURITY.md)

<p>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/images/dashboard-dark.webp">
  <img src="docs/guide/images/dashboard-light.webp" alt="Dashboard with net worth, spending, income and items that need attention">
</picture>
</p>

<table>
<tr>
<td width="50%" valign="top">

**See where the money went**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/images/money-flow-dark.webp">
  <img src="docs/guide/images/money-flow-light.webp" alt="Money flow diagram from income to spending categories">
</picture>

</td>
<td width="50%" valign="top">

**Compare months**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/images/spending-dark.webp">
  <img src="docs/guide/images/spending-light.webp" alt="Monthly spending stacked by category">
</picture>

</td>
</tr>
<tr>
<td width="50%" valign="top">

**Track prices from your receipts**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/images/products-dark.webp">
  <img src="docs/guide/images/products-light.webp" alt="Product list with the price history of one product">
</picture>

</td>
<td width="50%" valign="top">

**Add entries from the keyboard**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/guide/images/quick-entry-dark.webp">
  <img src="docs/guide/images/quick-entry-light.webp" alt="Quick entry window for a new expense">
</picture>

</td>
</tr>
</table>

<sub>All names and amounts in the screenshots are invented.</sub>

## What it does

- **You run it.** One container on your own server or NAS, behind a Tailscale Serve sidecar with no
  public host port.
- **Only your devices can read it.** The browser unlocks its key with a passkey; the server stores only
  ciphertext.
- **Your iPhone stays in charge.** Entries, edits, deletions, review answers and receipt files from the
  browser wait until you review and apply them on the iPhone.

## Get started

Follow the [install guide](docs/guide/README.md). It uses the signed image pinned in
[deploy/compose.release.yaml](deploy/compose.release.yaml); you can also build from source. The server
is pure Go, with the TypeScript browser app embedded.

## About the project

LedgerNode Website must always be software that users run themselves. LedgerNode does not operate,
and will not accept contributions that create, a hosted relay or multi-tenant service. It is
independent software; Tailscale does not endorse or support it.

Report security problems privately, as described in [SECURITY.md](SECURITY.md). Never post ledger
data, keys or tokens in an issue.

Released under the [MIT License](LICENSE). Developed with extensive AI assistance under the author's
direction and review.
