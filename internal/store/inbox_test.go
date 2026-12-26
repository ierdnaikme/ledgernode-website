package store_test

import (
	"bytes"
	"errors"
	"fmt"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/store"
)

func itemID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

func put(t *testing.T, s *store.Store, browser string, n int) int64 {
	t.Helper()
	at, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(n), BrowserDeviceID: browser, Item: []byte("item " + strconv.Itoa(n))})
	if err != nil {
		t.Fatalf("PutItem %d: %v", n, err)
	}

	return at
}

func itemCount(t *testing.T, s *store.Store) int {
	t.Helper()
	contents, err := s.Contents(t.Context())
	if err != nil {
		t.Fatal(err)
	}

	return contents.Items
}

// inboxStore opens a store with a phone and n active browsers named b0, b1, and so on.
func inboxStore(t *testing.T, browsers int) (*store.Store, *clock, string) {
	t.Helper()
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1000)}
	s := open(t, dir, c)
	db := raw(t, dir)
	addDevice(t, db, "phone", "phone", 100, false)
	for i := range browsers {
		addDevice(t, db, "b"+strconv.Itoa(i), "browser", byte(i), false)
	}

	return s, c, dir
}

func TestPutItemStoresAndListsOldestFirst(t *testing.T) {
	s, c, _ := inboxStore(t, 2)
	c.now = time.UnixMilli(2000)
	if at := put(t, s, "b0", 1); at != 2000 {
		t.Errorf("received_at_ms = %d", at)
	}
	c.now = time.UnixMilli(3000)
	put(t, s, "b1", 2)
	put(t, s, "b0", 3)
	mine, err := s.ItemsFor(t.Context(), "b0")
	if err != nil || len(mine) != 2 || mine[0].ItemID != itemID(1) || mine[1].ItemID != itemID(3) || mine[0].ReceivedAtMS != 2000 {
		t.Fatalf("ItemsFor(b0) = %+v, %v", mine, err)
	}
	if other, _ := s.ItemsFor(t.Context(), "b1"); len(other) != 1 || other[0].ItemID != itemID(2) {
		t.Errorf("ItemsFor(b1) = %+v", other)
	}
	if none, err := s.ItemsFor(t.Context(), "nobody"); err != nil || none == nil || len(none) != 0 {
		t.Errorf("ItemsFor(nobody) = %#v, %v", none, err)
	}
	all, err := s.AllItems(t.Context())
	if err != nil || len(all) != 3 || all[0].ItemID != itemID(1) || all[1].ItemID != itemID(2) || all[2].ItemID != itemID(3) ||
		!bytes.Equal(all[1].Item, []byte("item 2")) || all[1].ReceivedAtMS != 3000 {
		t.Fatalf("AllItems = %+v, %v", all, err)
	}
}

func TestOrderFollowsSeqAndIsNeverReused(t *testing.T) {
	s, _, _ := inboxStore(t, 1)
	put(t, s, "b0", 1)
	put(t, s, "b0", 2)
	if err := s.AckItem(t.Context(), itemID(1)); err != nil {
		t.Fatal(err)
	}
	put(t, s, "b0", 3)
	put(t, s, "b0", 1) // the same ID again is a new item, last in the order
	all, _ := s.AllItems(t.Context())
	var order []string
	for _, item := range all {
		order = append(order, item.ItemID)
	}
	want := []string{itemID(2), itemID(3), itemID(1)}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Errorf("order = %v, want %v", order, want)
	}
}

func TestPutItemIsIdempotentOnIdenticalBytes(t *testing.T) {
	s, c, _ := inboxStore(t, 1)
	c.now = time.UnixMilli(2000)
	first := put(t, s, "b0", 1)
	c.now = time.UnixMilli(9000)
	if again := put(t, s, "b0", 1); again != first {
		t.Errorf("the repost returned %d, want the original %d", again, first)
	}
	if n := itemCount(t, s); n != 1 {
		t.Errorf("%d items stored", n)
	}
}

