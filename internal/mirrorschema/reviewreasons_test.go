package mirrorschema

import (
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// doc13 is the 1.2 fixture plus the review-reason rows of the ledger fixture and four accepts.
func doc13(t *testing.T) map[string]any {
	t.Helper()
	led, err := ledgerfixture.Build()
	if err != nil {
		t.Fatal(err)
	}
	doc := roundTrip(t, docWithInbox(t, map[string]any{
		"accepts": []any{
			"transaction.create.v1", "transaction.update.v1", "transaction.delete.v1", "transaction.review.v1",
		},
		"outcomes": []any{outcomeRow(itemOne, "applied", "", "TX-1"), outcomeRow(itemTwo, "conflicted", "", "")},
	}))
	doc["tables"].(map[string]any)[TableReviewReasons] = led.TransactionReviewReasons

	return roundTrip(t, doc)
}

func reviewRows(doc map[string]any) []any { return rows(doc, TableReviewReasons) }

func TestMirror13FixtureParsesLoadsAndKeepsItsAnchors(t *testing.T) {
	doc := doc13(t)
	c, err := Parse(marshal(t, doc), 3, SupportedMinor)
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Tables) != 13 || len(c.Tables[TableReviewReasons]) != 5 || c.Inbox == nil || len(c.Inbox.Accepts) != 4 {
		t.Fatalf("%d tables, %d review rows", len(c.Tables), len(c.Tables[TableReviewReasons]))
	}
	if err := Load(c); err != nil {
		t.Fatalf("load: %v", err)
	}
	// The anchors do not change: the reasons are not part of them.
	if m := CompareAnchors(c.Anchors, ComputeAnchors(c)); len(m) != 0 {
		t.Errorf("mismatches %v", m)
	}
	// The fixture holds a reason the app does not have, and a dismissed row.
	var unknown, dismissed bool
	for _, r := range c.Tables[TableReviewReasons] {
		unknown = unknown || !IsKnownReviewReason(r[1].(string))
		dismissed = dismissed || r[2] == ReviewDismissed
	}
	if !unknown || !dismissed {
		t.Errorf("fixture lacks an unknown reason (%v) or a dismissed row (%v)", unknown, dismissed)
	}
}

func TestMinor2ReaderIgnoresTheReviewTable(t *testing.T) {
	good := marshal(t, doc13(t))
	c, err := Parse(good, 3, 2)
	if err != nil || len(c.Tables) != 12 || c.Inbox == nil {
		t.Fatalf("minor-2 reader of 1.3 content: %v", err)
	}
	if _, ok := c.Tables[TableReviewReasons]; ok {
		t.Error("the table was loaded")
	}
	// Even a broken table is ignored under the minor rule.
	broken := doc13(t)
	reviewRows(broken)[0].(map[string]any)["extra"] = 1
	if _, err := Parse(marshal(t, broken), 3, 2); err != nil {
		t.Errorf("a minor-2 reader must ignore a broken 1.3 table: %v", err)
	}
	// A minor-3 reader of 1.2 content needs no table and has none.
	c, err = Parse(marshal(t, docWithInbox(t, goodInbox())), 2, SupportedMinor)
	if err != nil || len(c.Tables) != 12 {
		t.Errorf("minor-3 reader of 1.2 content: %v", err)
	}
	// Under 1.3 itself the table is required.
	missing := doc13(t)
	delete(missing["tables"].(map[string]any), TableReviewReasons)
	if _, err := Parse(marshal(t, missing), 3, SupportedMinor); specenc.CodeOf(err) != CodeMalformed {
		t.Errorf("1.3 without the table: %v", err)
	}
}

func TestReviewTableRejections(t *testing.T) {
	row := func(d map[string]any, i int) map[string]any { return reviewRows(d)[i].(map[string]any) }
	cases := []struct {
		name string
		edit func(map[string]any)
		code string
	}{
		{"extra column", func(d map[string]any) { row(d, 0)["extra"] = "x" }, CodeMalformed},
		{"missing column", func(d map[string]any) { delete(row(d, 0), "status") }, CodeMalformed},
		{"wrong type", func(d map[string]any) { row(d, 0)["reason"] = 5 }, CodeMalformed},
		{"status open", func(d map[string]any) { row(d, 0)["status"] = "open" }, CodeConstraint},
		{"empty reason", func(d map[string]any) { row(d, 0)["reason"] = "" }, CodeConstraint},
		{"reason of 65 bytes", func(d map[string]any) { row(d, 0)["reason"] = strings.Repeat("a", 65) }, CodeConstraint},
		{"transaction not shipped", func(d map[string]any) { row(d, 0)["transaction_id"] = "NOT-SHIPPED" }, CodeConstraint},
		{"duplicate key", func(d map[string]any) {
			d["tables"].(map[string]any)[TableReviewReasons] = append(reviewRows(d), reviewRows(d)[0])
		}, CodeConstraint},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := doc13(t)
			tc.edit(doc)
			_, err := openContent(t, doc)
			if specenc.CodeOf(err) != tc.code {
				t.Errorf("code %q (%v), want %q", specenc.CodeOf(err), err, tc.code)
			}
		})
	}
	// A reason of 64 bytes and one the app does not have are valid: the DDL leaves the reason open.
	doc := doc13(t)
	row(doc, 0)["reason"] = strings.Repeat("a", 64)
	if _, err := openContent(t, doc); err != nil {
		t.Errorf("64-byte reason: %v", err)
	}
}

// openContent parses and loads a document at minor 3.
func openContent(t *testing.T, doc map[string]any) (*Content, error) {
	t.Helper()
	c, err := Parse(marshal(t, doc), 3, SupportedMinor)
	if err != nil {
		return nil, err
	}

	return c, Load(c)
}

func TestOpenEnvelopeAtMinor3(t *testing.T) {
	r := newOpenRig(t)
	env := r.seal(t, marshal(t, doc13(t)), 5, 3)
	out, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, SupportedMinor)
	if err != nil || len(out.Mirror.Tables[TableReviewReasons]) != 5 {
		t.Fatalf("1.3 envelope: %v", err)
	}
	old, err := OpenEnvelope(env, r.pins, r.self, mirrorenv.State{}, 2)
	if err != nil || len(old.Mirror.Tables) != 12 {
		t.Fatalf("minor-2 reader: %v", err)
	}
}
