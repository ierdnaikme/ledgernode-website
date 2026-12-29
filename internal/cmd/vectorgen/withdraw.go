package main

import (
	"fmt"
	"reflect"
	"strconv"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// The items of the withdrawal vectors.
var (
	itemTakenBack = uid("withdraw taken back")
	itemReplaced  = uid("withdraw replaced")
	itemLater     = uid("withdraw later")
	itemLast      = uid("withdraw last")
)

type withdrawExpect struct {
	OK        bool   `json:"ok"`
	Kind      string `json:"kind,omitempty"` // for ok: the kind of the proposal inside
	Canonical *bool  `json:"canonical,omitempty"`
	// Proposal is, for ok, the text of the proposal inside as its own builder writes it.
	Proposal  string   `json:"proposal,omitempty"`
	Withdrawn []string `json:"withdrawn,omitempty"`
	Reason    string   `json:"reason,omitempty"`
	Code      string   `json:"code,omitempty"`
}

type withdrawCase struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Input       string         `json:"input"`
	Expect      withdrawExpect `json:"expect"`
}

type deliveredItem struct {
	BrowserDeviceID string   `json:"browser_device_id"`
	ItemID          string   `json:"item_id"`
	Withdrawn       []string `json:"withdrawn"`
}

type fetchExpect struct {
	Shown   []string `json:"shown"`
	Dropped []string `json:"dropped"`
}

type deliveryCase struct {
	Name        string            `json:"name"`
	Description string            `json:"description"`
	Fetches     [][]deliveredItem `json:"fetches"`
	Expect      []fetchExpect     `json:"expect"`
}

// itemList writes n generated item IDs.
func itemList(n int) []string {
	out := make([]string, 0, n)
	for i := range n {
		out = append(out, uid("withdraw list "+strconv.Itoa(i)))
	}

	return out
}

