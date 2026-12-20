package api_test

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func fileItemID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

func filePath(n int) string { return "/v1/inbox/" + fileItemID(n) + "/file" }

// framed is a body of size bytes that passes the server's framing check: the magic, then filler.
func framed(size int, fill byte) []byte {
	body := bytes.Repeat([]byte{fill}, size)
	copy(body, fileblob.Magic)

	return body
}

func (r *inboxRig) putFile(t *testing.T, browser string, n int, body []byte) *httptest.ResponseRecorder {
	t.Helper()

	return r.request(t, "PUT", filePath(n), r.tokens[browser], body, nil)
}

func (r *inboxRig) fileRows(t *testing.T) int {
	t.Helper()
	var rows int
	if err := rawDB(t, r.e).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM inbox_files`).Scan(&rows); err != nil {
		t.Fatal(err)
	}

	return rows
}

// The server's view of a body is the Go reference's: the magic and the smallest and largest body.
func TestFileFramingAgreesWithTheReference(t *testing.T) {
	r := newInboxRig(t)
	if httpx.MaxFileBody != fileblob.MaxBodySize {
		t.Errorf("httpx.MaxFileBody %d, fileblob.MaxBodySize %d", httpx.MaxFileBody, fileblob.MaxBodySize)
	}
	sealed, err := fileblob.Seal([]byte("x"), fileblob.MediaCSV, fileItemID(1), r.installationID)
	if err != nil {
		t.Fatal(err)
	}
	if got := r.putFile(t, "A", 1, sealed.Body); got.Code != 200 || len(sealed.Body) != fileblob.MinBodySize {
		t.Errorf("the smallest sealed body (%d bytes): %d %s", len(sealed.Body), got.Code, got.Body)
	}
	assertCode(t, r.putFile(t, "A", 2, sealed.Body[:fileblob.MinBodySize-1]), 422, "invalid_payload")
	other := bytes.Clone(sealed.Body)
	other[7] = '2' // LNWEBFV2
	assertCode(t, r.putFile(t, "A", 3, other), 422, "invalid_payload")
}

func TestPutFileChecksInOrder(t *testing.T) {
	r := newInboxRig(t)
	body := framed(100, 'a')
	assertCode(t, r.request(t, "PUT", filePath(1), "", body, nil), 401, "unauthorized")
	assertCode(t, r.request(t, "PUT", filePath(1), r.tokens["phone"], body, nil), 403, "forbidden")
	assertCode(t, r.request(t, "PUT", filePath(1), r.tokens["A"], body, map[string]string{"Content-Type": "application/json"}), 415, "unsupported_media_type")
	assertCode(t, r.putFile(t, "A", 1, framed(httpx.MaxFileBody+1, 'a')), 413, "payload_too_large")
	// Framing comes before the conflict check: a short body under a stored ID is 422, not 409.
	if got := r.putFile(t, "A", 1, body); got.Code != 200 || !regexp.MustCompile(`^\{"item_id":"`+fileItemID(1)+`","received_at_ms":[0-9]+\}$`).MatchString(got.Body.String()) {
		t.Fatalf("upload = %d %s", got.Code, got.Body)
	}
	assertCode(t, r.putFile(t, "A", 1, body[:20]), 422, "invalid_payload")
	assertCode(t, r.putFile(t, "A", 1, framed(100, 'b')), 409, "item_conflict")
}

func TestPutFileIsIdempotentAndConflicts(t *testing.T) {
	r := newInboxRig(t)
	first := r.putFile(t, "A", 1, framed(64, 'a'))
	if first.Code != 200 {
		t.Fatalf("upload = %d %s", first.Code, first.Body)
	}
	if again := r.putFile(t, "A", 1, framed(64, 'a')); again.Code != 200 || again.Body.String() != first.Body.String() {
		t.Errorf("the same bytes again: %d %s, first %s", again.Code, again.Body, first.Body)
	}
	assertCode(t, r.putFile(t, "A", 1, framed(64, 'b')), 409, "item_conflict")
	assertCode(t, r.putFile(t, "B", 1, framed(64, 'a')), 409, "item_conflict")
	// B's waiting item holds ID 2: A cannot store a body under it; B can.
	if got := r.post(t, "B", r.seal(t, "B", 2, `{"v":1}`)); got.Code != 200 {
		t.Fatal(got.Body)
	}
	assertCode(t, r.putFile(t, "A", 2, framed(64, 'a')), 409, "item_conflict")
	if got := r.putFile(t, "B", 2, framed(64, 'a')); got.Code != 200 {
		t.Errorf("B under its own item: %d %s", got.Code, got.Body)
	}
}

// A browser's bodies add up to at most 64 MiB, the new one included: three bodies of the largest
// size and one that fills the rest fit, and then not one more byte.
func TestPutFilePerBrowserCap(t *testing.T) {
	r := newInboxRig(t)
	for n := 1; n <= 3; n++ {
		if got := r.putFile(t, "A", n, framed(httpx.MaxFileBody, byte(n))); got.Code != 200 {
			t.Fatalf("body %d: %d %s", n, got.Code, got.Body)
		}
	}
	rest := 64<<20 - 3*httpx.MaxFileBody
	if got := r.putFile(t, "A", 4, framed(rest, 4)); got.Code != 200 {
		t.Fatalf("the body that fills the cap: %d %s", got.Code, got.Body)
	}
	assertCode(t, r.putFile(t, "A", 5, framed(fileblob.MinBodySize, 5)), 409, "inbox_full")
	// Another browser still has room.
	if got := r.putFile(t, "B", 6, framed(fileblob.MinBodySize, 6)); got.Code != 200 {
		t.Errorf("B: %d %s", got.Code, got.Body)
	}
}

func TestGetFile(t *testing.T) {
	r := newInboxRig(t)
	body := framed(300, 'f')
	if got := r.putFile(t, "A", 1, body); got.Code != 200 {
		t.Fatal(got.Body)
	}
	phone := r.tokens["phone"]
	assertCode(t, r.request(t, "GET", filePath(1), r.tokens["A"], nil, nil), 403, "forbidden")
	assertCode(t, r.request(t, "GET", filePath(1), phone, nil, nil), 404, "not_found") // no item yet
	assertCode(t, r.request(t, "GET", filePath(9), phone, nil, nil), 404, "not_found")
	if got := r.post(t, "A", r.seal(t, "A", 1, `{"v":1}`)); got.Code != 200 {
		t.Fatal(got.Body)
	}
	got := r.request(t, "GET", filePath(1), phone, nil, nil)
	if got.Code != 200 || !bytes.Equal(got.Body.Bytes(), body) || got.Header().Get("Content-Type") != "application/octet-stream" ||
		got.Header().Get("Content-Length") != "300" {
		t.Errorf("GET = %d, %d bytes, %v", got.Code, got.Body.Len(), got.Header())
	}
	// B stores a body under ID 2, then A posts the item: the body is not the item's.
	if got := r.putFile(t, "B", 2, body); got.Code != 200 {
		t.Fatal(got.Body)
	}
	if got := r.post(t, "A", r.seal(t, "A", 2, `{"v":1}`)); got.Code != 200 {
		t.Fatal(got.Body)
	}
	assertCode(t, r.request(t, "GET", filePath(2), phone, nil, nil), 404, "not_found")
}

func TestFileBodiesGoWithTheirItems(t *testing.T) {
	r := newInboxRig(t)
	for n, browser := range map[int]string{1: "A", 2: "A", 3: "B", 4: "C"} {
		if got := r.putFile(t, browser, n, framed(50, "abcdefgh"[n])); got.Code != 200 {
			t.Fatal(got.Body)
		}
		if got := r.post(t, browser, r.seal(t, browser, n, `{"v":1}`)); got.Code != 200 {
			t.Fatal(got.Body)
		}
	}
	phone := r.tokens["phone"]
	if got := r.request(t, "POST", "/v1/inbox/"+fileItemID(1)+"/ack", phone, nil, nil); got.Code != 204 || r.fileRows(t) != 3 {
		t.Errorf("ack: %d, %d bodies", got.Code, r.fileRows(t))
	}
	assertCode(t, r.request(t, "GET", filePath(1), phone, nil, nil), 404, "not_found")
	if got := r.request(t, "DELETE", "/v1/inbox/"+fileItemID(2), r.tokens["A"], nil, nil); got.Code != 204 || r.fileRows(t) != 2 {
		t.Errorf("withdraw: %d, %d bodies", got.Code, r.fileRows(t))
	}
	if got := r.request(t, "DELETE", "/v1/devices/"+r.devices["B"], phone, nil, nil); got.Code != 204 || r.fileRows(t) != 1 {
		t.Errorf("revoke: %d, %d bodies", got.Code, r.fileRows(t))
	}
	if got := r.request(t, "POST", "/v1/wipe", phone, nil, nil); got.Code != 204 || r.fileRows(t) != 0 {
		t.Errorf("wipe: %d, %d bodies", got.Code, r.fileRows(t))
	}
}

func TestFilePathMethods(t *testing.T) {
	r := newInboxRig(t)
	for _, method := range []string{"POST", "DELETE", "HEAD"} {
		got := r.request(t, method, filePath(1), r.tokens["A"], nil, nil)
		if got.Code != 405 || got.Header().Get("Allow") != "GET, PUT" {
			t.Errorf("%s: %d, Allow %q", method, got.Code, got.Header().Get("Allow"))
		}
	}
	for _, path := range []string{"/v1/inbox/mine/file", "/v1/inbox/NOT-A-UUID/file", "/v1/inbox/AAAAAAAA-0000-4000-8000-000000000001/file"} {
		assertCode(t, r.request(t, "GET", path, r.tokens["phone"], nil, nil), 404, "not_found")
		assertCode(t, r.request(t, "PUT", path, r.tokens["A"], framed(30, 'a'), nil), 404, "not_found")
	}
}

func TestFileRoutesLogNothingOfTheBody(t *testing.T) {
	r := newInboxRig(t)
	body := framed(80, 'q')
	copy(body[8:], "secret-file-content")
	r.putFile(t, "A", 1, body)
	r.post(t, "A", r.seal(t, "A", 1, `{"v":1}`))
	r.request(t, "GET", filePath(1), r.tokens["phone"], nil, nil)
	logs := r.e.logs.String()
	if !strings.Contains(logs, `route="PUT /v1/inbox/{id}/file"`) || !strings.Contains(logs, `route="GET /v1/inbox/{id}/file"`) {
		t.Fatalf("the file requests were not logged: %q", logs)
	}
	for _, secret := range []string{"secret-file-content", hex.EncodeToString(body[8:20]), specenc.EncodeB64(body), fileItemID(1), r.tokens["A"], r.tokens["phone"]} {
		if strings.Contains(logs, secret) {
			t.Errorf("a log line holds %.30q", secret)
		}
	}
}

// slowReader hands out data a chunk at a time and pauses before each new chunk, like an upload over
// a slow link.
type slowReader struct {
	data  []byte
	chunk int
	pause time.Duration
	pos   int
}

func (s *slowReader) Read(p []byte) (int, error) {
	if s.pos >= len(s.data) {
		return 0, io.EOF
	}
	if s.pos > 0 && s.pos%s.chunk == 0 {
		time.Sleep(s.pause)
	}
	n := min(len(p), s.chunk-s.pos%s.chunk, len(s.data)-s.pos)
	copy(p, s.data[s.pos:s.pos+n])
	s.pos += n

	return n, nil
}

// The file routes set their own deadlines (E23), so a slow 16 MiB upload and a slow download outlive
// the server-wide timeouts. The test server's timeouts are 300 ms instead of 15 and 30 s, and each
// transfer takes over a second. A small item posted just as slowly is cut off, which shows the
// throttle really exceeds the server's own timeout.
func TestSlowFileTransfersOutliveTheServerTimeouts(t *testing.T) {
	r := newInboxRig(t)
	server := httptest.NewUnstartedServer(r.e.handler)
	server.Config.ReadTimeout = 300 * time.Millisecond
	server.Config.WriteTimeout = 300 * time.Millisecond
	server.Start()
	t.Cleanup(server.Close)
	send := func(method, path, token string, body []byte, chunk int, pause time.Duration) (*http.Response, error) {
		var reader io.Reader
		if body != nil {
			reader = &slowReader{data: body, chunk: chunk, pause: pause}
		}
		request, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, reader)
		if err != nil {
			t.Fatal(err)
		}
		request.ContentLength = int64(len(body))
		request.Header.Set("Authorization", "Bearer "+token)
		if body != nil {
			request.Header.Set("Content-Type", "application/octet-stream")
		}

		return server.Client().Do(request)
	}

	// The control: an item posted at a few hundred bytes per 200 ms is cut off.
	item := r.seal(t, "A", 1, `{"v":1}`)
	response, err := send("POST", "/v1/inbox", r.tokens["A"], item, 100, 200*time.Millisecond)
	if err == nil {
		_ = response.Body.Close()
		if response.StatusCode == 200 {
			t.Fatal("a slow item upload was not cut off: the throttle does not exceed the server's ReadTimeout")
		}
	}

	body := framed(httpx.MaxFileBody, 'z')
	body[len(body)-1] = '!'
	start := time.Now()
	response, err = send("PUT", filePath(1), r.tokens["A"], body, 1<<20, 90*time.Millisecond)
	if err != nil {
		t.Fatalf("slow upload: %v", err)
	}
	answer, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if response.StatusCode != 200 || time.Since(start) < time.Second {
		t.Fatalf("slow upload: %d %s after %v", response.StatusCode, answer, time.Since(start))
	}
	if got := r.post(t, "A", item); got.Code != 200 {
		t.Fatal(got.Body)
	}

	start = time.Now()
	response, err = send("GET", filePath(1), r.tokens["phone"], nil, 0, 0)
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = response.Body.Close() }()
	var got bytes.Buffer
	buffer := make([]byte, 1<<20)
	for {
		n, err := io.ReadFull(response.Body, buffer)
		got.Write(buffer[:n])
		if err != nil {
			break
		}
		time.Sleep(90 * time.Millisecond)
	}
	if !bytes.Equal(got.Bytes(), body) || time.Since(start) < time.Second {
		t.Errorf("slow download: %d of %d bytes after %v", got.Len(), len(body), time.Since(start))
	}
}

var routeRow = regexp.MustCompile("^\\| `((?:GET|POST|PUT|DELETE) /v1/[^`]*)` \\|.*\\| (none|strict|default|inbox) \\|$")

// Every route of spec/api.md section 1 is served with the rate class the table gives it, and the
// route table serves nothing else.
func TestRouteTableEqualsTheSpec(t *testing.T) {
	doc, err := readSpec("api.md")
	if err != nil {
		t.Fatal(err)
	}
	section := doc[strings.Index(doc, "\n## 1. Routes\n"):strings.Index(doc, "\n## 2. ")]
	classes := map[string]httpx.Class{"none": httpx.ClassNone, "strict": httpx.ClassStrict, "default": httpx.ClassDefault, "inbox": httpx.ClassInbox}
	want := map[string]httpx.Class{}
	for _, line := range strings.Split(section, "\n") {
		if m := routeRow.FindStringSubmatch(line); m != nil {
			want[m[1]] = classes[m[2]]
		}
	}
	served := map[string]httpx.Class{}
	for _, route := range newInboxRig(t).e.routes {
		served[route.Pattern] = route.Class
	}
	if len(want) != 20 {
		t.Fatalf("api.md lists %d /v1/ routes, want 20 (GET /healthz is not a /v1/ route)", len(want))
	}
	for pattern, class := range want {
		if got, ok := served[pattern]; !ok || got != class {
			t.Errorf("%s: served %v (class %d), api.md says class %d", pattern, ok, got, class)
		}
	}
	for pattern := range served {
		if _, ok := want[pattern]; !ok {
			t.Errorf("%s is served but not in api.md", pattern)
		}
	}
}

func readSpec(name string) (string, error) {
	data, err := os.ReadFile("../../spec/" + name) //nolint:gosec // fixed test paths

	return string(data), err
}
