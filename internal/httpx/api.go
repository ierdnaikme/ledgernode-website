package httpx

import (
	"fmt"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"path"
	"runtime/debug"
	"sort"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/ratelimit"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Class is a rate class (spec/api.md, "Rate limits").
type Class uint8

// The rate classes.
const (
	ClassNone Class = iota
	ClassStrict
	ClassDefault
	ClassInbox
)

// The limits: requests per minute, per key and per class.
const (
	StrictPerMinute  = 6
	DefaultPerMinute = 120
	InboxPerMinute   = 600
	limiterEntries   = 4096
)

// BodyKind says what a route accepts as a request body.
type BodyKind uint8

const (
	// BodyNone rejects any body with 400 bad_request. The wipe route, which "takes an empty body",
	// is the same.
	BodyNone BodyKind = iota
	// BodyJSON accepts application/json up to Route.MaxBody bytes.
	BodyJSON
	// BodyOctet accepts application/octet-stream up to Route.MaxBody bytes.
	BodyOctet
)

// The body caps of spec/api.md.
const (
	MaxJSONBody     = 4 << 10
	MaxSnapshotBody = 16<<20 + 32<<10
	MaxInboxBody    = 16 << 10
	// MaxFileBody is a file body (Phase 3 Part B): a file of at most 16 MiB plus the 8-byte magic and
	// the 16-byte tag.
	MaxFileBody = 16<<20 + 24
)

// IDKind says which kind of identifier the {id} path segment holds. A malformed one is 404.
type IDKind uint8

// The path identifiers.
const (
	IDNone IDKind = iota
	// IDPairing is a pairing ID: 43 characters of canonical base64url (32 bytes).
	IDPairing
	// IDDevice is a device ID: a lowercase canonical UUID.
	IDDevice
	// IDItem is an inbox item ID: a lowercase canonical UUID.
	IDItem
)

// Route is one API route. Pattern is a ServeMux pattern with a method, such as "PUT /v1/snapshot".
type Route struct {
	Pattern string
	Class   Class
	// Auth is the set of token kinds the route accepts. Zero means no authentication.
	Auth Kind
	Body BodyKind
	// MaxBody is the byte cap of a BodyJSON or BodyOctet route.
	MaxBody int64
	ID      IDKind
	// AllowHead lets HEAD answer like GET. Only GET /v1/status sets it (decided item 31).
	AllowHead bool
	// Precondition runs after authentication and before the media type and size checks. PUT
	// /v1/snapshot uses it for the If-Match and If-None-Match rules, which spec/api.md orders
	// between the token and the media type. A non-nil result is the answer.
	Precondition func(*http.Request) *Error
	// Handler runs after every check. For a body route the request body is already capped.
	Handler http.HandlerFunc
}

// Config configures New.
type Config struct {
	// Assets and Tests are the web app and the optional test bundle; they serve every path outside
	// /v1/.
	Assets, Tests fs.FS
	Routes        []Route
	// Auth is required when any route has an Auth set.
	Auth Authenticator
	// Now is the clock of the rate limiters. Nil means time.Now.
	Now func() time.Time
	// Logger receives one line per API request. Nil discards them.
	Logger *slog.Logger
	// OriginAllowed decides whether an Origin header names the server itself. Nil means
	// SameLoopbackOrigin; lnweb serve --public-host passes PublicOrigin(name).
	OriginAllowed func(request *http.Request, origin string) bool
}

type apiHandler struct {
	assets        http.Handler
	mux           *http.ServeMux
	routes        map[string]*Route
	methods       []string
	auth          Authenticator
	limiters      map[Class]*ratelimit.Limiter
	authLimiters  map[Class]*ratelimit.Limiter
	logger        *slog.Logger
	originAllowed func(*http.Request, string) bool
}

var routeMethods = map[string]bool{
	http.MethodGet: true, http.MethodPost: true, http.MethodPut: true, http.MethodDelete: true,
}

// New returns the whole server handler: the API routes under /v1/ and the web app everywhere else.
// Callers put RequireHost (or RequireLoopbackHost) in front of it. It returns an error for a route
// table that breaks the rules, so a mistake fails at start-up and not on a request.
func New(config Config) (http.Handler, error) {
	if config.Now == nil {
		config.Now = time.Now
	}
	handler := &apiHandler{
		assets:        newHandler(config.Assets, config.Tests, ContentSecurityPolicy),
		mux:           http.NewServeMux(),
		routes:        make(map[string]*Route, len(config.Routes)),
		auth:          config.Auth,
		logger:        config.Logger,
		originAllowed: config.OriginAllowed,
		limiters: map[Class]*ratelimit.Limiter{
			ClassStrict:  ratelimit.New(config.Now, StrictPerMinute, time.Minute, limiterEntries),
			ClassDefault: ratelimit.New(config.Now, DefaultPerMinute, time.Minute, limiterEntries),
			ClassInbox:   ratelimit.New(config.Now, InboxPerMinute, time.Minute, limiterEntries),
		},
		authLimiters: map[Class]*ratelimit.Limiter{
			ClassStrict:  ratelimit.New(config.Now, StrictPerMinute, time.Minute, limiterEntries),
			ClassDefault: ratelimit.New(config.Now, DefaultPerMinute, time.Minute, limiterEntries),
			ClassInbox:   ratelimit.New(config.Now, InboxPerMinute, time.Minute, limiterEntries),
		},
	}
	if handler.logger == nil {
		handler.logger = slog.New(slog.DiscardHandler)
	}
	if handler.originAllowed == nil {
		handler.originAllowed = SameLoopbackOrigin
	}
	methodSet := map[string]bool{}
	for index := range config.Routes {
		route := &config.Routes[index]
		if err := handler.add(route); err != nil {
			return nil, err
		}
		methodSet[strings.Fields(route.Pattern)[0]] = true
	}
	for method := range methodSet {
		handler.methods = append(handler.methods, method)
	}
	sort.Strings(handler.methods)

	return handler, nil
}

func (h *apiHandler) add(route *Route) error {
	method, pattern, found := strings.Cut(route.Pattern, " ")
	if !found || !routeMethods[method] || !strings.HasPrefix(pattern, "/v1/") {
		return fmt.Errorf("httpx: route %q is not a method and a /v1/ path", route.Pattern)
	}
	if _, dup := h.routes[route.Pattern]; dup {
		return fmt.Errorf("httpx: route %q is registered twice", route.Pattern)
	}
	switch {
	case route.Handler == nil:
		return fmt.Errorf("httpx: route %q has no handler", route.Pattern)
	case route.Auth != 0 && h.auth == nil:
		return fmt.Errorf("httpx: route %q needs authentication but Config.Auth is nil", route.Pattern)
	case route.AllowHead && method != http.MethodGet:
		return fmt.Errorf("httpx: route %q allows HEAD but is not a GET", route.Pattern)
	case (route.Body != BodyNone) != (route.MaxBody > 0):
		return fmt.Errorf("httpx: route %q: a body cap goes with a body kind and nothing else", route.Pattern)
	case strings.Contains(pattern, "{id}") != (route.ID != IDNone):
		return fmt.Errorf("httpx: route %q: the ID kind must match the {id} segment", route.Pattern)
	case route.Class != ClassNone && h.limiters[route.Class] == nil:
		return fmt.Errorf("httpx: route %q has an unknown rate class", route.Pattern)
	}
	h.routes[route.Pattern] = route
	h.mux.HandleFunc(route.Pattern, func(writer http.ResponseWriter, request *http.Request) {
		h.run(route, writer, request)
	})

	return nil
}

func isAPIPath(urlPath string) bool {
	return urlPath == "/v1" || strings.HasPrefix(urlPath, "/v1/")
}

// ServeHTTP serves /v1/ itself and hands everything else to the asset router.
func (h *apiHandler) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	if !isAPIPath(request.URL.Path) {
		h.assets.ServeHTTP(writer, request)

		return
	}
	start := time.Now()
	recorder := &statusWriter{ResponseWriter: writer}
	setSecurityHeaders(recorder.Header(), ContentSecurityPolicy)
	pattern := "unmatched"
	defer func() {
		if recovered := recover(); recovered != nil {
			if recovered == http.ErrAbortHandler { //nolint:errorlint // ErrAbortHandler is a sentinel panic value
				panic(recovered)
			}
			// Log the type and the stack, never the value: a panic value may quote request data.
			h.logger.Error("handler panic", "method", request.Method, "route", pattern,
				"panic_type", fmt.Sprintf("%T", recovered), "stack", string(debug.Stack()))
			if !recorder.wrote {
				// Drop what the handler had set (an ETag, a content type) and answer afresh.
				for name := range recorder.Header() {
					delete(recorder.Header(), name)
				}
				setSecurityHeaders(recorder.Header(), ContentSecurityPolicy)
				WriteError(recorder, NewError(CodeInternal))
			}
		}
		h.logger.Info("request", "method", request.Method, "route", pattern,
			"status", recorder.statusOrOK(), "duration_ms", time.Since(start).Milliseconds())
	}()
	route, apiErr := h.resolve(recorder, request)
	if apiErr != nil {
		WriteError(recorder, apiErr)

		return
	}
	pattern = route.Pattern
	h.mux.ServeHTTP(recorder, request)
}