func TestPutItemConflictsOnDifferentBytes(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	put(t, s, "b0", 1)
	for _, browser := range []string{"b0", "b1"} {
		_, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(1), BrowserDeviceID: browser, Item: []byte("other bytes")})
		if !errors.Is(err, store.ErrItemConflict) {
			t.Errorf("%s: err = %v, want ErrItemConflict", browser, err)
		}
	}
	// Same length, one byte different: still a conflict.
	_, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(1), BrowserDeviceID: "b0", Item: []byte("item 9")})
	if !errors.Is(err, store.ErrItemConflict) {
		t.Errorf("err = %v, want ErrItemConflict", err)
	}
	if all, _ := s.AllItems(t.Context()); len(all) != 1 || string(all[0].Item) != "item 1" {
		t.Errorf("the stored item changed: %+v", all)
	}
}

func TestCapsPerBrowserAndInTotal(t *testing.T) {
	s, _, _ := inboxStore(t, 5)
	for i := range store.MaxItemsPerBrowser {
		put(t, s, "b0", i)
	}
	_, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(1000), BrowserDeviceID: "b0", Item: []byte("x")})
	if !errors.Is(err, store.ErrInboxFull) {
		t.Fatalf("the 257th item of one browser: %v, want ErrInboxFull", err)
	}
	// The per-browser cap equals the total (Phase 3), so one browser can fill the whole inbox and
	// then every other browser is refused too.
	if got := itemCount(t, s); got != store.MaxItemsTotal {
		t.Fatalf("%d items, want %d", got, store.MaxItemsTotal)
	}
	if _, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(2000), BrowserDeviceID: "b4", Item: []byte("x")}); !errors.Is(err, store.ErrInboxFull) {
		t.Fatalf("another browser at the total: %v, want ErrInboxFull", err)
	}
	// Idempotence and conflict are decided before the caps, so a full inbox still answers them.
	if again := put(t, s, "b0", 5); again == 0 {
		t.Error("an identical repost at the cap failed")
	}
	if _, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(5), BrowserDeviceID: "b0", Item: []byte("changed")}); !errors.Is(err, store.ErrItemConflict) {
		t.Errorf("a changed repost at the cap: %v, want ErrItemConflict", err)
	}
	// An acknowledgement frees a place.
	if err := s.AckItem(t.Context(), itemID(7)); err != nil {
		t.Fatal(err)
	}
	put(t, s, "b0", 3000)
}

// Two processes post at once: exactly the cap succeeds, never more.
func TestCapHoldsAcrossConcurrentPosts(t *testing.T) {
	s, c, dir := inboxStore(t, 1)
	second := open(t, dir, c) // a second process looks the same: another connection to the file
	var wg sync.WaitGroup
	var mutex sync.Mutex
	accepted, full := 0, 0
	for i := range 3 * store.MaxItemsPerBrowser {
		wg.Add(1)
		go func() {
			defer wg.Done()
			target := s
			if i%2 == 1 {
				target = second
			}
			_, err := target.PutItem(t.Context(), store.NewItem{ItemID: itemID(i), BrowserDeviceID: "b0", Item: []byte("x" + strconv.Itoa(i))})
			mutex.Lock()
			defer mutex.Unlock()
			switch {
			case err == nil:
				accepted++
			case errors.Is(err, store.ErrInboxFull):
				full++
			default:
				t.Errorf("post %d: %v", i, err)
			}
		}()
	}
	wg.Wait()
	if accepted != store.MaxItemsPerBrowser || full != 2*store.MaxItemsPerBrowser {
		t.Errorf("accepted %d and refused %d, want %d and %d", accepted, full, store.MaxItemsPerBrowser, 2*store.MaxItemsPerBrowser)
	}
	if got := itemCount(t, s); got != store.MaxItemsPerBrowser {
		t.Errorf("%d items stored", got)
	}
}

func TestPutItemNeedsAnActiveBrowser(t *testing.T) {
	s, _, dir := inboxStore(t, 1)
	addDevice(t, raw(t, dir), "gone", "browser", 50, true)
	for sender, want := range map[string]error{
		"gone":   store.ErrNotActiveBrowser,
		"phone":  store.ErrUnknownBrowser,
		"nobody": store.ErrUnknownBrowser,
	} {
		_, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(1), BrowserDeviceID: sender, Item: []byte("x")})
		if !errors.Is(err, want) {
			t.Errorf("%s: err = %v, want %v", sender, err, want)
		}
	}
	if n := itemCount(t, s); n != 0 {
		t.Errorf("%d items stored", n)
	}
}

