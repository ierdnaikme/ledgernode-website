package proposal

import (
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// KindWithdraw is the kind of spec/inbox.md part 8, at version 1: a proposal of another kind that
// also names the items its browser took back.
const KindWithdraw = "inbox.withdraw"

// MaxWithdrawn is the most item IDs one inbox.withdraw names.
const MaxWithdrawn = 100

var withdrawMembers = []string{"kind", "proposal", "v", "withdrawn"}

// decodeWithdraw reads an inbox.withdraw whose kind is known: its version, its shape and its list,
// and then the proposal inside it by that proposal's own rules.
func decodeWithdraw(v specenc.Value) (*Decoded, error) {
	version, ok := v.IntMember("v", 1, specenc.MaxIntegerMagnitude)
	if !ok {
		return nil, malformed("v")
	}
	if version != Version {
		return &Decoded{Kind: KindWithdraw, V: version}, reject(ReasonUnsupported, "kind %q, v %d", KindWithdraw, version)
	}
	if !v.HasExactly(withdrawMembers...) {
		return nil, malformed("wrong member set")
	}
	withdrawn, err := readWithdrawn(v)
	if err != nil {
		return nil, err
	}
	inner, _ := v.Get("proposal")
	if inner.Kind != specenc.Object {
		return nil, malformed("proposal is not an object")
	}
	if kind, ok := inner.StringMember("kind"); ok && kind == KindWithdraw {
		return nil, malformed("an %s inside another", KindWithdraw)
	}
	d, err := decodeValue(inner)
	if err != nil {
		return d, err
	}
	d.Withdrawn = withdrawn

	return d, nil
}

func readWithdrawn(v specenc.Value) ([]string, error) {
	list, _ := v.Get("withdrawn")
	if list.Kind != specenc.Array || len(list.Arr) < 1 || len(list.Arr) > MaxWithdrawn {
		return nil, malformed("withdrawn")
	}
	seen := make(map[string]bool, len(list.Arr))
	out := make([]string, 0, len(list.Arr))
	for i, e := range list.Arr {
		if e.Kind != specenc.String || !specenc.ValidUUID(e.Str) || seen[e.Str] {
			return nil, malformed("withdrawn[%d]", i)
		}
		seen[e.Str] = true
		out = append(out, e.Str)
	}

	return out, nil
}

// MarshalWithdraw writes an inbox.withdraw as compact JSON with members in ASCII order, around the
// bytes of a proposal of another kind. It does not validate: DecodeProposal does.
func MarshalWithdraw(inner []byte, withdrawn []string) []byte {
	return new(specenc.ObjectBuilder).
		Raw("kind", quoted(KindWithdraw)).
		Raw("proposal", inner).
		Int("v", Version).
		Raw("withdrawn", stringArray(withdrawn)).Bytes()
}

// Withdrawals is what a phone remembers of the lists it has read: for each browser, the items it
// took back (spec/inbox.md part 8.2).
type Withdrawals map[string]map[string]bool

// Add remembers the list of an authentic item. A browser speaks for its own items only, and an item
// that names itself does not withdraw itself.
func (w Withdrawals) Add(browserDeviceID, itemID string, withdrawn []string) {
	for _, id := range withdrawn {
		if id == itemID {
			continue
		}
		if w[browserDeviceID] == nil {
			w[browserDeviceID] = map[string]bool{}
		}
		w[browserDeviceID][id] = true
	}
}

// Has reports whether the browser took the item back.
func (w Withdrawals) Has(browserDeviceID, itemID string) bool { return w[browserDeviceID][itemID] }
