package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
)

// withInbox returns content with an inbox member. The other members keep their bytes; the top
// level is written with sorted member names, like every mirror document here.
func withInbox(content []byte, inbox any) ([]byte, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(content, &top); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(inbox)
	if err != nil {
		return nil, err
	}
	top["inbox"] = raw

	return json.Marshal(top)
}

// result is one row of inbox.outcomes. Optional members are null.
func result(item, browser, outcome string, reason, transaction *string, decidedAt int64) map[string]any {
	return map[string]any{
		"browser_device_id": browser, "decided_at_ms": decidedAt, "item_id": item, "outcome": outcome,
		"reason": reason, "transaction_id": transaction,
	}
}

// goodInbox is the inbox of mirror-1.2.json: one applied result that points at a transaction of the
// fixture, one declined and one invalid.
func goodInbox(transactionID string) map[string]any {
	rows := []map[string]any{
		result(itemA, deviceA, "applied", nil, &transactionID, baseTime+60_000),
		result(itemB, deviceB, "declined", nil, nil, baseTime+60_000),
		result(itemOther, deviceA, "invalid", ptr("category_unavailable"), nil, baseTime+60_000),
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i]["item_id"].(string) < rows[j]["item_id"].(string) })

	return map[string]any{"accepts": []string{"transaction.create.v1"}, "outcomes": rows}
}

// firstTransaction is the first transaction row (in primary key order) of a mirror document.
func firstTransaction(content []byte) (string, error) {
	var doc struct {
		Tables struct {
			Transactions []struct {
				ID string `json:"id"`
			} `json:"transactions"`
		} `json:"tables"`
	}
	if err := json.Unmarshal(content, &doc); err != nil {
		return "", err
	}
	if len(doc.Tables.Transactions) == 0 {
		return "", errors.New("no transactions in the fixture")
	}

	return doc.Tables.Transactions[0].ID, nil
}

// buildMirror12 makes mirror-1.2.json: mirror-1.1.json's content plus an inbox. Tables and anchors
// are those of 1.1, so every report vector holds on it too.
func buildMirror12(m *mirrors) (*mirrorFile, error) {
	tx, err := firstTransaction(m.v11.bytes)
	if err != nil {
		return nil, err
	}
	content, err := withInbox(m.v11.bytes, goodInbox(tx))
	if err != nil {
		return nil, err
	}
	c, err := mirrorschema.Parse(content, 2, mirrorschema.SupportedMinor)
	if err != nil {
		return nil, err
	}
	if err := mirrorschema.Load(c); err != nil {
		return nil, err
	}
	if c.Inbox == nil || len(c.Inbox.Outcomes) != 3 {
		return nil, fmt.Errorf("mirror 1.2: inbox did not parse")
	}
	if m := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(m) != 0 {
		return nil, fmt.Errorf("mirror 1.2: anchors disagree: %v", m)
	}

	return &mirrorFile{
		Description: "Mirror content, schema 1.2: the content of mirror-1.1.json (same tables, same anchors) plus the inbox member with accepts and three results: item " + itemA + " applied (transaction_id is the first transaction of the fixture), item " + itemB + " declined, and item " + itemOther + " invalid with category_unavailable. Results are sorted by item_id. Every case of reports-v1.json holds on it, because the tables and the anchors are those of 1.1.",
		Minor:       2, RowCounts: m.v11.RowCounts, Selection: m.v11.Selection, Content: content, bytes: content,
	}, nil
}

