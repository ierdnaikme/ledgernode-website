// Command lnweb runs the ln-web server.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
)

const usage = `Usage:
  lnweb serve --data-dir DIR [--listen ADDRESS] [--public-host HOST] [--assets-dir DIR] [--sidecar-health-url URL]
  lnweb reset --data-dir DIR [--yes]
  lnweb healthcheck [--url URL] [--timeout DURATION]
  lnweb tailnet-setup [--hostname NAME]

reset deletes every device and snapshot and prints a new setup address; without --yes it only
says what it would delete.

serve listens on loopback only (127.0.0.1, ::1 or localhost). --assets-dir serves the web
build from disk instead of the embedded copy, for development. --sidecar-health-url (deployment
only) makes serve exit non-zero when the URL refuses connections 3 probes in a row, 10 seconds
apart, so the restart policy rejoins a restarted Tailscale sidecar.

tailnet-setup is optional hardening: by default the sidecar joins the tailnet untagged, like your
other devices. It adds tag:ln-web and a grant for the phone, the Mac and the iPad to the tailnet
policy (it only adds; it shows the change and asks first). It then offers to tag an ln-web device
already installed untagged, or prints a one-off auth key, and prints TS_EXTRA_ARGS and
LNWEB_PUBLIC_HOST for the Compose stack. Prefer pasting the Tailscale API access token at the
hidden prompt rather than setting TS_API_ACCESS_TOKEN (which can remain in shell history or the
process environment). Create the token with the shortest expiry and revoke it afterwards, or use a
scoped OAuth client limited to the policy file, devices (read; write to tag an existing device)
and auth keys for tag:ln-web (1-hour tokens; note that lnweb currently requires the tskey-api-
prefix).
`

func run(ctx context.Context, arguments []string, stdout, stderr io.Writer) int {
	if len(arguments) == 0 {
		_, _ = io.WriteString(stderr, usage)

		return 2
	}
	var err error
	switch arguments[0] {
	case "serve":
		err = runServe(ctx, arguments[1:], stdout, stderr)
	case "reset":
		err = runReset(ctx, arguments[1:], stdout, stderr)
	case "healthcheck":
		err = runHealthcheck(ctx, arguments[1:], stdout, stderr)
	case "tailnet-setup":
		err = runTailnetSetup(ctx, arguments[1:], os.Stdin, stdout, stderr)
	default:
		_, _ = io.WriteString(stderr, usage)

		return 2
	}
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "lnweb: %v\n", err)

		return 1
	}

	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}
