package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// snapshotUploadTimeout is PUT /v1/snapshot's own read and write deadline (F-07). A snapshot up to
// MaxSnapshotBody (16 MiB + 32 KiB) over a relayed or slow uplink can outlive the server-wide
// ReadTimeout (15 s) and WriteTimeout (30 s); net/http starts WriteTimeout when headers are read,
// so the handler raises both deadlines before reading the body.
const snapshotUploadTimeout = 2 * time.Minute

// EventHook is told about a stored snapshot after its transaction commits. M16's hub implements it.
type EventHook interface {
	SnapshotPublished(version int64)
}

func snapshotRoutes(deps Deps, transfers *transferSlots) []httpx.Route {
	return []httpx.Route{
		{
			Pattern: "PUT /v1/snapshot", Class: httpx.ClassDefault, Auth: httpx.KindPhone, Body: httpx.BodyOctet,
			MaxBody: httpx.MaxSnapshotBody, Precondition: preconditionPresent, Handler: putSnapshot(deps, transfers),
		},
		{
			Pattern: "GET /v1/snapshot", Class: httpx.ClassDefault, Auth: httpx.KindBrowser,
			Handler: getSnapshot(deps.Backend, transfers),
		},
	}
}

// preconditionPresent is step 2 of PUT /v1/snapshot (decided item 17): neither header is 428, and
// both is 400. It looks only at presence; the values are judged in step 4.
func preconditionPresent(request *http.Request) *httpx.Error {
	hasMatch := len(request.Header.Values("If-Match")) > 0
	hasNone := len(request.Header.Values("If-None-Match")) > 0
	switch {
	case hasMatch && hasNone:
		return httpx.NewError(httpx.CodeBadRequest)
	case !hasMatch && !hasNone:
		return httpx.NewError(httpx.CodePreconditionNeeded)
	}

	return nil
}

// parseETag reads exactly one quoted minimal decimal of at least 1: "1", "42". A leading zero, a
// sign, a weak tag (W/"3"), a list, an unquoted number, whitespace, "*" and anything above 2^53-1
// are not well-formed.
func parseETag(value string) (int64, bool) {
	if len(value) < 3 || value[0] != '"' || value[len(value)-1] != '"' {
		return 0, false
	}
	digits := value[1 : len(value)-1]
	if digits[0] == '0' || strings.IndexFunc(digits, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return 0, false
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || n < 1 || n > specenc.MaxIntegerMagnitude {
		return 0, false
	}

	return n, true
}

// putPrecondition is step 4's parse. If-Match must be one well-formed quoted version, and
// If-None-Match must be exactly "*"; anything else, a duplicate header line included, is 400.
func putPrecondition(request *http.Request) (store.Precondition, bool) {
	if values := request.Header.Values("If-None-Match"); len(values) > 0 {
		if len(values) != 1 || values[0] != "*" {
			return store.Precondition{}, false
		}

		return store.Precondition{None: true}, true
	}
	values := request.Header.Values("If-Match")
	if len(values) != 1 {
		return store.Precondition{}, false
	}
	version, ok := parseETag(values[0])

	return store.Precondition{Version: version}, ok
}

func versionConflict(writer http.ResponseWriter, current int64) {
	httpx.WriteError(writer, httpx.VersionConflict(current))
}

// putSnapshot runs the steps of decided item 17 after the router's own (token, presence, media
// type and size): the precondition against the stored version (4), envelope steps 1 to 5 (5), and
// a greater version (6). The store repeats 4 and 6 inside the write transaction. The server reads
// nothing inside the ciphertext, and logs nothing about the envelope.
func putSnapshot(deps Deps, transfers *transferSlots) http.HandlerFunc {
	backend := deps.Backend

	return func(writer http.ResponseWriter, request *http.Request) {
		release, ok := transfers.begin(writer, request)
		if !ok {
			return
		}
		defer release()

		// An httptest recorder does not support deadlines; a real connection always does.
		controller := http.NewResponseController(writer)
		deadline := time.Now().Add(snapshotUploadTimeout)
		_ = controller.SetReadDeadline(deadline)
		_ = controller.SetWriteDeadline(deadline)
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		precondition, ok := putPrecondition(request)
		if !ok {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeBadRequest))

			return
		}
		stored, err := backend.LatestVersion(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		if precondition.None && stored != 0 || !precondition.None && precondition.Version != stored {
			versionConflict(writer, stored)

			return
		}
		phone, err := backend.Phone(request.Context())
		if err != nil { // ErrNotClaimed: a reset since the token was checked
			httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))

			return
		}
		header, err := mirrorenv.VerifyForStore(body, mirrorenv.Pins{
			InstallationID: phone.InstallationID, PhoneSigningPublicKey: phone.SigningKey,
		})
		if err != nil {
			// A reason outside the seven codes of steps 1 to 5 becomes 500 inside InvalidEnvelope.
			httpx.WriteError(writer, httpx.InvalidEnvelope(specenc.CodeOf(err)))

			return
		}
		if header.Version <= stored {
			versionConflict(writer, stored)

			return
		}
		err = backend.PutSnapshot(request.Context(), store.PutInput{
			Envelope: body, Version: header.Version, Precondition: precondition,
			InstallationID: phone.InstallationID, SigningKey: phone.SigningKey,
		})
		var conflict *store.ConflictError
		switch {
		case errors.As(err, &conflict):
			versionConflict(writer, conflict.Current)
		case errors.Is(err, store.ErrInstallationChanged):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			if deps.Events != nil {
				deps.Events.SnapshotPublished(header.Version)
			}
			httpx.WriteJSON(writer, http.StatusOK, []byte(`{"version":`+strconv.FormatInt(header.Version, 10)+`}`))
		}
	}
}

// getSnapshot serves the latest envelope with ETag "N". An If-None-Match that is exactly the
// stored version's tag gives 304. A malformed If-None-Match (a list, W/"N", "*", an unquoted
// number) is ignored and the envelope is sent whole: the full body is always a correct answer, and
// the browser's own conditional request is always one well-formed tag.
func getSnapshot(backend Backend, transfers *transferSlots) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		version, err := backend.LatestVersion(request.Context())
		if err != nil {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		if version == 0 {
			httpx.WriteError(writer, httpx.NewError(httpx.CodeNoSnapshot))

			return
		}
		etag := `"` + strconv.FormatInt(version, 10) + `"`
		if values := request.Header.Values("If-None-Match"); len(values) == 1 && values[0] == etag {
			writer.Header().Set("ETag", etag)
			writer.WriteHeader(http.StatusNotModified)

			return
		}
		release, ok := transfers.begin(writer, request)
		if !ok {
			return
		}
		defer release()

		snapshot, err := backend.Latest(request.Context())
		switch {
		case errors.Is(err, store.ErrNoSnapshot):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeNoSnapshot))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			// Raise the write deadline before sending a potentially 16 MiB snapshot so a relayed
			// tailnet download outlives the server-wide WriteTimeout (30 s).
			_ = http.NewResponseController(writer).SetWriteDeadline(time.Now().Add(snapshotUploadTimeout))
			// The version and the bytes come from one read, so the ETag always names the body.
			writer.Header().Set("ETag", `"`+strconv.FormatInt(snapshot.Version, 10)+`"`)
			writer.Header().Set("Content-Type", "application/octet-stream")
			writer.Header().Set("Content-Length", strconv.Itoa(len(snapshot.Envelope)))
			writer.WriteHeader(http.StatusOK)
			_, _ = writer.Write(snapshot.Envelope)
		}
	}
}
