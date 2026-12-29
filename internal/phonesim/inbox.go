package phonesim

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The results a phone records (spec/inbox.md, parts 4 and 6.7).
const (
	OutcomeApplied    = mirrorschema.OutcomeApplied
	OutcomeDeclined   = mirrorschema.OutcomeDeclined
	OutcomeInvalid    = mirrorschema.OutcomeInvalid
	OutcomeConflicted = mirrorschema.OutcomeConflicted
)

// resultWindow is how long a result ships in the mirror (spec/mirror.md, section 9).
const resultWindow = 90 * 24 * time.Hour

// InboxItem is a waiting item as the phone sees it after fetching: opened through the item
// validation order, then decoded as a proposal.
type InboxItem struct {
	ItemID          string
	ReceivedAtMS    int64
	Raw             []byte
	BrowserDeviceID string // empty when the item failed before its header could be read
	CreatedAtMS     int64
	Proposal        []byte             // the decrypted plaintext, when the item opened
	Decoded         *proposal.Proposal // a transaction.create, when the item is one and decoded
	Change          *proposal.Decoded  // the proposal of any kind, when it decoded
	// File is the file of a file.import item whose body passed the six checks of spec/inbox.md 7.3
	// (files.go). FileErr is why it is nil: a *fileblob.Rejection (file_missing or file_invalid), or a
	// failed request, which decides nothing.
	File    []byte
	FileErr error
	// Err is the first failure: an *specenc.Error of the item validation order or of the proposal.
	Err error
	// Authentic is false when the item failed steps 1 to 5. The real phone acknowledges and drops
	// such an item and records nothing.
	Authentic bool
}

// Decision is a result the phone recorded for one item.
type Decision struct {
	ItemID          string `json:"item_id"`
	BrowserDeviceID string `json:"browser_device_id"`
	DecidedAtMS     int64  `json:"decided_at_ms"`
	Outcome         string `json:"outcome"`
	Reason          string `json:"reason,omitempty"`
	// Proposal is the text of an applied proposal, so that its rows can be added to every later
	// snapshot. It is empty for other outcomes.
	Proposal string `json:"proposal,omitempty"`
}

// Result is what the owner decides for one item.
type Result struct {
	ItemID  string
	Outcome string // OutcomeApplied, OutcomeDeclined, OutcomeInvalid or OutcomeConflicted
	Reason  string // for OutcomeInvalid
}

// Inbox fetches the waiting items and opens each with the phone's inbox key, against the browsers
// the server lists as not revoked (the ones the phone paired). For a file.import it also downloads
// the body and runs the phone's six checks (files.go). An item that its browser took back in the
// list of another item is acknowledged and left out, now and at every later fetch (part 8.2).
func (p *Phone) Inbox(ctx context.Context) ([]InboxItem, error) {
	status, data, err := p.request(ctx, http.MethodGet, "/v1/inbox", nil, nil, true)
	if err != nil {
		return nil, err
	}
	if err := check(status, data, http.StatusOK); err != nil {
		return nil, err
	}
	var list struct {
		Items []struct {
			Item         string `json:"item"`
			ItemID       string `json:"item_id"`
			ReceivedAtMS int64  `json:"received_at_ms"`
		} `json:"items"`
	}
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("phonesim: inbox answer: %w", err)
	}
	devices, err := p.Devices(ctx)
	if err != nil {
		return nil, err
	}
	paired := map[string]inboxenv.Browser{}
	for _, device := range devices {
		key, ok := specenc.DecodeB64(device.SigningPublicKey, 65)
		if device.RevokedAtMS == nil && ok {
			paired[device.DeviceID] = inboxenv.Browser{DeviceID: device.DeviceID, SigningPublicKey: key}
		}
	}
	lookup := func(id string) (inboxenv.Browser, bool) { b, ok := paired[id]; return b, ok }
	pins := inboxenv.Pins{InstallationID: p.state.InstallationID, PhoneInboxPublicKey: p.inbox.PublicKey().Bytes()}
	items := make([]InboxItem, 0, len(list.Items))
	for _, entry := range list.Items {
		raw, ok := specenc.DecodeB64(entry.Item, len(entry.Item)*3/4)
		if !ok {
			return nil, fmt.Errorf("phonesim: item %s is not canonical base64url", entry.ItemID)
		}
		item := InboxItem{ItemID: entry.ItemID, ReceivedAtMS: entry.ReceivedAtMS, Raw: raw}
		opened, err := inboxenv.Open(raw, pins, lookup, p.inbox)
		if opened != nil && opened.Header != nil {
			item.BrowserDeviceID, item.CreatedAtMS, item.Authentic = opened.Header.BrowserDeviceID, opened.Header.CreatedAtMs, true
			item.ItemID = opened.Header.ItemID
		}
		if err == nil {
			item.Proposal = opened.Proposal
			item.Change, err = proposal.DecodeProposal(opened.Proposal)
			if err != nil {
				item.Change = nil
			} else if item.Change.Create != nil {
				item.Decoded = &proposal.Proposal{Kind: item.Change.Kind, V: item.Change.V, Transaction: item.Change.Create}
			}
		}
		item.Err = err
		items = append(items, item)
	}
	items, err = p.dropWithdrawn(ctx, items)
	if err != nil {
		return nil, err
	}
	for i := range items {
		if change := items[i].Change; change != nil && change.File != nil {
			p.openFile(ctx, &items[i])
		}
	}

	return items, nil
}

