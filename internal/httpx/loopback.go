// Package httpx holds the HTTP surface shared by the lnweb commands: the GET-only router, the
// security headers and the loopback-only listener rule.
package httpx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

// ValidateLoopbackAddress accepts only host:port addresses whose host is exactly 127.0.0.1, ::1 or
// localhost. An empty host, a wildcard address, any other IP and any other hostname are refused.
func ValidateLoopbackAddress(address string) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("invalid listen address %q: %w", address, err)
	}
	switch host {
	case "127.0.0.1", "::1", "localhost":
		return nil
	case "":
		return fmt.Errorf("listen address %q has no host: lnweb listens on loopback only", address)
	default:
		return fmt.Errorf("listen host %q is not loopback: lnweb accepts only 127.0.0.1, ::1 or localhost", host)
	}
}

// ListenLoopback validates the address, listens, and then confirms the bound address really is a
// loopback IP, closing the listener otherwise.
func ListenLoopback(address string) (net.Listener, error) {
	if err := ValidateLoopbackAddress(address); err != nil {
		return nil, err
	}
	var config net.ListenConfig
	listener, err := config.Listen(context.Background(), "tcp", address)
	if err != nil {
		return nil, fmt.Errorf("listen: %w", err)
	}
	tcp, ok := listener.Addr().(*net.TCPAddr)
	if !ok || !tcp.IP.IsLoopback() {
		_ = listener.Close()

		return nil, errors.New("bound address is not loopback; refusing to serve")
	}

	return listener, nil
}

// RequireLoopbackHost is RequireHost with no public host: only loopback Hosts, and none that
// carry Tailscale's identity header.
func RequireLoopbackHost(next http.Handler) http.Handler { return RequireHost("", next) }

// RequireHost refuses, with 421, any request whose Host is not allowed. A loopback listener alone
// does not keep the data views off the tailnet: `tailscale serve` proxies tailnet requests to a
// loopback port, keeping the tailnet Host, and a DNS-rebinding page reaches loopback under its own
// Host. The rules (spec/api.md "Host"):
//   - a loopback Host (127.0.0.1, ::1, localhost) is accepted only without Tailscale-User-Login;
//   - with a non-empty publicHost (validated by ValidatePublicHost), publicHost and publicHost:443
//     are accepted, compared case-insensitively, except for /healthz, which answers on a
//     loopback Host only;
//   - everything else, including any other port, a trailing dot and any other name, is refused.
//
// The probe does not use this, because the iPad has to reach it through `tailscale serve`. The
// answer is the API's constant 421 misdirected body on every path.
func RequireHost(publicHost string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if !hostAllowed(publicHost, request) {
			setSecurityHeaders(writer.Header(), ContentSecurityPolicy)
			WriteError(writer, NewError(CodeMisdirected))

			return
		}
		next.ServeHTTP(writer, request)
	})
}

func hostAllowed(publicHost string, request *http.Request) bool {
	if isLoopbackHost(request.Host) {
		return request.Header.Get("Tailscale-User-Login") == ""
	}

	return IsPublicHost(publicHost, request.Host) && request.URL.Path != "/healthz"
}

// IsPublicHost reports whether a Host header value is publicHost or publicHost:443, ignoring
// case. It is false when publicHost is empty.
func IsPublicHost(publicHost, hostHeader string) bool {
	if publicHost == "" {
		return false
	}
	host := strings.ToLower(hostHeader)

	return host == publicHost || host == publicHost+":443"
}

// PublicOrigin is the Origin rule for a server with a public host: a request whose Host is the
// public host must carry exactly https://<publicHost>; a request on a loopback Host keeps
// SameLoopbackOrigin; anything else is refused.
func PublicOrigin(publicHost string) func(*http.Request, string) bool {
	return func(request *http.Request, origin string) bool {
		if IsPublicHost(publicHost, request.Host) {
			return origin == "https://"+publicHost
		}

		return SameLoopbackOrigin(request, origin)
	}
}

// ValidatePublicHost checks a --public-host value and returns it lowercased. It must be a bare
// DNS name with at least one dot (spec/conventions.md "Origin"): no scheme, port, path or trailing
// dot, not an IP address, with letters, digits and inner hyphens in labels of at most 63 bytes.
func ValidatePublicHost(value string) (string, error) {
	name := strings.ToLower(value)
	bad := func(reason string) (string, error) {
		return "", fmt.Errorf("invalid --public-host %q: %s (give a bare DNS name such as mac.example.ts.net)", value, reason)
	}
	if name == "" {
		return bad("empty")
	}
	if len(name) > 253 || !strings.Contains(name, ".") {
		return bad("not a DNS name with at least one dot and at most 253 bytes")
	}
	if _, err := netip.ParseAddr(name); err == nil {
		return bad("an IP address")
	}
	labels := strings.Split(name, ".")
	for _, label := range labels {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return bad("empty, too long or hyphen-edged label (no trailing dot)")
		}
		for _, r := range label {
			if (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '-' {
				return bad("only letters, digits, hyphens and dots (no scheme, port, path or userinfo)")
			}
		}
	}
	if last := labels[len(labels)-1]; last[0] >= '0' && last[0] <= '9' {
		return bad("top-level label starts with a digit (looks like an IP address)")
	}

	return name, nil
}

func isLoopbackHost(hostHeader string) bool {
	host := hostHeader
	if split, _, err := net.SplitHostPort(hostHeader); err == nil {
		host = split
	}
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	switch {
	case host == "127.0.0.1", host == "::1", strings.EqualFold(host, "localhost"):
		return true
	default:
		return false
	}
}

// IsLoopbackHost reports whether a Host header value (with or without a port) names 127.0.0.1,
// ::1 or localhost.
func IsLoopbackHost(hostHeader string) bool { return isLoopbackHost(hostHeader) }