func buildWithdrawProposals(pdf string) []withdrawCase {
	var cases []withdrawCase
	canonical, notCanonical := true, false
	list := []string{itemTakenBack, itemReplaced}
	create := string(proposal.Marshal(expense(nil)))
	update := string(proposal.MarshalUpdate(upd(proposal.Fields{Note: note(nil)}, proposal.Fields{Note: note(sp("Lunch"))})))
	wrap := func(inner string, withdrawn []string) string {
		return string(proposal.MarshalWithdraw([]byte(inner), withdrawn))
	}
	valid := func(name, desc, kind, inner string, withdrawn []string) {
		cases = append(cases, withdrawCase{name, desc, wrap(inner, withdrawn),
			withdrawExpect{OK: true, Kind: kind, Canonical: &canonical, Proposal: inner, Withdrawn: withdrawn}})
	}
	reject := func(name, desc, input, reason string) {
		cases = append(cases, withdrawCase{name, desc, input, withdrawExpect{Reason: reason, Code: proposal.Code(reason)}})
	}
	good := wrap(create, list)
	listed := func(text string) string {
		return `{"kind":"inbox.withdraw","proposal":` + create + `,"v":1,"withdrawn":` + text + `}`
	}

	valid("valid-create", "A new transaction that also withdraws two items.", proposal.Kind, create, list)
	valid("valid-update", "A change that also withdraws one item.", proposal.KindUpdate, update, list[:1])
	valid("valid-delete", "A deletion inside.", proposal.KindDelete, deleteText(""), list[:1])
	valid("valid-review", "A review answer inside.", proposal.KindReview, reviewText(`["missing_payee"]`), list[:1])
	valid("valid-file", "A file inside.", proposal.KindFile, pdf, list[:1])
	valid("valid-100-items", "The longest list.", proposal.KindDelete, deleteText(""), itemList(proposal.MaxWithdrawn))
	cases = append(cases, withdrawCase{
		"valid-members-in-another-order", "The same object with members in another order and whitespace: valid, and not canonical.",
		`{ "withdrawn": ["` + itemTakenBack + `"], "v": 1, "proposal": ` + deleteText("") + `, "kind": "inbox.withdraw" }`,
		withdrawExpect{OK: true, Kind: proposal.KindDelete, Canonical: &notCanonical, Proposal: deleteText(""), Withdrawn: list[:1]},
	})

	// malformed: the wrapper.
	reject("malformed-no-list", "No withdrawn member.", `{"kind":"inbox.withdraw","proposal":`+create+`,"v":1}`, "malformed")
	reject("malformed-no-proposal", "No proposal member: a list never travels alone.", `{"kind":"inbox.withdraw","v":1,"withdrawn":["`+itemTakenBack+`"]}`, "malformed")
	reject("malformed-proposal-null", "proposal is null.", `{"kind":"inbox.withdraw","proposal":null,"v":1,"withdrawn":["`+itemTakenBack+`"]}`, "malformed")
	reject("malformed-extra-member", "A fifth member.", strings.TrimSuffix(good, "}")+`,"x":1}`, "malformed")
	reject("malformed-duplicate-member", "withdrawn twice.", strings.TrimSuffix(good, "}")+`,"withdrawn":["`+itemTakenBack+`"]}`, "malformed")
	reject("malformed-list-on-a-plain-proposal", "withdrawn beside the members of a transaction.create: only inbox.withdraw carries a list.",
		strings.TrimSuffix(create, "}")+`,"withdrawn":["`+itemTakenBack+`"]}`, "malformed")
	reject("malformed-nested", "An inbox.withdraw inside another.", wrap(good, list), "malformed")
	// malformed: the list.
	reject("malformed-empty-list", "An empty list: such a proposal is sent without the wrapper.", listed(`[]`), "malformed")
	reject("malformed-101-items", "One item too many.", wrap(create, itemList(proposal.MaxWithdrawn+1)), "malformed")
	reject("malformed-list-not-an-array", "withdrawn is a string.", listed(`"`+itemTakenBack+`"`), "malformed")
	reject("malformed-item-twice", "The same item twice.", listed(`["`+itemTakenBack+`","`+itemTakenBack+`"]`), "malformed")
	reject("malformed-item-upper-case", "An upper-case UUID.", listed(`["`+strings.ToUpper(itemTakenBack)+`"]`), "malformed")
	reject("malformed-item-number", "A number in the list.", listed(`[1]`), "malformed")
	reject("malformed-v-zero", "v 0.", strings.Replace(good, `"v":1,"withdrawn"`, `"v":0,"withdrawn"`, 1), "malformed")

	// unsupported.
	reject("unsupported-v2", "inbox.withdraw at v 2.", strings.Replace(good, `"v":1,"withdrawn"`, `"v":2,"withdrawn"`, 1), "unsupported")
	reject("unsupported-v2-with-a-broken-body", "inbox.withdraw at v 2: the body is not looked at.", `{"kind":"inbox.withdraw","v":2}`, "unsupported")
	reject("unsupported-kind-inside", "A create at v 2 inside.", wrap(strings.Replace(create, `"v":1`, `"v":2`, 1), list), "unsupported")

	// The proposal inside fails by its own rules.
	reject("inside-malformed", "A deletion with an extra member inside.", wrap(deleteText(`,"extra":1`), list), "malformed")
	reject("inside-amount", "An amount of 0 inside.", wrap(strings.Replace(create, `"amount_minor":1250`, `"amount_minor":0`, 1), list), "amount_invalid")
	reject("inside-no-op", "A change that changes nothing inside.", wrap(updateText(`{"note":null}`, `{"note":null}`), list), "change_invalid")

	// Order.
	reject("order-list-before-inside", "A bad list and an amount of 0 inside: the list comes first.",
		wrap(strings.Replace(create, `"amount_minor":1250`, `"amount_minor":0`, 1), []string{"x"}), "malformed")

	return cases
}