// smallBase12 is the small base of the 1.2 rejections: the small ledger with the 1.1 tables, plus a good inbox.
func smallBase12() (map[string]any, map[string]int, error) {
	tables, _ := project(smallLedger(), 1)
	content, err := document(tables, 1)
	if err != nil {
		return nil, nil, err
	}
	tx, err := firstTransaction(content)
	if err != nil {
		return nil, nil, err
	}
	content, err = withInbox(content, goodInbox(tx))
	if err != nil {
		return nil, nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(content, &doc); err != nil {
		return nil, nil, err
	}

	return doc, rowCounts(tables), nil
}

func buildMirrorRejections12() (any, error) {
	base := func() map[string]any {
		doc, _, err := smallBase12()
		if err != nil {
			panic(err)
		}

		return doc
	}
	_, counts, err := smallBase12()
	if err != nil {
		return nil, err
	}
	var cases []mirrorRejection
	add := func(name, desc string, edit func(inbox map[string]any, doc map[string]any), expect mirrorExpect) {
		doc := base()
		edit(doc["inbox"].(map[string]any), doc)
		b, _ := marshal(doc)
		cases = append(cases, mirrorRejection{Name: name, Description: desc, HeaderMinor: 2, ReaderMinor: 2, Content: b, Expect: expect})
	}
	row := func(in map[string]any, i int) map[string]any { return in["outcomes"].([]any)[i].(map[string]any) }
	malformed := mirrorExpect{Code: mirrorschema.CodeMalformed}
	// Result rows are 0 applied, 1 invalid or declined, 2 ... after the sort by item_id; find them by outcome.
	find := func(in map[string]any, outcome string) map[string]any {
		for i := range in["outcomes"].([]any) {
			if row(in, i)["outcome"] == outcome {
				return row(in, i)
			}
		}
		panic("no " + outcome)
	}
	ok := mirrorExpect{OK: true, RowCounts: counts}

	add("accepted-1.2-base", "The small base with a good inbox loads under 1.2.", func(map[string]any, map[string]any) {}, ok)
	add("accepted-empty-inbox", "accepts and outcomes may be empty.", func(in, _ map[string]any) { in["accepts"], in["outcomes"] = []any{}, []any{} }, ok)
	add("accepted-conflicted-result", "conflicted is reserved but a reader accepts it: reason null, transaction_id null.", func(in, _ map[string]any) {
		in["outcomes"] = []any{result(itemA, deviceA, "conflicted", nil, nil, 1)}
	}, ok)
	add("accepted-longest-values", "An accepts string of 64 characters and a reason of 32 characters.", func(in, _ map[string]any) {
		in["accepts"] = []any{strings.Repeat("a", 64)}
		in["outcomes"] = []any{result(itemA, deviceA, "invalid", ptr(strings.Repeat("r", 32)), nil, 0)}
	}, ok)
	add("accepted-16-accepts", "16 unique accepts strings.", func(in, _ map[string]any) {
		var a []any
		for i := range 16 {
			a = append(a, "kind."+strconv.Itoa(i))
		}
		in["accepts"] = a
	}, ok)
	add("inbox-missing-under-1.2", "Header minor 2 and no inbox member.", func(_, doc map[string]any) { delete(doc, "inbox") }, malformed)
	add("inbox-is-null", "inbox is null.", func(_, doc map[string]any) { doc["inbox"] = nil }, malformed)
	add("inbox-is-an-array", "inbox is an array.", func(_, doc map[string]any) { doc["inbox"] = []any{} }, malformed)
	add("inbox-unknown-member", "An unknown member inside inbox.", func(in, _ map[string]any) { in["extra"] = 1 }, malformed)
	add("inbox-missing-accepts", "accepts is missing.", func(in, _ map[string]any) { delete(in, "accepts") }, malformed)
	add("inbox-missing-outcomes", "outcomes is missing.", func(in, _ map[string]any) { delete(in, "outcomes") }, malformed)
	add("accepts-duplicate", "The same string twice.", func(in, _ map[string]any) { in["accepts"] = []any{"a.v1", "a.v1"} }, malformed)
	add("accepts-upper-case", "An accepts string with upper-case letters.", func(in, _ map[string]any) { in["accepts"] = []any{"Transaction.Create.V1"} }, malformed)
	add("accepts-empty-string", "An empty accepts string.", func(in, _ map[string]any) { in["accepts"] = []any{""} }, malformed)
	add("accepts-65-characters", "An accepts string of 65 characters.", func(in, _ map[string]any) { in["accepts"] = []any{strings.Repeat("a", 65)} }, malformed)
	add("accepts-17-strings", "17 accepts strings.", func(in, _ map[string]any) {
		var a []any
		for i := range 17 {
			a = append(a, "kind."+strconv.Itoa(i))
		}
		in["accepts"] = a
	}, malformed)
	add("accepts-not-a-string", "A number in accepts.", func(in, _ map[string]any) { in["accepts"] = []any{1} }, malformed)
	add("result-unknown-member", "A result with an unknown member.", func(in, _ map[string]any) { row(in, 0)["extra"] = 1 }, malformed)
	add("result-missing-member", "A result without reason.", func(in, _ map[string]any) { delete(row(in, 0), "reason") }, malformed)
	add("result-bad-outcome", "outcome done.", func(in, _ map[string]any) { row(in, 0)["outcome"] = "done" }, malformed)
	add("result-reason-on-applied", "A reason on an applied result.", func(in, _ map[string]any) { find(in, "applied")["reason"] = "x" }, malformed)
	add("result-invalid-without-reason", "An invalid result with reason null.", func(in, _ map[string]any) { find(in, "invalid")["reason"] = nil }, malformed)
	add("result-reason-upper-case", "A reason with an upper-case letter.", func(in, _ map[string]any) { find(in, "invalid")["reason"] = "Bad" }, malformed)
	add("result-reason-33-characters", "A reason of 33 characters.", func(in, _ map[string]any) { find(in, "invalid")["reason"] = strings.Repeat("r", 33) }, malformed)
	add("result-transaction-on-declined", "A transaction_id on a declined result.", func(in, _ map[string]any) { find(in, "declined")["transaction_id"] = "TX" }, malformed)
	add("result-transaction-on-invalid", "A transaction_id on an invalid result.", func(in, _ map[string]any) { find(in, "invalid")["transaction_id"] = "TX" }, malformed)
	add("result-empty-transaction-id", "An empty transaction_id on an applied result.", func(in, _ map[string]any) { find(in, "applied")["transaction_id"] = "" }, malformed)
	add("result-duplicate-item-id", "Two results for the same item.", func(in, _ map[string]any) { row(in, 1)["item_id"] = row(in, 0)["item_id"] }, malformed)
	add("result-item-id-upper-case", "An item_id in upper case.", func(in, _ map[string]any) { row(in, 0)["item_id"] = strings.ToUpper(row(in, 0)["item_id"].(string)) }, malformed)
	add("result-browser-id-not-a-uuid", "browser_device_id is not a UUID.", func(in, _ map[string]any) { row(in, 0)["browser_device_id"] = "x" }, malformed)
	add("result-negative-time", "decided_at_ms -1.", func(in, _ map[string]any) { row(in, 0)["decided_at_ms"] = -1 }, malformed)
	add("result-time-above-safe-range", "decided_at_ms 2^53.", func(in, _ map[string]any) { row(in, 0)["decided_at_ms"] = 9007199254740992 }, malformed)
	add("results-1001", "1,001 results: one over the limit.", func(in, _ map[string]any) {
		var rows []any
		for i := range 1001 {
			rows = append(rows, result(fmt.Sprintf("00000000-0000-4000-8000-%012d", i), deviceA, "declined", nil, nil, 0))
		}
		in["outcomes"] = rows
	}, malformed)

	// The minor rule.
	good := base()
	b, _ := marshal(good)
	noInbox := base()
	delete(noInbox, "inbox")
	b11, _ := marshal(noInbox)
	broken := base()
	broken["inbox"] = "not an inbox"
	bBroken, _ := marshal(broken)
	cases = append(cases,
		mirrorRejection{Name: "accepted-1.2-document-for-a-1.1-reader", Description: "Header minor 2, reader minor 1: the reader requires the 1.1 members and ignores inbox.", HeaderMinor: 2, ReaderMinor: 1, Content: b, Expect: ok},
		mirrorRejection{Name: "accepted-1.2-document-for-a-1.0-reader", Description: "Header minor 2, reader minor 0: the 1.1 tables and inbox are ignored.", HeaderMinor: 2, ReaderMinor: 0, Content: b, Expect: mirrorExpect{OK: true, RowCounts: nineTables(counts)}},
		mirrorRejection{Name: "accepted-broken-inbox-for-a-1.1-reader", Description: "Header minor 2, reader minor 1: an inbox that is not valid is ignored with the rest of the 1.2 members.", HeaderMinor: 2, ReaderMinor: 1, Content: bBroken, Expect: ok},
		mirrorRejection{Name: "rejected-inbox-in-a-1.1-document", Description: "Header minor 1, reader minor 2: a known minor must have exactly its members, so inbox is rejected.", HeaderMinor: 1, ReaderMinor: 2, Content: b, Expect: malformed},
		mirrorRejection{Name: "rejected-inbox-in-a-1.0-document", Description: "Header minor 0, reader minor 2: the same under 1.0.", HeaderMinor: 0, ReaderMinor: 2, Content: b, Expect: malformed},
		mirrorRejection{Name: "accepted-1.1-document-for-a-1.2-reader", Description: "Header minor 1, reader minor 2: a 1.1 document has no inbox and is read as 1.1.", HeaderMinor: 1, ReaderMinor: 2, Content: b11, Expect: ok},
		mirrorRejection{Name: "rejected-higher-minor-still-requires-the-1.1-members", Description: "Header minor 3, reader minor 2: inbox is required and checked; here it is missing.", HeaderMinor: 3, ReaderMinor: 2, Content: b11, Expect: malformed},
	)
	if err := checkMirrorCases(cases); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Mirror content rejections and minor-rule cases for schema 1.2 (spec/mirror.md, section 9). Each case gives the header minor, the reader's supported minor, the content and the expected result, as in mirror-rejections-v1.json. The base is the small content with the 1.1 tables and a good inbox. Every rejection has one defect; all are mirror.malformed.",
		"cases":       cases,
	}, nil
}

func nineTables(counts map[string]int) map[string]int {
	out := map[string]int{}
	for k, v := range counts {
		if k != "receipts" && k != "receipt_lines" && k != "receipt_product_memories" {
			out[k] = v
		}
	}

	return out
}
