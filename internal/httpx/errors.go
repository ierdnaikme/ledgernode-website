package httpx

import (
	"errors"
	"io"
	"net/http"
	"strconv"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// The API error codes (spec/api.md, section 3). The set is closed.
const (
	CodeBadRequest         = "bad_request"
	CodeUnauthorized       = "unauthorized"
	CodeUnknownDevice      = "unknown_device"
	CodeDeviceRevoked      = "device_revoked"
	CodeBadSetupToken      = "bad_setup_token" //nolint:gosec // an error code, not a credential
	CodeForbidden          = "forbidden"
	CodeForbiddenOrigin    = "forbidden_origin"
	CodeNotFound           = "not_found"
	CodePairingExpired     = "pairing_expired"
	CodeNoSnapshot         = "no_snapshot"
	CodeMethodNotAllowed   = "method_not_allowed"
	CodeAlreadyClaimed     = "already_claimed"
	CodeNotClaimed         = "not_claimed"
	CodeTooManyDevices     = "too_many_devices"
	CodePairingState       = "pairing_state"
	CodeVersionConflict    = "version_conflict"
	CodePayloadTooLarge    = "payload_too_large"
	CodeUnsupportedMedia   = "unsupported_media_type"
	CodeMisdirected        = "misdirected"
	CodeInvalidPayload     = "invalid_payload"
	CodeInvalidEnvelope    = "invalid_envelope"
	CodeInvalidItem        = "invalid_item"
	CodeInboxFull          = "inbox_full"
	CodeItemConflict       = "item_conflict"
	CodePreconditionNeeded = "precondition_required"
	CodeRateLimited        = "rate_limited"
	CodeInternal           = "internal"
)

// ErrorSpec is one row of the error table.
type ErrorSpec struct {
	Status int
	Code   string
}

// ErrorTable is the one table of API codes and statuses, in the order of spec/api.md. A test
// compares it with spec/vectors/api-errors-v1.json.
var ErrorTable = []ErrorSpec{
	{http.StatusBadRequest, CodeBadRequest},
	{http.StatusUnauthorized, CodeUnauthorized},
	{http.StatusUnauthorized, CodeUnknownDevice},
	{http.StatusUnauthorized, CodeDeviceRevoked},
	{http.StatusUnauthorized, CodeBadSetupToken},
	{http.StatusForbidden, CodeForbidden},
	{http.StatusForbidden, CodeForbiddenOrigin},
	{http.StatusNotFound, CodeNotFound},
	{http.StatusNotFound, CodePairingExpired},
	{http.StatusNotFound, CodeNoSnapshot},
	{http.StatusMethodNotAllowed, CodeMethodNotAllowed},
	{http.StatusConflict, CodeAlreadyClaimed},
	{http.StatusConflict, CodeNotClaimed},
	{http.StatusConflict, CodeTooManyDevices},
	{http.StatusConflict, CodePairingState},
	{http.StatusConflict, CodeInboxFull},
	{http.StatusConflict, CodeItemConflict},
	{http.StatusPreconditionFailed, CodeVersionConflict},
	{http.StatusRequestEntityTooLarge, CodePayloadTooLarge},
	{http.StatusUnsupportedMediaType, CodeUnsupportedMedia},
	{http.StatusMisdirectedRequest, CodeMisdirected},
	{http.StatusUnprocessableEntity, CodeInvalidPayload},
	{http.StatusUnprocessableEntity, CodeInvalidEnvelope},
	{http.StatusUnprocessableEntity, CodeInvalidItem},
	{http.StatusPreconditionRequired, CodePreconditionNeeded},
	{http.StatusTooManyRequests, CodeRateLimited},
	{http.StatusInternalServerError, CodeInternal},
}

// InvalidEnvelopeReasons are the only reasons 422 invalid_envelope may carry: envelope validation
// steps 1 to 5 (spec/envelope.md, section 7).
var InvalidEnvelopeReasons = []string{
	"envelope.malformed",
	"header.malformed",
	"header.not_canonical",
	"header.unsupported",
	"header.wrong_installation",
	"header.wrong_phone_key",
	"signature.invalid",
}

// InvalidItemReasons are the only reasons 422 invalid_item may carry: inbox item validation steps
// 1 to 5 (spec/inbox.md, section 1.4).
var InvalidItemReasons = []string{
	"item.malformed",
	"header.malformed",
	"header.not_canonical",
	"header.unsupported",
	"header.wrong_installation",
	"header.wrong_phone_key",
	"header.unknown_browser",
	"signature.invalid",
}

var (
	statusByCode = func() map[string]int {
		table := make(map[string]int, len(ErrorTable))
		for _, row := range ErrorTable {
			table[row.Code] = row.Status
		}

		return table
	}()
	validItemReasons = func() map[string]bool {
		table := make(map[string]bool, len(InvalidItemReasons))
		for _, reason := range InvalidItemReasons {
			table[reason] = true
		}

		return table
	}()
	validReasons = func() map[string]bool {
		table := make(map[string]bool, len(InvalidEnvelopeReasons))
		for _, reason := range InvalidEnvelopeReasons {
			table[reason] = true
		}

		return table
	}()
)

// Error is an API error answer. Its body is {"error":"<code>"} and nothing else, except that
// version_conflict adds current_version, and invalid_envelope and invalid_item add reason.
type Error struct {
	code    string
	reason  string
	current int64
}

// NewError returns the error with a plain code. A code outside the table, and the two codes that
// carry a member (use VersionConflict, InvalidEnvelope and InvalidItem), become internal, so no handler can put
// a code outside the closed set on the wire.
func NewError(code string) *Error {
	if _, ok := statusByCode[code]; !ok || code == CodeVersionConflict ||
		code == CodeInvalidEnvelope || code == CodeInvalidItem {
		return &Error{code: CodeInternal}
	}

	return &Error{code: code}
}

// VersionConflict is 412 version_conflict with the stored version (0 when there is no snapshot).
func VersionConflict(current int64) *Error {
	return &Error{code: CodeVersionConflict, current: max(current, 0)}
}

// InvalidEnvelope is 422 invalid_envelope with an envelope validation code. A reason outside
// InvalidEnvelopeReasons becomes internal.
func InvalidEnvelope(reason string) *Error {
	if !validReasons[reason] {
		return &Error{code: CodeInternal}
	}

	return &Error{code: CodeInvalidEnvelope, reason: reason}
}

// InvalidItem is 422 invalid_item with an inbox item validation code. A reason outside
// InvalidItemReasons becomes internal.
func InvalidItem(reason string) *Error {
	if !validItemReasons[reason] {
		return &Error{code: CodeInternal}
	}

	return &Error{code: CodeInvalidItem, reason: reason}
}

// Code returns the API error code.
func (e *Error) Code() string { return e.code }

// Status returns the HTTP status.
func (e *Error) Status() int { return statusByCode[e.code] }

func (e *Error) Error() string { return "api error: " + e.code }

// Body returns the exact response body: compact JSON, members in ASCII order, no newline.
func (e *Error) Body() []byte {
	switch e.code {
	case CodeVersionConflict:
		return []byte(`{"current_version":` + strconv.FormatInt(e.current, 10) + `,"error":"` + e.code + `"}`)
	case CodeInvalidEnvelope, CodeInvalidItem:
		return []byte(`{"error":"` + e.code + `","reason":"` + e.reason + `"}`)
	default:
		return []byte(`{"error":"` + e.code + `"}`)
	}
}

// WriteJSON writes a JSON body with Content-Length. A nil body writes the status alone.
func WriteJSON(writer http.ResponseWriter, status int, body []byte) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("Content-Length", strconv.Itoa(len(body)))
	writer.WriteHeader(status)
	_, _ = writer.Write(body)
}