// dropWithdrawn reads the lists of the fetched items first, so an item is dropped wherever it stands
// in the answer, and then acknowledges and removes what they and the earlier lists name.
func (p *Phone) dropWithdrawn(ctx context.Context, items []InboxItem) ([]InboxItem, error) {
	for _, item := range items {
		if item.Change != nil {
			p.state.addWithdrawn(item.BrowserDeviceID, item.ItemID, item.Change.Withdrawn)
		}
	}
	kept := make([]InboxItem, 0, len(items))
	for _, item := range items {
		if !item.Authentic || !p.state.Withdrawn.Has(item.BrowserDeviceID, item.ItemID) {
			kept = append(kept, item)

			continue
		}
		if err := p.Ack(ctx, item.ItemID); err != nil {
			return nil, err
		}
	}

	return kept, nil
}

func (s *State) addWithdrawn(browserDeviceID, itemID string, withdrawn []string) {
	if s.Withdrawn == nil {
		s.Withdrawn = proposal.Withdrawals{}
	}
	s.Withdrawn.Add(browserDeviceID, itemID, withdrawn)
}

// Ack acknowledges (deletes) an item on the server. A well-formed ID that is not stored succeeds.
func (p *Phone) Ack(ctx context.Context, itemID string) error {
	status, data, err := p.request(ctx, http.MethodPost, "/v1/inbox/"+itemID+"/ack", nil, nil, true)
	if err != nil {
		return err
	}

	return check(status, data, http.StatusNoContent)
}

// Decide records the results for waiting items and publishes the next snapshot (see PublishInbox)
// with them: base is mirror content (any minor; a 1.0 document gets empty receipt tables) that the
// snapshot extends. It does what the phone does after the owner's tap, without the ledger:
//
//   - each result must name an item that is waiting and authentic, and is recorded with the
//     browser it came from; a later result for the same item replaces the earlier one;
//   - for applied it adds the rows of a manual entry (poster.go) when the proposal is a simple
//     expense or income, and applies an update, a deletion or a review answer to the published
//     tables (changes.go). Any other applied create keeps transaction_id null and adds no row. An
//     applied file.import must have a body that passed the six checks; it adds no row either (the
//     phone's own import would) and its transaction_id is null;
//   - conflicted (an update or a deletion only) changes nothing and records a null reason;
//   - it replays every applied decision recorded earlier, so the base can be the same file each time;
//   - it computes the anchors again from the rows (internal/mirrorschema/anchors.go), so that the
//     browser's anchor check passes;
//   - it ships the results of currently paired browsers decided within the last 90 days, newest
//     first and at most 1,000, sorted by item_id, with reason only on invalid and transaction_id
//     only on applied.
//
// It does not acknowledge: call Ack after Decide, as the phone does after its write.
func (p *Phone) Decide(ctx context.Context, base []byte, results []Result) (int64, []byte, error) {
	if len(results) > 0 {
		items, err := p.Inbox(ctx)
		if err != nil {
			return 0, nil, err
		}
		waiting := map[string]InboxItem{}
		for _, item := range items {
			waiting[item.ItemID] = item
		}
		now := p.config.now().UnixMilli()
		for _, result := range results {
			decision, err := decisionFor(waiting, result, now)
			if err != nil {
				return 0, nil, err
			}
			p.record(decision)
		}
	}

	return p.PublishInbox(ctx, base)
}