// resolve finds the route of an API request, or the 404 or 405 that answers it. It does not rely
// on ServeMux for either, because ServeMux answers both in plain text and matches HEAD to GET.
func (h *apiHandler) resolve(writer http.ResponseWriter, request *http.Request) (*Route, *Error) {
	urlPath := request.URL.Path
	if path.Clean(urlPath) != urlPath {
		// Unclean paths and trailing slashes never name a route; ServeMux would redirect them.
		return nil, NewError(CodeNotFound)
	}
	if _, pattern := h.mux.Handler(request); pattern != "" {
		route := h.routes[pattern]
		if request.Method == http.MethodHead && !route.AllowHead {
			return h.methodNotAllowed(writer, request)
		}
		// A malformed {id} that a literal route of another method serves (DELETE /v1/inbox/mine
		// is GET /v1/inbox/mine's path used with the wrong method) is 405. Otherwise run answers
		// 404 for it, under this route's pattern in the log.
		if !validID(route.ID, idSegment(urlPath)) {
			if _, apiErr := h.methodNotAllowed(writer, request); apiErr.Code() == CodeMethodNotAllowed {
				return nil, apiErr
			}
		}

		return route, nil
	}

	return h.methodNotAllowed(writer, request)
}

// methodNotAllowed answers 404 when no method serves the path, and otherwise 405 with Allow. A
// malformed ID is 404 even when the method is wrong (decided item 19): a route whose {id} the path
// does not satisfy does not serve the path, so it adds nothing to Allow.
func (h *apiHandler) methodNotAllowed(writer http.ResponseWriter, request *http.Request) (*Route, *Error) {
	var allowed []string
	var first *Route
	for _, method := range h.methods {
		probe := &http.Request{Method: method, URL: request.URL, Host: request.Host}
		if _, pattern := h.mux.Handler(probe); pattern != "" {
			route := h.routes[pattern]
			if !validID(route.ID, idSegment(request.URL.Path)) {
				continue
			}
			allowed = append(allowed, method)
			if route.AllowHead {
				allowed = append(allowed, http.MethodHead)
			}
			if first == nil {
				first = route
			}
		}
	}
	if first == nil {
		return nil, NewError(CodeNotFound)
	}
	sort.Strings(allowed)
	writer.Header().Set("Allow", strings.Join(allowed, ", "))

	return nil, NewError(CodeMethodNotAllowed)
}

