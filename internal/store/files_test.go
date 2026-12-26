package store_test

import (
	"bytes"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

func putFile(t *testing.T, s *store.Store, browser string, n int, body []byte) (int64, error) {
	t.Helper()

	return s.PutFile(t.Context(), store.NewFile{ItemID: itemID(n), BrowserDeviceID: browser, Body: body})
}

func fileCount(t *testing.T, s *store.Store) int {
	t.Helper()
	contents, err := s.Contents(t.Context())
	if err != nil {
		t.Fatal(err)
	}

	return contents.Files
}

func TestFileLimitsAreTheSpecs(t *testing.T) {
	if store.MaxFileBytesPerBrowser != 67_108_864 || store.MaxFileBytesTotal != 134_217_728 || store.FileOrphanAge != 24*time.Hour {
		t.Error("the file limits are not those of spec/api.md")
	}
}

func TestPutFileStoresAndIsIdempotent(t *testing.T) {
	s, c, _ := inboxStore(t, 2)
	c.now = time.UnixMilli(2000)
	at, err := putFile(t, s, "b0", 1, []byte("LNWEBFV1 body one"))
	if err != nil || at != 2000 {
		t.Fatalf("PutFile = %d, %v", at, err)
	}
	c.now = time.UnixMilli(3000)
	if again, err := putFile(t, s, "b0", 1, []byte("LNWEBFV1 body one")); err != nil || again != 2000 {
		t.Errorf("the same bytes again = %d, %v; want the first time", again, err)
	}
	if _, err := putFile(t, s, "b0", 1, []byte("LNWEBFV1 body two")); !errors.Is(err, store.ErrItemConflict) {
		t.Errorf("other bytes: %v", err)
	}
	if _, err := putFile(t, s, "b1", 1, []byte("LNWEBFV1 body one")); !errors.Is(err, store.ErrItemConflict) {
		t.Errorf("another browser, same bytes: %v", err)
	}
	if fileCount(t, s) != 1 {
		t.Errorf("%d bodies", fileCount(t, s))
	}
}

func TestPutFileRefusesAnotherBrowsersItemID(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	put(t, s, "b1", 1)
	if _, err := putFile(t, s, "b0", 1, []byte("body")); !errors.Is(err, store.ErrItemConflict) {
		t.Errorf("another browser's waiting item: %v", err)
	}
	put(t, s, "b0", 2)
	if _, err := putFile(t, s, "b0", 2, []byte("body")); err != nil {
		t.Errorf("its own waiting item: %v", err)
	}
}

func TestPutFileNeedsAnActiveKnownBrowser(t *testing.T) {
	s, _, dir := inboxStore(t, 1)
	addDevice(t, raw(t, dir), "gone", "browser", 50, true)
	for browser, want := range map[string]error{
		"gone": store.ErrNotActiveBrowser, "nobody": store.ErrUnknownBrowser, "phone": store.ErrUnknownBrowser,
	} {
		if _, err := putFile(t, s, browser, 1, []byte("body")); !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", browser, err, want)
		}
	}
}

func TestFileCapsPerBrowserAndInTotal(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	s.SetFileCaps(100, 150)
	body := func(n int) []byte { return bytes.Repeat([]byte{'x'}, n) }
	steps := []struct {
		browser string
		n, size int
		full    bool
	}{
		{"b0", 1, 60, false},
		{"b0", 2, 41, true}, // 101 for b0
		{"b0", 3, 40, false},
		{"b1", 4, 51, true}, // 151 in total
		{"b1", 5, 50, false},
		{"b1", 6, 1, true},
	}
	for _, step := range steps {
		_, err := putFile(t, s, step.browser, step.n, body(step.size))
		if full := errors.Is(err, store.ErrInboxFull); full != step.full || err != nil && !full {
			t.Errorf("%s body %d of %d bytes: %v, want full=%v", step.browser, step.n, step.size, err, step.full)
		}
	}
	// A body already stored is answered again even when the caps are reached.
	if _, err := putFile(t, s, "b0", 1, body(60)); err != nil {
		t.Errorf("the same body again at the cap: %v", err)
	}
}

