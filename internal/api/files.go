package api

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

// What the server reads of a file body (spec/inbox.md part 7.2): its magic and its length, nothing
// else. internal/fileblob, which seals and opens bodies, is never linked into lnweb; a test checks
// that these values agree with it.
const (
	fileMagic       = "LNWEBFV1"
	minFileBodySize = len(fileMagic) + 1 + 16 // a one-byte file, its magic and its tag
	// fileTransferTimeout is each file route's own deadline (E23). A 16 MiB body over a relayed tailnet
	// path can take longer than the server-wide ReadTimeout (15 s) and WriteTimeout (30 s), which must
	// not cut it. net/http starts the WriteTimeout when the request's headers are read, so the upload
	// sets its write deadline as well as its read deadline: otherwise a long upload is stored and its
	// answer is never written.
	fileTransferTimeout = 5 * time.Minute
)

func fileRoutes(backend Backend, transfers *transferSlots) []httpx.Route {
	return []httpx.Route{
		{
			Pattern: "PUT /v1/inbox/{id}/file", Class: httpx.ClassInbox, ID: httpx.IDItem, Auth: httpx.KindBrowser,
			Body: httpx.BodyOctet, MaxBody: httpx.MaxFileBody, Handler: putFile(backend, transfers),
		},
		{
			Pattern: "GET /v1/inbox/{id}/file", Class: httpx.ClassDefault, ID: httpx.IDItem, Auth: httpx.KindPhone,
			Handler: getFile(backend, transfers),
		},
	}
}

// readFileBody reads a PUT /v1/inbox/{id}/file body while checking the minimum length and 8-byte
// magic before allocating up to 16 MiB when Content-Length is known.
func readFileBody(request *http.Request) ([]byte, *httpx.Error) {
	if request.ContentLength < 0 {
		body, apiErr := httpx.ReadBody(request)
		if apiErr != nil {
			return nil, apiErr
		}
		if len(body) < minFileBodySize || !bytes.HasPrefix(body, []byte(fileMagic)) {
			return nil, httpx.NewError(httpx.CodeInvalidPayload)
		}

		return body, nil
	}
	if request.ContentLength < int64(minFileBodySize) {
		return nil, httpx.NewError(httpx.CodeInvalidPayload)
	}
	var prefix [len(fileMagic)]byte
	if _, err := io.ReadFull(request.Body, prefix[:]); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, httpx.NewError(httpx.CodePayloadTooLarge)
		}

		return nil, httpx.NewError(httpx.CodeBadRequest)
	}
	if string(prefix[:]) != fileMagic {
		return nil, httpx.NewError(httpx.CodeInvalidPayload)
	}
	body := make([]byte, request.ContentLength)
	copy(body, prefix[:])
	if _, err := io.ReadFull(request.Body, body[len(fileMagic):]); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, httpx.NewError(httpx.CodePayloadTooLarge)
		}

		return nil, httpx.NewError(httpx.CodeBadRequest)
	}
	var extra [1]byte
	n, err := request.Body.Read(extra[:])
	if n > 0 {
		return nil, httpx.NewError(httpx.CodePayloadTooLarge)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return nil, httpx.NewError(httpx.CodePayloadTooLarge)
		}

		return nil, httpx.NewError(httpx.CodeBadRequest)
	}

	return body, nil
}

// putFile implements PUT /v1/inbox/{id}/file. The router has checked the token, the media type and
// the declared size. This sets the upload's own deadlines, reads the body (413 over the cap),
// checks its framing (422 invalid_payload), then stores it (409 item_conflict, 409 inbox_full). The
// server reads nothing else inside the body and logs nothing about it.
func putFile(backend Backend, transfers *transferSlots) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		release, ok := transfers.begin(writer, request)
		if !ok {
			return
		}
		defer release()

		// An httptest recorder does not support deadlines; a real connection always does.
		controller := http.NewResponseController(writer)
		deadline := time.Now().Add(fileTransferTimeout)
		_ = controller.SetReadDeadline(deadline)
		_ = controller.SetWriteDeadline(deadline)
		body, apiErr := readFileBody(request)
		if apiErr != nil {
			httpx.WriteError(writer, apiErr)

			return
		}
		principal, _ := httpx.PrincipalFrom(request.Context())
		itemID := request.PathValue("id")
		receivedAt, err := backend.PutFile(request.Context(), store.NewFile{
			ItemID: itemID, BrowserDeviceID: principal.DeviceID, Body: body,
		})
		switch {
		case errors.Is(err, store.ErrItemConflict):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeItemConflict))
		case errors.Is(err, store.ErrInboxFull):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInboxFull))
		case errors.Is(err, store.ErrNotActiveBrowser):
			// Revoked after the token was checked (another process): the browser erases itself.
			httpx.WriteError(writer, httpx.NewError(httpx.CodeDeviceRevoked))
		case errors.Is(err, store.ErrUnknownBrowser):
			// A reset since the token was checked.
			httpx.WriteError(writer, httpx.NewError(httpx.CodeUnknownDevice))
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))
		default:
			httpx.WriteJSON(writer, http.StatusOK, []byte(`{"item_id":"`+itemID+
				`","received_at_ms":`+strconv.FormatInt(receivedAt, 10)+`}`))
		}
	}
}

// getFile implements GET /v1/inbox/{id}/file: the body, when an item with that ID is waiting and
// the item's own browser stored it; otherwise 404 not_found. The download sets its own write
// deadline before it writes.
func getFile(backend Backend, transfers *transferSlots) http.HandlerFunc {
	return func(writer http.ResponseWriter, request *http.Request) {
		release, ok := transfers.begin(writer, request)
		if !ok {
			return
		}
		defer release()

		body, err := backend.File(request.Context(), request.PathValue("id"))
		switch {
		case errors.Is(err, store.ErrNoFile):
			httpx.WriteError(writer, httpx.NewError(httpx.CodeNotFound))

			return
		case err != nil:
			httpx.WriteError(writer, httpx.NewError(httpx.CodeInternal))

			return
		}
		_ = http.NewResponseController(writer).SetWriteDeadline(time.Now().Add(fileTransferTimeout))
		writer.Header().Set("Content-Type", "application/octet-stream")
		writer.Header().Set("Content-Length", strconv.Itoa(len(body)))
		writer.WriteHeader(http.StatusOK)
		_, _ = writer.Write(body) //nolint:gosec // ciphertext served as application/octet-stream with nosniff, to the phone only
	}
}
