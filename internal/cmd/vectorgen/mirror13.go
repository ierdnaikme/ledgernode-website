package main

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/ledgerfixture"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
)

var (
	itemC = uid("item conflicted")
	itemD = uid("item deleted")
	itemE = uid("item unavailable")
)

// accepts13 is what a Phase 3 phone lists.
var accepts13 = []string{"transaction.create.v1", "transaction.update.v1", "transaction.delete.v1", "transaction.review.v1"}

// reviewRows returns the ledger fixture's review-reason rows in the spec's order: transaction_id,
// then reason (UTF-8 bytes).
func reviewRows(led *ledgerfixture.Ledger) []ledgerfixture.TransactionReviewReason {
	rows := append([]ledgerfixture.TransactionReviewReason(nil), led.TransactionReviewReasons...)
	sortBy(rows, func(r ledgerfixture.TransactionReviewReason) string { return r.TransactionID + "\x00" + r.Reason })

	return rows
}

// inbox13 is the inbox of mirror-1.3.json: the three results of 1.2 (an applied result that is an
// update of the first transaction, a declined one and an invalid one) and a conflicted update, an
// applied deletion (transaction_id null) and an invalid one (transaction_unavailable).
func inbox13(transactionID string) map[string]any {
	rows := []map[string]any{
		result(itemA, deviceA, "applied", nil, &transactionID, baseTime+60_000),
		result(itemB, deviceB, "declined", nil, nil, baseTime+60_000),
		result(itemOther, deviceA, "invalid", ptr("category_unavailable"), nil, baseTime+60_000),
		result(itemC, deviceA, "conflicted", nil, nil, baseTime+61_000),
		result(itemD, deviceB, "applied", nil, nil, baseTime+61_000),
		result(itemE, deviceB, "invalid", ptr("transaction_unavailable"), nil, baseTime+61_000),
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i]["item_id"].(string) < rows[j]["item_id"].(string) })

	return map[string]any{"accepts": accepts13, "outcomes": rows}
}

