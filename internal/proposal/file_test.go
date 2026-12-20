package proposal

import (
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// TestFileProposalVectors reads the proposal cases of file-v1.json on its own (it does not call the
// generator).
func TestFileProposalVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Name   string `json:"name"`
			Input  string `json:"input"`
			Expect struct {
				OK        bool   `json:"ok"`
				Kind      string `json:"kind"`
				Canonical *bool  `json:"canonical"`
				Reason    string `json:"reason"`
				Code      string `json:"code"`
			} `json:"expect"`
		} `json:"proposal_cases"`
	}
	loadVector(t, "file-v1.json", &f)
	reasons := map[string]int{}
	valid := 0
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			d, err := DecodeProposal([]byte(c.Input))
			if c.Expect.OK {
				if err != nil {
					t.Fatalf("rejected: %v", err)
				}
				valid++
				if d.Kind != KindFile || c.Expect.Kind != KindFile || d.File == nil {
					t.Fatalf("kind %q, file %v", d.Kind, d.File)
				}
				if d.Create != nil || d.Update != nil || d.Delete != nil || d.Review != nil {
					t.Error("a file proposal decoded to another kind too")
				}
				if canonical := string(MarshalFile(*d.File)) == c.Input; canonical != *c.Expect.Canonical {
					t.Errorf("canonical = %v, vector says %v", canonical, *c.Expect.Canonical)
				}

				return
			}
			reasons[c.Expect.Reason]++
			if got := Reason(err); got != c.Expect.Reason || specenc.CodeOf(err) != c.Expect.Code {
				t.Fatalf("reason = %q (%v), want %q", got, err, c.Expect.Reason)
			}
		})
	}
	// inbox.md 7.1: a file.import can fail only with these three reasons, and each is reachable.
	for _, r := range []string{ReasonMalformed, ReasonUnsupported, ReasonTextInvalid} {
		if reasons[r] < 2 {
			t.Errorf("only %d cases for %s", reasons[r], r)
		}
	}
	if len(reasons) != 3 || valid < 5 {
		t.Errorf("reasons %v, %d valid cases", reasons, valid)
	}
}

// The old entry point, Decode, keeps Phase 2's behaviour: file.import is a pair it does not
// support, and its top level is not kind, transaction and v.
func TestPhase2DecodeDoesNotReadFiles(t *testing.T) {
	_, err := Decode([]byte(`{"file":{},"kind":"file.import","v":1}`))
	if Reason(err) != ReasonMalformed {
		t.Errorf("Decode: %v, want malformed", err)
	}
}