// WriteError writes an API error answer. A nil error is internal.
func WriteError(writer http.ResponseWriter, apiErr *Error) {
	if apiErr == nil {
		apiErr = NewError(CodeInternal)
	}
	switch apiErr.code {
	case CodeMethodNotAllowed:
		// The caller sets Allow before calling; nothing to add here.
	case CodeRateLimited:
		// The rate limiter's window is a minute. A caller that knows better sets its own value first.
		if writer.Header().Get("Retry-After") == "" {
			writer.Header().Set("Retry-After", "60")
		}
	}
	WriteJSON(writer, apiErr.Status(), apiErr.Body())
}

// PayloadError maps the error of a webpair payload parser to the API (spec/README.md, decided
// item 10). A body that is not strict JSON, or whose member set or member types are wrong, is
// payload.malformed and answers 400 bad_request. A well-formed body with a bad value, including an
// unsupported v or protocol (payload.unsupported), answers 422 invalid_payload. A nil error is nil.
// An error that carries no spec code is a bug and answers 500, not a guess.
func PayloadError(err error) *Error {
	if err == nil {
		return nil
	}
	switch specenc.CodeOf(err) {
	case webpair.CodeMalformed:
		return NewError(CodeBadRequest)
	case "":
		return NewError(CodeInternal)
	default:
		return NewError(CodeInvalidPayload)
	}
}

// ReadBody reads the request body that the router has already capped. When ContentLength is
// declared and positive (already verified <= MaxBody by checkBody), it pre-allocates the exact
// slice instead of growing geometrically through io.ReadAll. A body over the cap is 413
// payload_too_large; any other read failure (including a truncated body) is 400 bad_request.
func ReadBody(request *http.Request) ([]byte, *Error) {
	if request.ContentLength > 0 {
		data := make([]byte, request.ContentLength)
		if _, err := io.ReadFull(request.Body, data); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				return nil, NewError(CodePayloadTooLarge)
			}

			return nil, NewError(CodeBadRequest)
		}
		// Drain one byte to verify the sender did not send more than Content-Length.
		var extra [1]byte
		extraN, extraErr := request.Body.Read(extra[:])
		if extraErr != nil && !errors.Is(extraErr, io.EOF) {
			var tooLarge *http.MaxBytesError
			if errors.As(extraErr, &tooLarge) {
				return nil, NewError(CodePayloadTooLarge)
			}

			return nil, NewError(CodeBadRequest)
		}
		if extraN > 0 {
			rest, restErr := io.ReadAll(request.Body)
			if restErr != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(restErr, &tooLarge) {
					return nil, NewError(CodePayloadTooLarge)
				}

				return nil, NewError(CodeBadRequest)
			}
			data = append(data, extra[0])
			data = append(data, rest...)
		}

		return data, nil
	}
	data, err := io.ReadAll(request.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, NewError(CodePayloadTooLarge)
		}

		return nil, NewError(CodeBadRequest)
	}

	return data, nil
}
