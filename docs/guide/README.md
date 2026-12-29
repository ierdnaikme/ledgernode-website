# Running LedgerNode Website

LedgerNode Website runs on your own server or NAS behind a Tailscale Serve sidecar. It publishes no
host or LAN port: only devices on your tailnet reach it over HTTPS.

Where this guide and the [specification](../../spec/README.md) differ, the specification wins. What
Website protects, and what it doesn't, is in [the threat boundary](../../spec/threat-boundary.md).

## Requirements

- Docker and Docker Compose (or Unraid with the Docker Compose plugin / templates in
  [deploy/unraid/](../../deploy/unraid/)).
- A Tailscale account with MagicDNS and HTTPS certificates enabled.
- The Tailscale app, connected, on your iPhone and on every device you open Website on.
- The LedgerNode iPhone app.

## Why only Tailscale

LedgerNode Bridge can also run behind Caddy or a Cloudflare Tunnel. Website can't, on purpose: it
sends your browser the code that decrypts your ledger. Whoever can change that code on its way to you
can read the ledger once you unlock it. With a Cloudflare Tunnel, HTTPS ends at Cloudflare, so
Cloudflare could do that. On your tailnet, HTTPS ends in your own Tailscale container.

Don't put Website behind another proxy or turn on Tailscale Funnel. Strangers could then reach the
setup and pairing requests, and the request limits rely on Tailscale to tell callers apart.

## Install with Docker Compose

From `deploy/`:

1. Create a `.env` file beside `compose.release.yaml` (or `compose.yaml` to build from source):

   ```dotenv
   LNWEB_PUBLIC_HOST=ln-web.your-tailnet.ts.net
   TS_AUTHKEY=tskey-auth-...
   ```

   Use a one-off, non-reusable Tailscale auth key from the Tailscale admin console. Set
   `LNWEB_PUBLIC_HOST` to the tailnet DNS name the node will receive (lowercase, no scheme or port).

2. Start the stack:

   ```bash
   docker compose -f compose.release.yaml up -d
   ```

   To build from source instead:

   ```bash
   docker compose up -d --build
   ```

3. Read the one-time setup address from the container logs:

   ```bash
   docker logs ln-web
   ```

   Open the `setup address: https://.../#setup=...` URL in your browser on a tailnet device.

## Claim and pair

1. **Claim the server with your iPhone:** The setup page shows a claim QR code. In LedgerNode on
   your iPhone, open **Settings → Website**, scan the QR code (or paste the text), and confirm with
   Face ID.
2. **Pair each browser:** After claiming, the browser enrolls a passkey (PRF-capable authenticator)
   and shows a pairing QR code. Approve it in LedgerNode on your iPhone with Face ID.
3. **Publish:** LedgerNode publishes an encrypted snapshot while the app is open. The browser
   decrypts it locally and locks again when closed or locked.

## Optional tailnet hardening

By default, the Tailscale sidecar joins untagged like your other devices. To restrict access on your
tailnet to only your phone and specific browsers using `tag:ln-web`, run:

```bash
docker exec -it ln-web lnweb tailnet-setup
```

Follow the prompts, then add `TS_EXTRA_ARGS=--advertise-tags=tag:ln-web` to `.env` and recreate the
stack.

## Unraid

You can run `deploy/compose.release.yaml` directly in Unraid's Compose Manager plugin (it embeds the
Tailscale Serve configuration inline, so no extra config folder is needed), or use the XML templates
in [deploy/unraid/](../../deploy/unraid/).

If you use the Appdata Backup plugin, exclude **both** `ln-web` and `ln-web-tailscale`. Stopping the
sidecar outside Compose breaks the shared network namespace until both containers restart.

## How the two containers talk

Tailscale and `lnweb` talk through a Unix socket in a small in-memory volume that only
these two containers mount. A port would be reachable by every device on your tailnet without passing
Tailscale Serve, and such a device could then get around the request limits. It still could not read or
change your data, which takes a token.

Releases before v0.3.0 used the port `127.0.0.1:8080`. To update such an installation, take the new image
and the new file together: the new `compose.release.yaml`, or on Unraid the changed fields of both
templates and [serve-socket.json](../../deploy/tailscale/serve-socket.json) in the Serve configuration
folder. Your data and the Tailscale sign-in stay.

If you write your own setup, three things belong together:

- `lnweb serve --listen unix:/run/lnweb/lnweb.sock`,
- the same directory mounted in both containers, writable by user 65532 and open to pass through
  (mode `0711`),
- `"Proxy": "unix:/run/lnweb/lnweb.sock"` in the Tailscale Serve configuration, as in
  [serve-socket.json](../../deploy/tailscale/serve-socket.json).

## Resetting an installation

To wipe all paired devices, snapshots and pending items and return to an unclaimed setup state:

```bash
docker exec -it ln-web lnweb reset --data-dir /data --yes
```

Without `--yes`, `reset` prints what it would remove and makes no changes.