func TestDeleteOwnItemAndAck(t *testing.T) {
	s, _, _ := inboxStore(t, 2)
	put(t, s, "b0", 1)
	put(t, s, "b1", 2)
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(2)); !errors.Is(err, store.ErrNoItem) {
		t.Errorf("another browser's item: %v, want ErrNoItem", err)
	}
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(99)); !errors.Is(err, store.ErrNoItem) {
		t.Errorf("an unknown item: %v, want ErrNoItem", err)
	}
	if n := itemCount(t, s); n != 2 {
		t.Fatalf("a refused delete removed items: %d left", n)
	}
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(1)); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteOwnItem(t.Context(), "b0", itemID(1)); !errors.Is(err, store.ErrNoItem) {
		t.Errorf("deleting twice: %v, want ErrNoItem", err)
	}
	// An acknowledgement succeeds for a stored item, for the same item again and for an unknown ID.
	for _, id := range []string{itemID(2), itemID(2), itemID(99)} {
		if err := s.AckItem(t.Context(), id); err != nil {
			t.Errorf("AckItem(%s): %v", id, err)
		}
	}
	if n := itemCount(t, s); n != 0 {
		t.Errorf("%d items left", n)
	}
}

func TestRevokingDeletesOnlyThatBrowsersItems(t *testing.T) {
	s, _, dir := inboxStore(t, 2)
	for i := range 3 {
		put(t, s, "b0", i)
		put(t, s, "b1", 10+i)
	}
	if err := s.RevokeBrowser(t.Context(), "b0"); err != nil {
		t.Fatal(err)
	}
	if mine, _ := s.ItemsFor(t.Context(), "b0"); len(mine) != 0 {
		t.Errorf("revoked browser keeps %d items", len(mine))
	}
	if other, _ := s.ItemsFor(t.Context(), "b1"); len(other) != 3 {
		t.Errorf("the other browser has %d items, want 3", len(other))
	}
	// The device row is kept (so its token answers device_revoked), and the revoked browser cannot post.
	var rows int
	if err := raw(t, dir).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM devices WHERE device_id = 'b0' AND revoked_at_ms IS NOT NULL`).Scan(&rows); err != nil || rows != 1 {
		t.Errorf("revoked row: %d, %v", rows, err)
	}
	if _, err := s.PutItem(t.Context(), store.NewItem{ItemID: itemID(50), BrowserDeviceID: "b0", Item: []byte("x")}); !errors.Is(err, store.ErrNotActiveBrowser) {
		t.Errorf("post after revoke: %v", err)
	}
	// Revoking again changes nothing.
	if err := s.RevokeBrowser(t.Context(), "b0"); err != nil {
		t.Fatal(err)
	}
	if n := itemCount(t, s); n != 3 {
		t.Errorf("%d items, want 3", n)
	}
}

func TestResetDeletesEveryItem(t *testing.T) {
	s, _, dir := inboxStore(t, 2)
	for i := range 4 {
		put(t, s, "b"+strconv.Itoa(i%2), i)
	}
	contents, err := s.Contents(t.Context())
	if err != nil || contents.Items != 4 {
		t.Fatalf("Contents = %+v, %v", contents, err)
	}
	deleted, _, err := s.Reset(t.Context())
	if err != nil || deleted.Items != 4 {
		t.Fatalf("Reset = %+v, %v", deleted, err)
	}
	if n := itemCount(t, s); n != 0 {
		t.Errorf("%d items after reset", n)
	}
	var rows int
	if err := raw(t, dir).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM inbox_items`).Scan(&rows); err != nil || rows != 0 {
		t.Errorf("rows after reset: %d, %v", rows, err)
	}
}

// Deleting a device row removes its items through the foreign key, as the plan's schema says.
func TestDeletingADeviceCascades(t *testing.T) {
	s, _, dir := inboxStore(t, 2)
	put(t, s, "b0", 1)
	put(t, s, "b1", 2)
	db := raw(t, dir)
	if _, err := db.ExecContext(t.Context(), `PRAGMA foreign_keys = ON`); err != nil {
		t.Fatal(err)
	}
	// The raw handle may use another connection; run both statements on one.
	conn, err := db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(t.Context(), `PRAGMA foreign_keys = ON`); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(t.Context(), `DELETE FROM devices WHERE device_id = 'b0'`); err != nil {
		t.Fatal(err)
	}
	if n := itemCount(t, s); n != 1 {
		t.Errorf("%d items after deleting a device, want 1", n)
	}
}
