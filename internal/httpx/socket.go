package httpx

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// SocketScheme starts a listen address that names a Unix socket: unix:/run/lnweb/lnweb.sock.
const SocketScheme = "unix:"

const socketProbeTimeout = time.Second

// SocketPath returns the path in a unix: listen address, and whether the address is one.
func SocketPath(address string) (string, bool) { return strings.CutPrefix(address, SocketScheme) }

// ListenSocket listens on a Unix socket. With Tailscale in userspace networking mode a loopback port
// is open to the whole tailnet: Tailscale passes connections to any port on to 127.0.0.1, without
// the identity headers of `tailscale serve`, which a caller can then write itself. A socket is
// reachable only through the directory it is in, so every connection is from serve or from the
// health probe. Anyone who can enter that directory may connect; who that is, the deployment decides.
//
// A socket that a killed server left behind is replaced. A live one, and a file that is not a socket,
// are refused.
func ListenSocket(path string) (net.Listener, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, fmt.Errorf("listen socket %q is not a clean absolute path", path)
	}
	if err := removeStaleSocket(path); err != nil {
		return nil, err
	}
	var config net.ListenConfig
	listener, err := config.Listen(context.Background(), "unix", path)
	if err != nil {
		return nil, fmt.Errorf("listen: %w", err)
	}
	// serve runs as another user than lnweb, and connecting takes write permission.
	if err := os.Chmod(path, 0o666); err != nil { //nolint:gosec // The directory is the boundary.
		_ = listener.Close()

		return nil, fmt.Errorf("listen socket: %w", err)
	}

	return listener, nil
}

func removeStaleSocket(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("listen socket: %w", err)
	}
	if info.Mode()&fs.ModeSocket == 0 {
		return fmt.Errorf("listen socket %q exists and is not a socket", path)
	}
	dialer := net.Dialer{Timeout: socketProbeTimeout}
	if connection, err := dialer.DialContext(context.Background(), "unix", path); err == nil {
		_ = connection.Close()

		return fmt.Errorf("listen socket %q is in use by another server", path)
	}
	if err := os.Remove(path); err != nil {
		return fmt.Errorf("remove the old listen socket: %w", err)
	}

	return nil
}

// RequireServeHost is RequireHost for a server on a Unix socket. There `tailscale serve` sends
// "Host: localhost" and puts the Host its caller used in X-Forwarded-Host, replacing whatever the
// caller wrote in that header. So that header has to name publicHost, and next sees it as the Host.
// The health probe of the same container sends no X-Forwarded-Host and gets /healthz only.
func RequireServeHost(publicHost string, next http.Handler) http.Handler {
	allowed := RequireHost(publicHost, next)

	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		forwarded := request.Header.Values("X-Forwarded-Host")
		if len(forwarded) == 0 {
			if !isLoopbackHost(request.Host) {
				refuseHost(writer)

				return
			}
			allowed.ServeHTTP(writer, request)

			return
		}
		if len(forwarded) != 1 || !IsPublicHost(publicHost, forwarded[0]) {
			refuseHost(writer)

			return
		}
		served := request.WithContext(request.Context())
		served.Host = forwarded[0]
		allowed.ServeHTTP(writer, served)
	})
}