// idSegment returns the {id} segment of /v1/pair/{id}[/...], /v1/devices/{id} and /v1/inbox/{id}[/...].
func idSegment(urlPath string) string {
	parts := strings.Split(urlPath, "/")
	if len(parts) < 4 {
		return ""
	}

	return parts[3]
}

func validID(kind IDKind, value string) bool {
	switch kind {
	case IDPairing:
		_, ok := specenc.DecodeB64(value, 32)

		return ok
	case IDDevice, IDItem:
		return specenc.ValidUUID(value)
	default:
		return true
	}
}

// run applies, in this order: the ID rule, Origin, duplicate headers (and authentication for
// authenticated routes so forged unauthenticated headers cannot exhaust the authenticated
// rate-limiter table), the rate limit, the route's precondition, the body rules, and then the
// handler. Origin comes before the rate limit so that a hostile page cannot spend a user's budget
// with requests the server refuses anyway.
func (h *apiHandler) run(route *Route, writer http.ResponseWriter, request *http.Request) {
	if !validID(route.ID, request.PathValue("id")) {
		WriteError(writer, NewError(CodeNotFound))

		return
	}
	if apiErr := h.checkOrigin(request); apiErr != nil {
		WriteError(writer, apiErr)

		return
	}
	sourceKey := ratelimit.SourceKey(request)
	if route.Auth == 0 {
		if !h.allowUnauth(route.Class, sourceKey) {
			WriteError(writer, NewError(CodeRateLimited))

			return
		}
		if len(request.Header.Values("Authorization")) > 1 || len(request.Header.Values("Content-Type")) > 1 {
			WriteError(writer, NewError(CodeBadRequest))

			return
		}
	} else {
		if len(request.Header.Values("Authorization")) > 1 || len(request.Header.Values("Content-Type")) > 1 {
			WriteError(writer, NewError(CodeBadRequest))

			return
		}
		authenticated, apiErr := authenticate(request, h.auth, route.Auth)
		if apiErr != nil {
			// Failed auth charges the unauthenticated limiter, never the authenticated table.
			if !h.allowUnauth(route.Class, sourceKey) {
				WriteError(writer, NewError(CodeRateLimited))

				return
			}
			WriteError(writer, apiErr)

			return
		}
		if limiter := h.authLimiters[route.Class]; limiter != nil && !limiter.AllowKey(sourceKey) {
			WriteError(writer, NewError(CodeRateLimited))

			return
		}
		request = authenticated
	}
	if route.Precondition != nil {
		if apiErr := route.Precondition(request); apiErr != nil {
			WriteError(writer, apiErr)

			return
		}
	}
	if apiErr := checkBody(route, writer, request); apiErr != nil {
		WriteError(writer, apiErr)

		return
	}
	route.Handler(writer, request)
}