func TestFileRowCountCapsPerBrowserAndInTotal(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	s.SetFileCountCaps(2, 3)
	for _, n := range []int{1, 2} {
		if _, err := putFile(t, s, "b0", n, []byte("a")); err != nil {
			t.Fatalf("b0 file %d: %v", n, err)
		}
	}
	if _, err := putFile(t, s, "b0", 3, []byte("a")); !errors.Is(err, store.ErrInboxFull) {
		t.Fatalf("b0 3rd file = %v, want ErrInboxFull", err)
	}
	if _, err := putFile(t, s, "b1", 4, []byte("a")); err != nil {
		t.Fatalf("b1 1st file = %v", err)
	}
	if _, err := putFile(t, s, "b1", 5, []byte("a")); !errors.Is(err, store.ErrInboxFull) {
		t.Fatalf("total 4th file = %v, want ErrInboxFull", err)
	}
	// Idempotent re-upload still works at the count cap.
	if _, err := putFile(t, s, "b0", 1, []byte("a")); err != nil {
		t.Fatalf("idempotent re-upload at count cap = %v", err)
	}
}

func TestFileCapHoldsAcrossConcurrentUploads(t *testing.T) {
	s, _, _ := inboxStore(t, 1)
	s.SetFileCaps(100, 1000)
	var wg sync.WaitGroup
	var mu sync.Mutex
	stored := 0
	for n := range 10 {
		wg.Go(func() {
			if _, err := putFile(t, s, "b0", n+1, bytes.Repeat([]byte{"abcdefghij"[n]}, 30)); err == nil {
				mu.Lock()
				stored++
				mu.Unlock()
			} else if !errors.Is(err, store.ErrInboxFull) {
				t.Errorf("upload %d: %v", n, err)
			}
		})
	}
	wg.Wait()
	if stored != 3 || fileCount(t, s) != 3 {
		t.Errorf("%d stored, %d bodies; want 3", stored, fileCount(t, s))
	}
}

func TestTheLargestBodyIsStoredAndReadBack(t *testing.T) {
	s, _, _ := inboxStore(t, 1)
	body := bytes.Repeat([]byte("0123456789abcdef"), (16<<20+24)/16)
	body = append(body, make([]byte, (16<<20+24)%16)...)
	if _, err := putFile(t, s, "b0", 1, body); err != nil {
		t.Fatal(err)
	}
	put(t, s, "b0", 1)
	got, err := s.File(t.Context(), itemID(1))
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("File = %d bytes, %v", len(got), err)
	}
}

