package mirrorschema

import (
	"strconv"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const (
	browserID = "11111111-2222-4333-8444-555555555555"
	itemOne   = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	itemTwo   = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	itemThree = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
)

func outcomeRow(item, outcome, reason, transaction string) map[string]any {
	row := map[string]any{
		"browser_device_id": browserID, "decided_at_ms": 1762700000000, "item_id": item, "outcome": outcome,
		"reason": nil, "transaction_id": nil,
	}
	if reason != "" {
		row["reason"] = reason
	}
	if transaction != "" {
		row["transaction_id"] = transaction
	}

	return row
}

// docWithInbox is the 1.1 fixture plus an inbox: a 1.2 document.
func docWithInbox(t *testing.T, inbox any) map[string]any {
	t.Helper()
	doc := roundTrip(t, fixtureDoc(t, 1))
	doc["inbox"] = inbox

	return doc
}

func goodInbox() map[string]any {
	return map[string]any{
		"accepts": []any{"transaction.create.v1"},
		"outcomes": []any{
			outcomeRow(itemOne, "applied", "", "TX-1"),
			outcomeRow(itemTwo, "declined", "", ""),
			outcomeRow(itemThree, "invalid", "category_unavailable", ""),
		},
	}
}

func TestInboxParses(t *testing.T) {
	c, err := Parse(marshal(t, docWithInbox(t, goodInbox())), 2, SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	if c.Inbox == nil || len(c.Inbox.Accepts) != 1 || c.Inbox.Accepts[0] != "transaction.create.v1" || len(c.Inbox.Outcomes) != 3 {
		t.Fatalf("inbox = %+v", c.Inbox)
	}
	applied, declined, invalid := c.Inbox.Outcomes[0], c.Inbox.Outcomes[1], c.Inbox.Outcomes[2]
	if applied.Outcome != OutcomeApplied || applied.TransactionID == nil || *applied.TransactionID != "TX-1" || applied.Reason != nil ||
		declined.TransactionID != nil || declined.Reason != nil ||
		invalid.Reason == nil || *invalid.Reason != "category_unavailable" || invalid.ItemID != itemThree {
		t.Errorf("outcomes = %+v", c.Inbox.Outcomes)
	}
	if len(c.Tables) != 12 {
		t.Errorf("a 1.2 reader loads %d tables, want the 12 of 1.1", len(c.Tables))
	}
	// The anchors and the tables are those of 1.1.
	if m := CompareAnchors(c.Anchors, ComputeAnchors(c)); len(m) != 0 {
		t.Errorf("anchors: %v", m)
	}
}

func TestInboxEdgeValues(t *testing.T) {
	empty := map[string]any{"accepts": []any{}, "outcomes": []any{}}
	if c, err := Parse(marshal(t, docWithInbox(t, empty)), 2, SupportedMinor); err != nil || c.Inbox == nil || len(c.Inbox.Outcomes) != 0 {
		t.Errorf("empty inbox: %v", err)
	}
	accepts := []any{}
	for i := range MaxAccepts {
		accepts = append(accepts, "kind."+strconv.Itoa(i))
	}
	rows := []any{}
	for i := range MaxOutcomes {
		rows = append(rows, outcomeRow("00000000-0000-4000-8000-"+strings.Repeat("0", 12-len(strconv.Itoa(i)))+strconv.Itoa(i), "declined", "", ""))
	}
	full := map[string]any{"accepts": accepts, "outcomes": rows}
	if _, err := Parse(marshal(t, docWithInbox(t, full)), 2, SupportedMinor); err != nil {
		t.Errorf("full inbox: %v", err)
	}
	reserved := map[string]any{"accepts": []any{}, "outcomes": []any{outcomeRow(itemOne, "conflicted", "", "")}}
	if _, err := Parse(marshal(t, docWithInbox(t, reserved)), 2, SupportedMinor); err != nil {
		t.Errorf("conflicted is reserved but readable: %v", err)
	}
	longest := map[string]any{"accepts": []any{strings.Repeat("a", 64)}, "outcomes": []any{
		outcomeRow(itemOne, "invalid", strings.Repeat("r", 32), ""),
	}}
	if _, err := Parse(marshal(t, docWithInbox(t, longest)), 2, SupportedMinor); err != nil {
		t.Errorf("longest values: %v", err)
	}
}

func TestInboxRejections(t *testing.T) {
	mutate := func(edit func(in map[string]any)) any {
		in := goodInbox()
		edit(in)

		return in
	}
	row := func(in map[string]any, i int) map[string]any { return in["outcomes"].([]any)[i].(map[string]any) }
	tests := map[string]any{
		"null":                nil,
		"an array":            []any{},
		"unknown member":      mutate(func(in map[string]any) { in["extra"] = 1 }),
		"missing accepts":     mutate(func(in map[string]any) { delete(in, "accepts") }),
		"missing outcomes":    mutate(func(in map[string]any) { delete(in, "outcomes") }),
		"accepts not array":   mutate(func(in map[string]any) { in["accepts"] = "transaction.create.v1" }),
		"accepts number":      mutate(func(in map[string]any) { in["accepts"] = []any{1} }),
		"accepts duplicate":   mutate(func(in map[string]any) { in["accepts"] = []any{"a.v1", "a.v1"} }),
		"accepts upper case":  mutate(func(in map[string]any) { in["accepts"] = []any{"Transaction"} }),
		"accepts empty":       mutate(func(in map[string]any) { in["accepts"] = []any{""} }),
		"accepts too long":    mutate(func(in map[string]any) { in["accepts"] = []any{strings.Repeat("a", 65)} }),
		"accepts underscore":  mutate(func(in map[string]any) { in["accepts"] = []any{"a_b"} }),
		"outcomes not array":  mutate(func(in map[string]any) { in["outcomes"] = map[string]any{} }),
		"row unknown member":  mutate(func(in map[string]any) { row(in, 0)["extra"] = 1 }),
		"row missing member":  mutate(func(in map[string]any) { delete(row(in, 0), "reason") }),
		"bad outcome":         mutate(func(in map[string]any) { row(in, 0)["outcome"] = "done" }),
		"outcome not string":  mutate(func(in map[string]any) { row(in, 0)["outcome"] = 1 }),
		"reason on applied":   mutate(func(in map[string]any) { row(in, 0)["reason"] = "x" }),
		"reason on declined":  mutate(func(in map[string]any) { row(in, 1)["reason"] = "x" }),
		"invalid, no reason":  mutate(func(in map[string]any) { row(in, 2)["reason"] = nil }),
		"reason upper case":   mutate(func(in map[string]any) { row(in, 2)["reason"] = "Bad" }),
		"reason too long":     mutate(func(in map[string]any) { row(in, 2)["reason"] = strings.Repeat("r", 33) }),
		"reason with a dot":   mutate(func(in map[string]any) { row(in, 2)["reason"] = "a.b" }),
		"transaction on decl": mutate(func(in map[string]any) { row(in, 1)["transaction_id"] = "TX" }),
		"transaction on inv":  mutate(func(in map[string]any) { row(in, 2)["transaction_id"] = "TX" }),
		"empty transaction":   mutate(func(in map[string]any) { row(in, 0)["transaction_id"] = "" }),
		"transaction number":  mutate(func(in map[string]any) { row(in, 0)["transaction_id"] = 1 }),
		"duplicate item":      mutate(func(in map[string]any) { row(in, 1)["item_id"] = itemOne }),
		"item upper case":     mutate(func(in map[string]any) { row(in, 0)["item_id"] = strings.ToUpper(itemOne) }),
		"item not a UUID":     mutate(func(in map[string]any) { row(in, 0)["item_id"] = "x" }),
		"browser not a UUID":  mutate(func(in map[string]any) { row(in, 0)["browser_device_id"] = "x" }),
		"negative time":       mutate(func(in map[string]any) { row(in, 0)["decided_at_ms"] = -1 }),
		"time with fraction":  mutate(func(in map[string]any) { row(in, 0)["decided_at_ms"] = 1.5 }),
		"time too large":      mutate(func(in map[string]any) { row(in, 0)["decided_at_ms"] = 9007199254740992 }),
	}
	many := goodInbox()
	rows := []any{}
	for i := range MaxOutcomes + 1 {
		rows = append(rows, outcomeRow("00000000-0000-4000-8000-"+strings.Repeat("0", 12-len(strconv.Itoa(i)))+strconv.Itoa(i), "declined", "", ""))
	}
	many["outcomes"] = rows
	tests["1001 outcomes"] = many
	tooManyAccepts := goodInbox()
	var accepts []any
	for i := range MaxAccepts + 1 {
		accepts = append(accepts, "kind."+strconv.Itoa(i))
	}
	tooManyAccepts["accepts"] = accepts
	tests["17 accepts"] = tooManyAccepts

	for name, inbox := range tests {
		t.Run(name, func(t *testing.T) {
			_, err := Parse(marshal(t, docWithInbox(t, inbox)), 2, SupportedMinor)
			if specenc.CodeOf(err) != CodeMalformed {
				t.Fatalf("err = %v, want %s", err, CodeMalformed)
			}
		})
	}
}

func TestInboxMinorRule(t *testing.T) {
	good := marshal(t, docWithInbox(t, goodInbox()))
	without := marshal(t, fixtureDoc(t, 1))

	// 1.2 content must have the inbox; 1.1 content must not.
	if _, err := Parse(without, 2, 2); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("minor 2 without inbox: %v", err)
	}
	if _, err := Parse(good, 1, 2); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("minor 1 with inbox: %v", err)
	}
	if _, err := Parse(good, 0, 2); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("minor 0 with inbox: %v", err)
	}
	// Phase 1 readers (minor 1) ignore the inbox of a 1.2 envelope, even a broken one.
	c, err := Parse(good, 2, 1)
	if err != nil || c.Inbox != nil || len(c.Tables) != 12 {
		t.Errorf("a 1.1 reader of 1.2 content: %v", err)
	}
	broken := marshal(t, docWithInbox(t, "not an inbox"))
	if c, err := Parse(broken, 2, 1); err != nil || c.Inbox != nil {
		t.Errorf("a 1.1 reader must ignore a broken inbox: %v", err)
	}
	// A 1.0 reader ignores the inbox and the 1.1 tables.
	c, err = Parse(good, 2, 0)
	if err != nil || c.Inbox != nil || len(c.Tables) != 9 {
		t.Errorf("a 1.0 reader of 1.2 content: %v", err)
	}
	// Content of minor 0 and 1 still parses as before, with no inbox.
	for minor := range 2 {
		c, err := Parse(marshal(t, fixtureDoc(t, minor)), minor, SupportedMinor)
		if err != nil || c.Inbox != nil {
			t.Errorf("minor %d: %v", minor, err)
		}
	}
}

