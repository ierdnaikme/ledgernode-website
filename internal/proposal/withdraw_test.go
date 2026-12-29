package proposal

import (
	"reflect"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read withdraw-v1.json on their own (they do not call the generator).

func TestWithdrawVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Name   string `json:"name"`
			Input  string `json:"input"`
			Expect struct {
				OK        bool     `json:"ok"`
				Kind      string   `json:"kind"`
				Canonical *bool    `json:"canonical"`
				Proposal  string   `json:"proposal"`
				Withdrawn []string `json:"withdrawn"`
				Reason    string   `json:"reason"`
				Code      string   `json:"code"`
			} `json:"expect"`
		} `json:"cases"`
	}
	loadVector(t, "withdraw-v1.json", &f)
	kinds, reasons := map[string]int{}, map[string]int{}
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			d, err := DecodeProposal([]byte(c.Input))
			if !c.Expect.OK {
				reasons[c.Expect.Reason]++
				if got := Reason(err); got != c.Expect.Reason || specenc.CodeOf(err) != c.Expect.Code {
					t.Fatalf("reason = %q (%v), want %q", got, err, c.Expect.Reason)
				}

				return
			}
			if err != nil {
				t.Fatalf("rejected: %v", err)
			}
			kinds[d.Kind]++
			if d.Kind != c.Expect.Kind || !reflect.DeepEqual(d.Withdrawn, c.Expect.Withdrawn) {
				t.Errorf("kind %q with %v, want %q with %v", d.Kind, d.Withdrawn, c.Expect.Kind, c.Expect.Withdrawn)
			}
			alone, err := DecodeProposal([]byte(c.Expect.Proposal))
			if err != nil {
				t.Fatalf("the proposal inside does not stand alone: %v", err)
			}
			alone.Withdrawn = d.Withdrawn
			if !reflect.DeepEqual(alone, d) {
				t.Errorf("the proposal inside decodes to %+v, alone to %+v", d, alone)
			}
			if canonical := string(MarshalWithdraw([]byte(c.Expect.Proposal), d.Withdrawn)) == c.Input; canonical != *c.Expect.Canonical {
				t.Errorf("canonical = %v, vector says %v", canonical, *c.Expect.Canonical)
			}
		})
	}
	if len(kinds) != 5 || reasons[ReasonMalformed] < 10 || reasons[ReasonUnsupported] < 3 {
		t.Errorf("kinds %v, reasons %v", kinds, reasons)
	}
}

func TestWithdrawDeliveries(t *testing.T) {
	type item struct {
		Browser   string   `json:"browser_device_id"`
		ID        string   `json:"item_id"`
		Withdrawn []string `json:"withdrawn"`
	}
	var f struct {
		Deliveries []struct {
			Name    string   `json:"name"`
			Fetches [][]item `json:"fetches"`
			Expect  []struct {
				Shown   []string `json:"shown"`
				Dropped []string `json:"dropped"`
			} `json:"expect"`
		} `json:"deliveries"`
	}
	loadVector(t, "withdraw-v1.json", &f)
	if len(f.Deliveries) < 7 {
		t.Fatalf("%d deliveries", len(f.Deliveries))
	}
	for _, c := range f.Deliveries {
		t.Run(c.Name, func(t *testing.T) {
			known := Withdrawals{}
			for i, items := range c.Fetches {
				for _, it := range items {
					known.Add(it.Browser, it.ID, it.Withdrawn)
				}
				shown, dropped := []string{}, []string{}
				for _, it := range items {
					if known.Has(it.Browser, it.ID) {
						dropped = append(dropped, it.ID)
					} else {
						shown = append(shown, it.ID)
					}
				}
				if !reflect.DeepEqual(shown, c.Expect[i].Shown) || !reflect.DeepEqual(dropped, c.Expect[i].Dropped) {
					t.Errorf("fetch %d shows %v and drops %v, want %+v", i, shown, dropped, c.Expect[i])
				}
			}
		})
	}
}