func TestFileNeedsTheWaitingItemOfTheSameBrowser(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	if _, err := putFile(t, s, "b0", 1, []byte("body one")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.File(t.Context(), itemID(1)); !errors.Is(err, store.ErrNoFile) {
		t.Errorf("a body without its item: %v", err)
	}
	put(t, s, "b0", 1)
	if got, err := s.File(t.Context(), itemID(1)); err != nil || string(got) != "body one" {
		t.Errorf("File = %q, %v", got, err)
	}
	// b1 stores a body first, then b0 posts an item with the same ID: the body is not b0's.
	if _, err := putFile(t, s, "b1", 2, []byte("body two")); err != nil {
		t.Fatal(err)
	}
	put(t, s, "b0", 2)
	if _, err := s.File(t.Context(), itemID(2)); !errors.Is(err, store.ErrNoFile) {
		t.Errorf("another browser's body: %v", err)
	}
	put(t, s, "b0", 3)
	if _, err := s.File(t.Context(), itemID(3)); !errors.Is(err, store.ErrNoFile) {
		t.Errorf("an item without a body: %v", err)
	}
}

func TestBodiesWithoutAnItemExpireAfter24Hours(t *testing.T) {
	s, c, _ := inboxStore(t, 1)
	start := time.UnixMilli(1_000_000)
	c.now = start
	for _, n := range []int{1, 2} {
		if _, err := putFile(t, s, "b0", n, []byte("body")); err != nil {
			t.Fatal(err)
		}
	}
	put(t, s, "b0", 2) // the second body has its item
	c.now = start.Add(store.FileOrphanAge)
	if n, err := s.SweepFiles(t.Context()); err != nil || n != 0 {
		t.Errorf("exactly 24 hours: swept %d, %v", n, err)
	}
	c.now = start.Add(store.FileOrphanAge + time.Millisecond)
	if n, err := s.SweepFiles(t.Context()); err != nil || n != 1 || fileCount(t, s) != 1 {
		t.Errorf("after 24 hours: swept %d, %v, %d left", n, err, fileCount(t, s))
	}
	// An upload sweeps too, before the caps: an expired body no longer counts.
	s.SetFileCaps(10, 10)
	if _, err := putFile(t, s, "b0", 3, []byte("12345")); err != nil {
		t.Fatal(err)
	}
	c.now = c.now.Add(store.FileOrphanAge + time.Millisecond)
	if _, err := putFile(t, s, "b0", 4, []byte("123456")); err != nil {
		t.Errorf("an expired body still counted: %v", err)
	}
	if fileCount(t, s) != 2 { // body 2 (its item waits) and body 4
		t.Errorf("%d bodies, want 2", fileCount(t, s))
	}
}

func TestEveryDeletionPathDeletesBodies(t *testing.T) {
	s, _, dir := inboxStore(t, 3)
	for n, browser := range map[int]string{1: "b0", 2: "b0", 3: "b0", 4: "b1", 5: "b2"} {
		if _, err := putFile(t, s, browser, n, []byte("body")); err != nil {
			t.Fatal(err)
		}
		put(t, s, browser, n)
	}
	if _, err := putFile(t, s, "b0", 6, []byte("orphan")); err != nil {
		t.Fatal(err)
	}
	// Acknowledgement deletes the item and its body.
	if err := s.AckItem(t.Context(), itemID(1)); err != nil || fileCount(t, s) != 5 {
		t.Errorf("ack: %v, %d bodies", err, fileCount(t, s))
	}
	// Another browser's withdrawal touches nothing; the owner's deletes both.
	if err := s.DeleteOwnItem(t.Context(), "b1", itemID(2)); !errors.Is(err, store.ErrNoItem) || fileCount(t, s) != 5 {
		t.Errorf("another browser's withdrawal: %v, %d bodies", err, fileCount(t, s))
	}
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(2)); err != nil || fileCount(t, s) != 4 {
		t.Errorf("withdrawal: %v, %d bodies", err, fileCount(t, s))
	}
	// Withdrawing an ID with only a body deletes the body and still answers no item.
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(6)); !errors.Is(err, store.ErrNoItem) || fileCount(t, s) != 3 {
		t.Errorf("withdrawing a body without an item: %v, %d bodies", err, fileCount(t, s))
	}
	// Revocation deletes that browser's bodies only.
	if err := s.RevokeBrowser(t.Context(), "b0"); err != nil || fileCount(t, s) != 2 {
		t.Errorf("revoke: %v, %d bodies", err, fileCount(t, s))
	}
	// Deleting a device row (as Reset does) cascades. Both statements run on one connection.
	conn, err := raw(t, dir).Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	for _, statement := range []string{`PRAGMA foreign_keys = ON`, `DELETE FROM devices WHERE device_id = 'b1'`} {
		if _, err := conn.ExecContext(t.Context(), statement); err != nil {
			t.Fatal(err)
		}
	}
	if fileCount(t, s) != 1 {
		t.Errorf("%d bodies after deleting b1's row", fileCount(t, s))
	}
	// Reset deletes the rest and reports it.
	deleted, _, err := s.Reset(t.Context())
	if err != nil || deleted.Files != 1 || fileCount(t, s) != 0 {
		t.Errorf("reset: %+v, %v, %d bodies", deleted, err, fileCount(t, s))
	}
}