func (h *apiHandler) allowUnauth(class Class, sourceKey string) bool {
	limiter := h.limiters[class]

	return limiter == nil || limiter.AllowKey(sourceKey)
}

func (h *apiHandler) checkOrigin(request *http.Request) *Error {
	origins := request.Header.Values("Origin")
	switch {
	case len(origins) == 0:
		return nil
	case len(origins) > 1, !h.originAllowed(request, origins[0]):
		return NewError(CodeForbiddenOrigin)
	}

	return nil
}

// SameLoopbackOrigin is the default Origin rule, and the loopback half of PublicOrigin: the Origin
// must be http:// plus the request's own Host, and that Host must be a loopback one. The scheme is
// http because the listener is plain HTTP on loopback; production TLS ends at tailscale serve.
func SameLoopbackOrigin(request *http.Request, origin string) bool {
	return isLoopbackHost(request.Host) && strings.EqualFold(origin, "http://"+request.Host)
}

func checkBody(route *Route, writer http.ResponseWriter, request *http.Request) *Error {
	if route.Body == BodyNone {
		if request.ContentLength != 0 || len(request.TransferEncoding) != 0 {
			return NewError(CodeBadRequest)
		}

		return nil
	}
	if !mediaTypeMatches(request.Header.Get("Content-Type"), route.Body) {
		return NewError(CodeUnsupportedMedia)
	}
	if request.ContentLength > route.MaxBody {
		return NewError(CodePayloadTooLarge)
	}
	request.Body = http.MaxBytesReader(writer, request.Body, route.MaxBody)

	return nil
}

// mediaTypeMatches accepts application/json (with an optional charset=utf-8) for BodyJSON and
// application/octet-stream with no parameters for BodyOctet.
func mediaTypeMatches(header string, kind BodyKind) bool {
	mediaType, params, err := mime.ParseMediaType(header)
	if err != nil {
		return false
	}
	switch kind {
	case BodyJSON:
		charset, hasCharset := params["charset"]

		return mediaType == "application/json" &&
			(len(params) == 0 || len(params) == 1 && hasCharset && strings.EqualFold(charset, "utf-8"))
	case BodyOctet:
		return mediaType == "application/octet-stream" && len(params) == 0
	default:
		return false
	}
}

// statusWriter records the status for the log and whether the header was sent. It implements
// Unwrap so http.ResponseController reaches the real connection: M16's event stream sets its own
// write deadlines through it, and a server-wide WriteTimeout must not cut it off.
type statusWriter struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (s *statusWriter) WriteHeader(status int) {
	if !s.wrote {
		s.status = status
		s.wrote = true
	}
	s.ResponseWriter.WriteHeader(status)
}

func (s *statusWriter) Write(data []byte) (int, error) {
	if !s.wrote {
		s.status = http.StatusOK
		s.wrote = true
	}

	return s.ResponseWriter.Write(data)
}

// Flush lets handlers that type-assert http.Flusher work. It goes through ResponseController.
func (s *statusWriter) Flush() {
	if !s.wrote {
		s.status = http.StatusOK
		s.wrote = true
	}
	_ = http.NewResponseController(s.ResponseWriter).Flush()
}

// Unwrap returns the underlying writer for http.ResponseController.
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func (s *statusWriter) statusOrOK() int {
	if s.status == 0 {
		return http.StatusOK
	}

	return s.status
}
