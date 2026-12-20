package httpx

import (
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// ContentSecurityPolicy is the strict policy from the proposal, section 4. It has no inline
// allowance and no nonce.
const ContentSecurityPolicy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
	"style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; " +
	"frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// HealthBody is the constant /healthz response body.
const HealthBody = `{"status":"ok"}` + "\n"

const (
	allowedMethods = "GET, HEAD"
	methodBody     = "method not allowed\n"
	notFoundBody   = "not found\n"
)

// NewHandler returns the GET-only router. GET and HEAD are served; every other method gets 405
// with an Allow header. Every response, including errors, carries the security headers.
func NewHandler(assets fs.FS) http.Handler {
	return NewHandlerWithPolicy(assets, ContentSecurityPolicy)
}

// TestsPrefix is where the browser test bundle is mounted when one is supplied.
const TestsPrefix = "/_tests"

// NewHandlerWithPolicy is NewHandler with a different Content-Security-Policy. The router, the
// method rules and every other header are unchanged.
func NewHandlerWithPolicy(assets fs.FS, policy string) http.Handler {
	return newHandler(assets, nil, policy)
}

// NewHandlerWithTests is NewHandler plus the browser test bundle tests mounted at /_tests/. A nil
// tests answers 404 for everything under /_tests, whatever assets holds.
func NewHandlerWithTests(assets, tests fs.FS) http.Handler {
	return newHandler(assets, tests, ContentSecurityPolicy)
}

func newHandler(assets, tests fs.FS, policy string) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		setSecurityHeaders(writer.Header(), policy)
		if request.Method != http.MethodGet && request.Method != http.MethodHead {
			writer.Header().Set("Allow", allowedMethods)
			writeText(writer, http.StatusMethodNotAllowed, methodBody)

			return
		}
		if request.URL.Path == "/healthz" {
			writeText(writer, http.StatusOK, HealthBody)

			return
		}
		urlPath := request.URL.Path
		if urlPath == TestsPrefix || strings.HasPrefix(urlPath, TestsPrefix+"/") {
			if tests == nil {
				writeText(writer, http.StatusNotFound, notFoundBody)

				return
			}
			if urlPath == TestsPrefix {
				// Relative URLs in the test page need the trailing slash.
				http.Redirect(writer, request, TestsPrefix+"/", http.StatusTemporaryRedirect)

				return
			}
			serveAsset(writer, request, tests, strings.TrimPrefix(urlPath, TestsPrefix))

			return
		}
		serveAsset(writer, request, assets, urlPath)
	})
}

func setSecurityHeaders(headers http.Header, policy string) {
	headers.Set("Cache-Control", "no-store")
	headers.Set("Content-Security-Policy", policy)
	headers.Set("Referrer-Policy", "no-referrer")
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Set("X-Frame-Options", "DENY")
	headers.Set("Cross-Origin-Opener-Policy", "same-origin")
	headers.Set("Cross-Origin-Resource-Policy", "same-origin")
	headers.Set("Permissions-Policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()")
	headers.Set("X-Permitted-Cross-Domain-Policies", "none")
}

func writeText(writer http.ResponseWriter, status int, body string) {
	writer.Header().Set("Content-Type", "text/plain; charset=utf-8")
	writer.WriteHeader(status)
	_, _ = writer.Write([]byte(body))
}

// serveAsset serves one regular file from the asset tree. Directories are never listed.
func serveAsset(writer http.ResponseWriter, request *http.Request, assets fs.FS, urlPath string) {
	name := strings.TrimPrefix(path.Clean("/"+urlPath), "/")
	if name == "" {
		name = "index.html"
	}
	if hasHiddenSegment(name) {
		writeText(writer, http.StatusNotFound, notFoundBody)

		return
	}
	info, err := fs.Stat(assets, name)
	if err != nil || !info.Mode().IsRegular() {
		writeText(writer, http.StatusNotFound, notFoundBody)

		return
	}
	// name is path.Clean-ed and resolved inside an fs.FS, which rejects any escape. ServeFileFS
	// answers 400 without our headers when the request path itself contains "..", so it gets a
	// request whose path is already clean.
	cleaned := request.Clone(request.Context())
	cleaned.URL.Path = path.Clean("/" + urlPath)
	if strings.HasSuffix(urlPath, "/") && cleaned.URL.Path != "/" {
		cleaned.URL.Path += "/"
	}
	http.ServeFileFS(writer, cleaned, assets, name) //nolint:gosec // see above
}

// hasHiddenSegment reports whether any path segment starts with a dot, such as the .keep
// placeholder in web/dist.
func hasHiddenSegment(name string) bool {
	for segment := range strings.SplitSeq(name, "/") {
		if strings.HasPrefix(segment, ".") {
			return true
		}
	}

	return false
}