func TestOpenEnvelopeReturnsTheInbox(t *testing.T) {
	r := newOpenRig(t)
	env := r.seal(t, marshal(t, docWithInbox(t, goodInbox())), 5, 2)
	out, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, SupportedMinor)
	if err != nil || out.Mirror.Inbox == nil || len(out.Mirror.Inbox.Outcomes) != 3 {
		t.Fatalf("1.2 envelope: %v", err)
	}
	// A 1.1 reader gets the same envelope without an inbox.
	old, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, 1)
	if err != nil || old.Mirror.Inbox != nil || len(old.Mirror.Tables) != 12 {
		t.Fatalf("1.1 reader: %v", err)
	}
	// 1.1 and 1.0 envelopes carry no inbox.
	for minor := range 2 {
		out, err := OpenEnvelope(r.seal(t, marshal(t, fixtureDoc(t, minor)), 6, minor), r.pins, r.self, mirrorenv.State{}, SupportedMinor)
		if err != nil || out.Mirror.Inbox != nil {
			t.Errorf("minor %d: %v", minor, err)
		}
	}
	// A broken inbox in a 1.2 envelope is mirror.malformed for a 1.2 reader.
	bad := r.seal(t, marshal(t, docWithInbox(t, map[string]any{"accepts": 1, "outcomes": []any{}})), 7, 2)
	out, err = OpenEnvelope(bad, r.pins, r.self, mirrorenv.State{}, SupportedMinor)
	if specenc.CodeOf(err) != CodeMalformed || out == nil || out.Header == nil {
		t.Errorf("broken inbox: %v", err)
	}
}
