package proposal

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// These tests read spec/vectors on their own. They do not call the generator.

func loadVector(t *testing.T, name string, into any) {
	t.Helper()
	b, err := os.ReadFile("../../spec/vectors/" + name) //nolint:gosec // fixed test paths
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, into); err != nil {
		t.Fatal(err)
	}
}

func TestProposalVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Name   string `json:"name"`
			Input  string `json:"input"`
			Expect struct {
				OK        bool   `json:"ok"`
				Canonical *bool  `json:"canonical"`
				Note      string `json:"note"`
				Reason    string `json:"reason"`
				Code      string `json:"code"`
			} `json:"expect"`
		} `json:"cases"`
	}
	loadVector(t, "proposal-v1.json", &f)
	if len(f.Cases) < 100 {
		t.Fatalf("%d cases", len(f.Cases))
	}
	reasons := map[string]int{}
	valid := 0
	for _, c := range f.Cases {
		t.Run(c.Name, func(t *testing.T) {
			p, err := Decode([]byte(c.Input))
			if c.Expect.OK {
				valid++
				if err != nil {
					t.Fatalf("rejected: %v", err)
				}
				if canonical := string(Marshal(*p)) == c.Input; canonical != *c.Expect.Canonical {
					t.Errorf("canonical = %v, vector says %v", canonical, *c.Expect.Canonical)
				}
				if c.Expect.Note != "" && *p.Transaction.Note != c.Expect.Note {
					t.Errorf("note = %q, want %q", *p.Transaction.Note, c.Expect.Note)
				}

				return
			}
			reasons[c.Expect.Reason]++
			if got := Reason(err); got != c.Expect.Reason {
				t.Fatalf("reason = %q (%v), want %q", got, err, c.Expect.Reason)
			}
			if got := specenc.CodeOf(err); got != c.Expect.Code || got != Code(c.Expect.Reason) {
				t.Errorf("code = %q, want %q", got, c.Expect.Code)
			}
		})
	}
	for _, r := range []string{ReasonMalformed, ReasonUnsupported, ReasonAmountInvalid, ReasonSplitInvalid, ReasonTransferInvalid, ReasonTextInvalid, ReasonDateInvalid} {
		if reasons[r] < 3 {
			t.Errorf("only %d cases for %s", reasons[r], r)
		}
	}
	if valid < 15 {
		t.Errorf("%d valid cases", valid)
	}
}

func TestCurrencyExponentVectors(t *testing.T) {
	var f struct {
		Cases []struct {
			Currency string `json:"currency"`
			Exponent int    `json:"exponent"`
		} `json:"cases"`
		Invalid []string `json:"invalid"`
	}
	loadVector(t, "currency-exponents-v1.json", &f)
	byExponent := map[int]int{}
	for _, c := range f.Cases {
		got, ok := MinorUnitExponent(c.Currency)
		if !ok || got != c.Exponent {
			t.Errorf("%s: %d, %v; want %d", c.Currency, got, ok, c.Exponent)
		}
		byExponent[c.Exponent]++
	}
	for _, text := range f.Invalid {
		if _, ok := MinorUnitExponent(text); ok {
			t.Errorf("%q was accepted", text)
		}
	}
	if byExponent[0] != 17 || byExponent[3] != 7 || byExponent[4] != 1 || byExponent[2] < 5 {
		t.Errorf("cases by exponent: %v", byExponent)
	}
}

// The table of spec/inbox.md part 3 is the one the function implements.
func TestExponentTableEqualsTheSpec(t *testing.T) {
	doc, err := os.ReadFile("../../spec/inbox.md")
	if err != nil {
		t.Fatal(err)
	}
	text := string(doc)
	start := strings.Index(text, "\n## 3. Currency exponents\n")
	end := strings.Index(text, "\n## 4. ")
	if start < 0 || end < start {
		t.Fatal("no part 3")
	}
	code := regexp.MustCompile("`([A-Z]{3})`")
	found := 0
	for _, line := range strings.Split(text[start:end], "\n") {
		if !strings.HasPrefix(line, "| ") || strings.HasPrefix(line, "| Exponent") || strings.HasPrefix(line, "|---") {
			continue
		}
		cells := strings.Split(line, "|")
		var want int
		switch strings.TrimSpace(cells[1]) {
		case "0":
			want = 0
		case "3":
			want = 3
		case "4":
			want = 4
		default:
			continue
		}
		for _, m := range code.FindAllStringSubmatch(cells[2], -1) {
			found++
			if got, _ := MinorUnitExponent(m[1]); got != want {
				t.Errorf("%s: spec says %d, function says %d", m[1], want, got)
			}
		}
	}
	if found != 25 {
		t.Errorf("part 3 lists %d special codes, want 25", found)
	}
}