func decisionFor(waiting map[string]InboxItem, result Result, now int64) (Decision, error) {
	item, ok := waiting[result.ItemID]
	if !ok || !item.Authentic {
		return Decision{}, fmt.Errorf("phonesim: item %s is not waiting, or not authentic", result.ItemID)
	}
	decision := Decision{ItemID: item.ItemID, BrowserDeviceID: item.BrowserDeviceID, DecidedAtMS: now, Outcome: result.Outcome}
	switch result.Outcome {
	case OutcomeApplied:
		if item.Change == nil {
			return Decision{}, fmt.Errorf("phonesim: item %s cannot be applied: %w", result.ItemID, item.Err)
		}
		if err := fileReady(item); err != nil {
			return Decision{}, err
		}
		decision.Proposal = string(item.Proposal)
	case OutcomeConflicted:
		if item.Change == nil || (item.Change.Update == nil && item.Change.Delete == nil) {
			return Decision{}, fmt.Errorf("phonesim: item %s is not an update or a deletion, so it cannot conflict", result.ItemID)
		}
	case OutcomeDeclined:
	case OutcomeInvalid:
		decision.Reason = result.Reason
	default:
		return Decision{}, fmt.Errorf("phonesim: unknown outcome %q", result.Outcome)
	}

	return decision, nil
}

func (p *Phone) record(decision Decision) {
	kept := p.state.Decisions[:0:0]
	for _, d := range p.state.Decisions {
		if d.ItemID != decision.ItemID {
			kept = append(kept, d)
		}
	}
	p.state.Decisions = append(kept, decision)
}

// PublishInbox publishes base with the recorded decisions (see Decide) at InboxMinor. With no
// decisions the inbox member has accepts and no outcomes.
func (p *Phone) PublishInbox(ctx context.Context, base []byte) (int64, []byte, error) {
	paired, err := p.pairedBrowsers(ctx)
	if err != nil {
		return 0, nil, err
	}
	minor, err := p.InboxMinor(base)
	if err != nil {
		return 0, nil, err
	}
	content, err := p.mirrorContent(base, paired, minor)
	if err != nil {
		return 0, nil, err
	}

	return p.Publish(ctx, content, minor)
}

// InboxMinor is the schema minor PublishInbox and Decide publish base at: 3, or more when base has
// tables of a later minor, and 2 with WithPhase2.
func (p *Phone) InboxMinor(base []byte) (int, error) {
	if p.config.phase2 {
		return 2, nil
	}
	var content struct {
		Tables tables `json:"tables"`
	}
	if err := json.Unmarshal(base, &content); err != nil {
		return 0, fmt.Errorf("phonesim: mirror content: %w", err)
	}

	return max(3, mirrorschema.MinorWith(func(table string) bool { return content.Tables[table] != nil })), nil
}

func (p *Phone) pairedBrowsers(ctx context.Context) (map[string]bool, error) {
	devices, err := p.Devices(ctx)
	if err != nil {
		return nil, err
	}
	paired := map[string]bool{}
	for _, device := range devices {
		if device.RevokedAtMS == nil {
			paired[device.DeviceID] = true
		}
	}

	return paired, nil
}

// mirrorContent builds the content of a minor from 2: base, plus the effect of the applied decisions
// in the order they were recorded, anchors computed again, and the inbox member. A later table that
// base lacks is empty, and a table above the minor is left out.
func (p *Phone) mirrorContent(base []byte, paired map[string]bool, minor int) ([]byte, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(base, &top); err != nil {
		return nil, fmt.Errorf("phonesim: mirror content: %w", err)
	}
	delete(top, "inbox")
	var t tables
	if err := json.Unmarshal(top["tables"], &t); err != nil || t == nil {
		return nil, errors.New("phonesim: mirror content has no tables")
	}
	for _, table := range mirrorschema.Tables() {
		if table.Since > minor {
			delete(t, table.Name)
		} else if _, ok := t[table.Name]; !ok && table.Since > 0 {
			t[table.Name] = json.RawMessage(`[]`)
		}
	}
	now := p.config.now()
	transactionIDs := map[string]string{}
	for _, d := range p.state.Decisions {
		if d.Outcome != OutcomeApplied {
			continue
		}
		decoded, err := proposal.DecodeProposal([]byte(d.Proposal))
		if err != nil {
			return nil, fmt.Errorf("phonesim: decision %s: %w", d.ItemID, err)
		}
		if decoded.File != nil {
			continue // the phone's own import adds the rows; the result names no transaction
		}
		if decoded.Create == nil {
			id, err := applyChange(t, d.ItemID, decoded, time.UnixMilli(d.DecidedAtMS))
			if err != nil {
				return nil, err
			}
			if id != "" {
				transactionIDs[d.ItemID] = id
			}

			continue
		}
		created := &proposal.Proposal{Kind: decoded.Kind, V: decoded.V, Transaction: decoded.Create}
		if !Simple(created) {
			continue
		}
		if err := post(t, d.ItemID, created, time.UnixMilli(d.DecidedAtMS)); err != nil {
			return nil, err
		}
		transactionIDs[d.ItemID] = TransactionID(d.ItemID)
	}
	rawTables, err := json.Marshal(t)
	if err != nil {
		return nil, err
	}
	top["tables"] = rawTables
	// The anchors again, from the rows (trap 11).
	draft, err := json.Marshal(top)
	if err != nil {
		return nil, err
	}
	content, err := mirrorschema.Parse(draft, 3, 1)
	if err != nil {
		return nil, fmt.Errorf("phonesim: mirror content: %w", err)
	}
	anchors := mirrorschema.ComputeAnchors(content)
	rawAnchors, err := marshalAnchors(anchors)
	if err != nil {
		return nil, err
	}
	top["anchors"] = rawAnchors
	accepts := AcceptedKinds
	if minor < 3 {
		accepts = Phase2AcceptedKinds
	}
	inbox, err := json.Marshal(map[string]any{
		"accepts": accepts, "outcomes": p.outcomes(paired, now, transactionIDs),
	})
	if err != nil {
		return nil, err
	}
	top["inbox"] = inbox
	out, err := json.Marshal(top)
	if err != nil {
		return nil, err
	}
	check, err := mirrorschema.Parse(out, minor, minor)
	if err == nil {
		err = mirrorschema.Load(check)
	}
	if err != nil {
		return nil, fmt.Errorf("phonesim: the snapshot does not load: %w", err)
	}
	if mismatch := mirrorschema.CompareAnchors(check.Anchors, mirrorschema.ComputeAnchors(check)); len(mismatch) != 0 {
		return nil, fmt.Errorf("phonesim: anchors disagree after posting: %v", mismatch)
	}

	return out, nil
}