func buildDeliveries() []deliveryCase {
	from := func(browser, id string, withdrawn ...string) deliveredItem {
		if withdrawn == nil {
			withdrawn = []string{}
		}

		return deliveredItem{browser, id, withdrawn}
	}
	fetch := func(items ...deliveredItem) []deliveredItem { return items }
	shown := func(ids ...string) []string { return append([]string{}, ids...) }

	return []deliveryCase{
		{
			"kept-item-beside-a-later-one", "The server kept an item the browser took back and delivers it with a later one.",
			[][]deliveredItem{fetch(from(deviceA, itemTakenBack), from(deviceA, itemLater, itemTakenBack))},
			[]fetchExpect{{shown(itemLater), shown(itemTakenBack)}},
		},
		{
			"order-in-the-answer-does-not-matter", "The later item stands first in the answer.",
			[][]deliveredItem{fetch(from(deviceA, itemLater, itemTakenBack), from(deviceA, itemTakenBack))},
			[]fetchExpect{{shown(itemLater), shown(itemTakenBack)}},
		},
		{
			"kept-item-at-a-later-fetch", "The withdrawn item arrives alone, after the item that names it.",
			[][]deliveredItem{fetch(from(deviceA, itemLater, itemTakenBack)), fetch(from(deviceA, itemTakenBack))},
			[]fetchExpect{{shown(itemLater), shown()}, {shown(), shown(itemTakenBack)}},
		},
		{
			"nothing-later-arrived", "The server keeps the later item back: the phone cannot know.",
			[][]deliveredItem{fetch(from(deviceA, itemTakenBack))},
			[]fetchExpect{{shown(itemTakenBack), shown()}},
		},
		{
			"another-browser", "A browser speaks for its own items only.",
			[][]deliveredItem{fetch(from(deviceA, itemTakenBack), from(deviceB, itemLater, itemTakenBack))},
			[]fetchExpect{{shown(itemTakenBack, itemLater), shown()}},
		},
		{
			"an-item-that-names-itself", "An item does not withdraw itself.",
			[][]deliveredItem{fetch(from(deviceA, itemLater, itemLater, itemTakenBack), from(deviceA, itemTakenBack))},
			[]fetchExpect{{shown(itemLater), shown(itemTakenBack)}},
		},
		{
			"the-list-of-a-withdrawn-item-counts", "An item that is withdrawn itself still says what was taken back before it.",
			[][]deliveredItem{fetch(from(deviceA, itemTakenBack), from(deviceA, itemReplaced, itemTakenBack), from(deviceA, itemLast, itemReplaced))},
			[]fetchExpect{{shown(itemLast), shown(itemTakenBack, itemReplaced)}},
		},
	}
}

func buildWithdrawals() (any, error) {
	bodies, err := buildFileBodies()
	if err != nil {
		return nil, err
	}
	cases, deliveries := buildWithdrawProposals(bodies[0].Proposal), buildDeliveries()
	if err := checkWithdrawals(cases, deliveries); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Withdrawn items (inbox.md part 8). cases: input is the exact plaintext of an item. An ok case names the kind of the proposal inside, its text (proposal) and the list (withdrawn); with canonical true, a builder fed that text and that list writes exactly input. A rejection names its reason and code. deliveries: fetches are the authentic items of one GET /v1/inbox after another, each with its sender and the list it carries (empty for a plain proposal), and nothing is decided in between. expect says for each fetch, in the order of the answer, which items the phone shows and which it acknowledges and drops.",
		"cases":       cases,
		"deliveries":  deliveries,
	}, nil
}

// checkWithdrawals runs every case through the Go reference before the file is written.
func checkWithdrawals(cases []withdrawCase, deliveries []deliveryCase) error {
	for _, c := range cases {
		d, err := proposal.DecodeProposal([]byte(c.Input))
		if !c.Expect.OK {
			if got := proposal.Reason(err); got != c.Expect.Reason {
				return fmt.Errorf("%s: reason %q (%w), want %q", c.Name, got, err, c.Expect.Reason)
			}

			continue
		}
		if err != nil {
			return fmt.Errorf("%s: %w", c.Name, err)
		}
		if d.Kind != c.Expect.Kind || !reflect.DeepEqual(d.Withdrawn, c.Expect.Withdrawn) {
			return fmt.Errorf("%s: decoded kind %s and list %v", c.Name, d.Kind, d.Withdrawn)
		}
		if built := string(proposal.MarshalWithdraw([]byte(c.Expect.Proposal), c.Expect.Withdrawn)); (built == c.Input) != *c.Expect.Canonical {
			return fmt.Errorf("%s: canonical is not %v", c.Name, *c.Expect.Canonical)
		}
	}
	for _, c := range deliveries {
		known := proposal.Withdrawals{}
		for i, items := range c.Fetches {
			for _, item := range items {
				known.Add(item.BrowserDeviceID, item.ItemID, item.Withdrawn)
			}
			got := fetchExpect{[]string{}, []string{}}
			for _, item := range items {
				if known.Has(item.BrowserDeviceID, item.ItemID) {
					got.Dropped = append(got.Dropped, item.ItemID)
				} else {
					got.Shown = append(got.Shown, item.ItemID)
				}
			}
			if !reflect.DeepEqual(got, c.Expect[i]) {
				return fmt.Errorf("%s: fetch %d gives %v, want %v", c.Name, i, got, c.Expect[i])
			}
		}
	}

	return nil
}
