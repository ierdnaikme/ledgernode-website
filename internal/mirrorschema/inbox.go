package mirrorschema

import (
	"errors"
	"regexp"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Limits and fixed values of the 1.2 inbox member (spec/mirror.md, section 9).
const (
	MaxAccepts  = 16
	MaxOutcomes = 1000
)

// Results an outcome can carry. OutcomeConflicted is reserved: a Phase 2 phone never writes it.
const (
	OutcomeApplied    = "applied"
	OutcomeDeclined   = "declined"
	OutcomeInvalid    = "invalid"
	OutcomeConflicted = "conflicted"
)

var (
	acceptsFormat = regexp.MustCompile(`^[a-z0-9.]{1,64}$`)
	reasonFormat  = regexp.MustCompile(`^[a-z_]{1,32}$`)
	outcomes      = map[string]bool{OutcomeApplied: true, OutcomeDeclined: true, OutcomeInvalid: true, OutcomeConflicted: true}
)

// Inbox is the validated inbox member: what the phone accepts and what it decided.
type Inbox struct {
	Accepts  []string
	Outcomes []Outcome
}

// Outcome is one result. Reason and TransactionID are nil for JSON null.
type Outcome struct {
	BrowserDeviceID string
	DecidedAtMs     int64
	ItemID          string
	Outcome         string
	Reason          *string
	TransactionID   *string
}

// readInbox checks the shape of the inbox member. Every failure is mirror.malformed.
func readInbox(v specenc.Value) (*Inbox, error) {
	if v.Kind != specenc.Object || !v.HasExactly("accepts", "outcomes") {
		return nil, malformed("inbox: wrong member set")
	}
	var in Inbox
	accepts, _ := v.Get("accepts")
	if accepts.Kind != specenc.Array || len(accepts.Arr) > MaxAccepts {
		return nil, malformed("inbox.accepts: want at most %d strings", MaxAccepts)
	}
	seen := map[string]bool{}
	for i, a := range accepts.Arr {
		if a.Kind != specenc.String || !acceptsFormat.MatchString(a.Str) || seen[a.Str] {
			return nil, malformed("inbox.accepts[%d]", i)
		}
		seen[a.Str] = true
		in.Accepts = append(in.Accepts, a.Str)
	}
	rows, _ := v.Get("outcomes")
	if rows.Kind != specenc.Array || len(rows.Arr) > MaxOutcomes {
		return nil, malformed("inbox.outcomes: want at most %d rows", MaxOutcomes)
	}
	ids := map[string]bool{}
	for i, r := range rows.Arr {
		o, err := readOutcome(r)
		if err != nil {
			return nil, malformed("inbox.outcomes[%d]: %v", i, err)
		}
		if ids[o.ItemID] {
			return nil, malformed("inbox.outcomes[%d]: duplicate item_id", i)
		}
		ids[o.ItemID] = true
		in.Outcomes = append(in.Outcomes, o)
	}

	return &in, nil
}

func readOutcome(r specenc.Value) (Outcome, error) {
	var o Outcome
	if !r.HasExactly("browser_device_id", "decided_at_ms", "item_id", "outcome", "reason", "transaction_id") {
		return o, errors.New("wrong member set")
	}
	var ok bool
	if o.BrowserDeviceID, ok = r.StringMember("browser_device_id"); !ok || !specenc.ValidUUID(o.BrowserDeviceID) {
		return o, errors.New("browser_device_id")
	}
	if o.DecidedAtMs, ok = r.IntMember("decided_at_ms", 0, specenc.MaxIntegerMagnitude); !ok {
		return o, errors.New("decided_at_ms")
	}
	if o.ItemID, ok = r.StringMember("item_id"); !ok || !specenc.ValidUUID(o.ItemID) {
		return o, errors.New("item_id")
	}
	if o.Outcome, ok = r.StringMember("outcome"); !ok || !outcomes[o.Outcome] {
		return o, errors.New("outcome")
	}
	reason, _ := r.Get("reason")
	switch {
	case reason.Kind == specenc.Null:
	case reason.Kind == specenc.String && reasonFormat.MatchString(reason.Str):
		o.Reason = &reason.Str
	default:
		return o, errors.New("reason")
	}
	if (o.Outcome == OutcomeInvalid) != (o.Reason != nil) {
		return o, errors.New("reason is set exactly when the outcome is invalid")
	}
	tx, _ := r.Get("transaction_id")
	switch {
	case tx.Kind == specenc.Null:
	case tx.Kind == specenc.String && tx.Str != "" && o.Outcome == OutcomeApplied:
		o.TransactionID = &tx.Str
	default:
		return o, errors.New("transaction_id")
	}

	return o, nil
}