func marshalAnchors(a mirrorschema.Anchors) (json.RawMessage, error) {
	balances, categories := []map[string]any{}, []map[string]any{}
	for _, b := range a.AccountBalances {
		balances = append(balances, map[string]any{"account_id": b.AccountID, "balance_minor": b.BalanceMinor, "currency": b.Currency})
	}
	for _, c := range a.CategoryMonths {
		categories = append(categories, map[string]any{"category_id": c.CategoryID, "currency": c.Currency, "month": c.Month, "net_minor": c.NetMinor})
	}

	return json.Marshal(map[string]any{"months": a.Months, "account_balances": balances, "category_months": categories})
}

// outcomes selects the results to ship: paired browsers only, decided within the 90 days before
// now, newest first, at most 1,000, then sorted by item_id.
func (p *Phone) outcomes(paired map[string]bool, now time.Time, transactionIDs map[string]string) []map[string]any {
	var kept []Decision
	cutoff := now.Add(-resultWindow).UnixMilli()
	for _, d := range p.state.Decisions {
		if paired[d.BrowserDeviceID] && d.DecidedAtMS >= cutoff {
			kept = append(kept, d)
		}
	}
	sort.SliceStable(kept, func(i, j int) bool { return kept[i].DecidedAtMS > kept[j].DecidedAtMS })
	if len(kept) > mirrorschema.MaxOutcomes {
		kept = kept[:mirrorschema.MaxOutcomes]
	}
	sort.Slice(kept, func(i, j int) bool { return kept[i].ItemID < kept[j].ItemID })
	rows := make([]map[string]any, 0, len(kept))
	for _, d := range kept {
		row := map[string]any{
			"browser_device_id": d.BrowserDeviceID, "decided_at_ms": d.DecidedAtMS, "item_id": d.ItemID, "outcome": d.Outcome,
			"reason": nil, "transaction_id": nil,
		}
		if d.Outcome == OutcomeInvalid {
			row["reason"] = d.Reason
		}
		if id, ok := transactionIDs[d.ItemID]; ok && d.Outcome == OutcomeApplied {
			row["transaction_id"] = id
		}
		rows = append(rows, row)
	}

	return rows
}

// ParseResult reads the CLI's id[:reason] forms.
func ParseResult(outcome, argument string) (Result, error) {
	id, reason, hasReason := strings.Cut(argument, ":")
	if outcome == OutcomeInvalid && (!hasReason || reason == "") {
		return Result{}, fmt.Errorf("phonesim: %q wants <item-id>:<reason>", argument)
	}
	if outcome != OutcomeInvalid && hasReason {
		return Result{}, fmt.Errorf("phonesim: %q takes no reason", argument)
	}
	if !specenc.ValidUUID(id) {
		return Result{}, fmt.Errorf("phonesim: %q is not an item ID", id)
	}

	return Result{ItemID: id, Outcome: outcome, Reason: reason}, nil
}
