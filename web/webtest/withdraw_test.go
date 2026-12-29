package webtest

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestUndoneEntryIsKeptFromThePhone plays a server that answers 204 to a withdrawal and keeps the
// item. Until something later arrives the phone cannot know; the next entry tells it, for good.
func TestUndoneEntryIsKeptFromThePhone(t *testing.T) {
	s, run := newInboxSession(t)
	openEntryForm(t, s, run)
	suffix := fmt.Sprint(time.Now().UnixNano())
	withdrawn := make(chan string, 4)
	s.requests.setIntercept(func(w http.ResponseWriter, r *http.Request) bool {
		id, ok := strings.CutPrefix(r.URL.Path, "/v1/inbox/")
		if r.Method != http.MethodDelete || !ok {
			return false
		}
		withdrawn <- id
		w.WriteHeader(http.StatusNoContent)

		return true
	})
	defer s.requests.setIntercept(nil)

	undone := run.addExpense(t, "Undone "+suffix, "3,10", "sent")
	run.waitFor(t, `document.querySelector('#toast button[data-action="undo"]') !== null`)
	run.js(t, `document.querySelector('#toast button[data-action="undo"]').click()`)
	run.waitEntryGone(t, undone)
	select {
	case id := <-withdrawn:
		if id != undone {
			t.Fatalf("the browser withdrew %s, want %s", id, undone)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the browser did not withdraw the entry")
	}
	if waiting := waitingOnServer(t, s.phone); !waiting[undone] {
		t.Fatalf("the server should still deliver %s; it delivers %v", undone, waiting)
	}

	run.openQuick(t)
	next := run.addExpense(t, "Next "+suffix, "4,20", "sent")
	items, err := s.phone.Inbox(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].ItemID != next || items[0].Change == nil || !slices.Equal(items[0].Change.Withdrawn, []string{undone}) {
		t.Fatalf("the phone shows %+v, want only %s naming %s", items, next, undone)
	}
	ackAll(t, s.phone)
}