// buildMirror13 makes mirror-1.3.json: mirror-1.2.json's tables and anchors, the review reasons of
// the ledger fixture, and an inbox that lists the four kinds and shows an applied update, an applied
// deletion and a conflicted result.
func buildMirror13(m *mirrors) (*mirrorFile, error) {
	led, err := ledgerfixture.Build()
	if err != nil {
		return nil, err
	}
	tx, err := firstTransaction(m.v11.bytes)
	if err != nil {
		return nil, err
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(m.v12.bytes, &top); err != nil {
		return nil, err
	}
	var tables map[string]json.RawMessage
	if err := json.Unmarshal(top["tables"], &tables); err != nil {
		return nil, err
	}
	rows := reviewRows(led)
	if tables[mirrorschema.TableReviewReasons], err = json.Marshal(rows); err != nil {
		return nil, err
	}
	if top["tables"], err = json.Marshal(tables); err != nil {
		return nil, err
	}
	if top["inbox"], err = json.Marshal(inbox13(tx)); err != nil {
		return nil, err
	}
	content, err := json.Marshal(top)
	if err != nil {
		return nil, err
	}
	c, err := mirrorschema.Parse(content, 3, mirrorschema.SupportedMinor)
	if err != nil {
		return nil, err
	}
	if err := mirrorschema.Load(c); err != nil {
		return nil, err
	}
	if c.Inbox == nil || len(c.Inbox.Accepts) != 4 || len(c.Tables[mirrorschema.TableReviewReasons]) != len(rows) {
		return nil, fmt.Errorf("mirror 1.3: did not parse as expected")
	}
	if mm := mirrorschema.CompareAnchors(c.Anchors, mirrorschema.ComputeAnchors(c)); len(mm) != 0 {
		return nil, fmt.Errorf("mirror 1.3: anchors disagree: %v", mm)
	}
	counts := map[string]int{mirrorschema.TableReviewReasons: len(rows)}
	for k, v := range m.v11.RowCounts {
		counts[k] = v
	}

	return &mirrorFile{
		Description: "Mirror content, schema 1.3: the tables and anchors of mirror-1.2.json (so every case of reports-v1.json holds on it), plus the table transaction_review_reasons and an inbox that lists the four kinds. The review table has five rows on the first five transactions of the ledger fixture: active uncategorized, missing_payee and possible_duplicate, one dismissed missing_payee, and one active row with the reason future_reason, which the app does not have (the reason is open). Rows are sorted by transaction_id, then reason. The inbox results are item " + itemA + " applied (an update; transaction_id is the first transaction of the fixture), " + itemB + " declined, " + itemOther + " invalid with category_unavailable, " + itemC + " conflicted (reason and transaction_id null), " + itemD + " applied (a deletion; transaction_id null) and " + itemE + " invalid with transaction_unavailable. Results are sorted by item_id.",
		Minor:       3, RowCounts: counts, Selection: m.v11.Selection, Content: content, bytes: content,
	}, nil
}

// smallBase13 is the base of the 1.3 rejections: the small ledger with the 1.1 tables, a good inbox
// that lists the four kinds, and two review rows on its one transaction.
func smallBase13() (map[string]any, map[string]int, error) {
	doc, counts, err := smallBase12()
	if err != nil {
		return nil, nil, err
	}
	led := smallLedger()
	tx := led.Transactions[0]
	doc["inbox"].(map[string]any)["accepts"] = accepts13
	doc["tables"].(map[string]any)[mirrorschema.TableReviewReasons] = []ledgerfixture.TransactionReviewReason{
		{TransactionID: tx.ID, Reason: "missing_payee", Status: "dismissed", CreatedAt: tx.CreatedAt, UpdatedAt: tx.UpdatedAt},
		{TransactionID: tx.ID, Reason: "possible_duplicate", Status: "active", CreatedAt: tx.CreatedAt, UpdatedAt: tx.UpdatedAt},
	}
	counts[mirrorschema.TableReviewReasons] = 2
	b, err := json.Marshal(doc)
	if err != nil {
		return nil, nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, nil, err
	}

	return out, counts, nil
}

func buildMirrorRejections13() (any, error) {
	base := func() map[string]any {
		doc, _, err := smallBase13()
		if err != nil {
			panic(err)
		}

		return doc
	}
	_, counts, err := smallBase13()
	if err != nil {
		return nil, err
	}
	table := mirrorschema.TableReviewReasons
	var cases []mirrorRejection
	add := func(name, desc string, headerMinor, readerMinor int, edit func(doc map[string]any), expect mirrorExpect) {
		doc := base()
		edit(doc)
		b, _ := marshal(doc)
		cases = append(cases, mirrorRejection{Name: name, Description: desc, HeaderMinor: headerMinor, ReaderMinor: readerMinor, Content: b, Expect: expect})
	}
	reasons := func(doc map[string]any) []any { return doc["tables"].(map[string]any)[table].([]any) }
	reason := func(doc map[string]any, i int) map[string]any { return reasons(doc)[i].(map[string]any) }
	malformed := mirrorExpect{Code: mirrorschema.CodeMalformed}
	constraint := func(row int) mirrorExpect {
		return mirrorExpect{Code: mirrorschema.CodeConstraint, Table: table, Row: intp(row)}
	}
	ok := mirrorExpect{OK: true, RowCounts: counts}
	rejects := func(name, desc string, edit func(map[string]any), expect mirrorExpect) {
		add(name, desc, 3, 3, edit, expect)
	}

	rejects("accepted-1.3-base", "The small base with two review rows and a good inbox loads under 1.3.", func(map[string]any) {}, ok)
	rejects("accepted-empty-review-table", "The table may be empty.", func(d map[string]any) { d["tables"].(map[string]any)[table] = []any{} },
		mirrorExpect{OK: true, RowCounts: withCount(counts, table, 0)})
	rejects("accepted-unknown-reason", "A reason the app does not have: the DDL leaves the reason open.", func(d map[string]any) { reason(d, 0)["reason"] = "future_reason" }, ok)
	rejects("accepted-reason-64-characters", "A reason of exactly 64 characters.", func(d map[string]any) { reason(d, 0)["reason"] = strings.Repeat("r", 64) }, ok)
	rejects("accepted-reason-one-character", "A reason of one character.", func(d map[string]any) { reason(d, 0)["reason"] = "x" }, ok)
	rejects("accepted-conflicted-and-update-accepts", "An inbox with a conflicted result and four accepts entries.", func(d map[string]any) {
		d["inbox"].(map[string]any)["outcomes"] = []any{result(itemA, deviceA, "conflicted", nil, nil, 1)}
	}, ok)
	rejects("table-missing-under-1.3", "Header minor 3 and no transaction_review_reasons table.", func(d map[string]any) { delete(d["tables"].(map[string]any), table) }, malformed)
	rejects("table-is-an-object", "The table is an object, not an array.", func(d map[string]any) { d["tables"].(map[string]any)[table] = map[string]any{} }, malformed)
	rejects("row-extra-column", "A review row with an extra column.", func(d map[string]any) { reason(d, 0)["extra"] = 1 }, malformed)
	rejects("row-missing-column", "A review row without status.", func(d map[string]any) { delete(reason(d, 0), "status") }, malformed)
	rejects("row-reason-is-a-number", "reason is a number.", func(d map[string]any) { reason(d, 0)["reason"] = 5 }, malformed)
	rejects("row-created-at-null", "created_at is null.", func(d map[string]any) { reason(d, 0)["created_at"] = nil }, malformed)
	rejects("status-open", "status open: only active and dismissed exist.", func(d map[string]any) { reason(d, 1)["status"] = "open" }, constraint(1))
	rejects("status-upper-case", "status ACTIVE.", func(d map[string]any) { reason(d, 0)["status"] = "ACTIVE" }, constraint(0))
	rejects("reason-empty", "An empty reason.", func(d map[string]any) { reason(d, 0)["reason"] = "" }, constraint(0))
	rejects("reason-65-bytes", "A reason of 65 bytes.", func(d map[string]any) { reason(d, 1)["reason"] = strings.Repeat("r", 65) }, constraint(1))
	rejects("created-at-empty", "An empty created_at.", func(d map[string]any) { reason(d, 0)["created_at"] = "" }, constraint(0))
	rejects("transaction-not-shipped", "A reason row for a transaction that is not in the mirror.", func(d map[string]any) { reason(d, 1)["transaction_id"] = "NOT-SHIPPED" }, constraint(1))
	rejects("duplicate-transaction-and-reason", "Two rows with the same (transaction_id, reason).", func(d map[string]any) {
		d["tables"].(map[string]any)[table] = append(reasons(d), reason(d, 0))
	}, constraint(2))

	// The minor rule around 1.3.
	good := base()
	b, _ := marshal(good)
	broken := base()
	reason(broken, 0)["extra"] = 1
	bBroken, _ := marshal(broken)
	noTable := base()
	delete(noTable["tables"].(map[string]any), table)
	b12, _ := marshal(noTable)
	counts12 := withCount(counts, table, -1)
	delete(counts12, table)
	cases = append(cases,
		mirrorRejection{Name: "accepted-1.3-document-for-a-1.2-reader", Description: "Header minor 3, reader minor 2: the 1.2 members are required and the review table is ignored.", HeaderMinor: 3, ReaderMinor: 2, Content: b, Expect: mirrorExpect{OK: true, RowCounts: counts12}},
		mirrorRejection{Name: "accepted-broken-review-table-for-a-1.2-reader", Description: "Header minor 3, reader minor 2: a review table that is not valid is ignored with the rest of the 1.3 members.", HeaderMinor: 3, ReaderMinor: 2, Content: bBroken, Expect: mirrorExpect{OK: true, RowCounts: counts12}},
		mirrorRejection{Name: "accepted-1.3-document-for-a-1.1-reader", Description: "Header minor 3, reader minor 1: inbox and the review table are ignored.", HeaderMinor: 3, ReaderMinor: 1, Content: b, Expect: mirrorExpect{OK: true, RowCounts: counts12}},
		mirrorRejection{Name: "accepted-1.2-document-for-a-1.3-reader", Description: "Header minor 2, reader minor 3: a 1.2 document has no review table and is read as 1.2.", HeaderMinor: 2, ReaderMinor: 3, Content: b12, Expect: mirrorExpect{OK: true, RowCounts: counts12}},
		mirrorRejection{Name: "rejected-review-table-in-a-1.2-document", Description: "Header minor 2, reader minor 3: a known minor must have exactly its tables, so the review table is rejected.", HeaderMinor: 2, ReaderMinor: 3, Content: b, Expect: malformed},
		mirrorRejection{Name: "rejected-review-table-in-a-1.2-document-for-a-1.2-reader", Description: "Header minor 2, reader minor 2: the same for a reader that does not know the table.", HeaderMinor: 2, ReaderMinor: 2, Content: b, Expect: malformed},
		mirrorRejection{Name: "accepted-higher-minor-for-a-1.3-reader", Description: "Header minor 4, reader minor 3: everything up to 1.3 is required and strict, and anything else is ignored.", HeaderMinor: 4, ReaderMinor: 3, Content: b, Expect: ok},
		mirrorRejection{Name: "rejected-higher-minor-still-requires-the-review-table", Description: "Header minor 4, reader minor 3: the review table is required and checked; here it is missing.", HeaderMinor: 4, ReaderMinor: 3, Content: b12, Expect: malformed},
	)
	if err := checkMirrorCases(cases); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Mirror content rejections and minor-rule cases for schema 1.3 (spec/mirror.md, section 10). Each case gives the header minor, the reader's supported minor, the content and the expected result, as in mirror-rejections-v1.json. The base is the small content with the 1.1 tables, two review rows and a good inbox that lists the four kinds. Every rejection has one defect. mirror.constraint cases name the table and the zero-based row; a row for a transaction that is not shipped is reported at that row.",
		"cases":       cases,
	}, nil
}

func withCount(counts map[string]int, table string, n int) map[string]int {
	out := map[string]int{}
	for k, v := range counts {
		out[k] = v
	}
	out[table] = n

	return out
}
