package webtest

import (
	"testing"
	"time"
)

// The views over the mirror (M22): the anchors' banner on exactly the views they back, the
// phone's language for every number, and a 1.0 snapshot's Products state.

// summaries is each view's tab and the element that carries its headline numbers.
var summaries = []struct{ tab, summary string }{
	{"accounts", "accounts-summary"},
	{"spending", "spending-summary"},
	{"income-spending", "income-spending-summary"},
	{"categories", "categories-summary"},
	{"payees", "payees-summary"},
	{"flow", "flow-summary"},
	{"products", "products-summary"},
}

func publishShown(t *testing.T, s *pairedSession, run *appRun, content []byte, minor int) {
	t.Helper()
	version, _, err := s.phone.Publish(t.Context(), content, minor)
	if err != nil {
		t.Fatal(err)
	}
	run.waitForVersion(t, version, 10*time.Second)
}

// showTab selects a tab from wherever the page is (openTab assumes it starts on Accounts) and waits
// for the view's numbers, or for Products' update state.
func (r *appRun) showTab(t *testing.T, tab, summary string) {
	t.Helper()
	r.waitFor(t, `document.getElementById("tab-`+tab+`") !== null`)
	r.click(t, "tab-"+tab)
	r.waitFor(t, `document.getElementById("tab-`+tab+`").getAttribute("aria-selected") === "true"`)
	r.waitFor(t, `document.getElementById("`+summary+`") !== null || document.getElementById("products-update") !== null`)
}

func (r *appRun) present(t *testing.T, id string) bool {
	t.Helper()

	return r.evalString(t, `String(document.getElementById("`+id+`") !== null)`) == "true"
}

func TestMismatchBannerOnExactlyTheAffectedViews(t *testing.T) {
	s, run := shared(t)
	for _, test := range []struct {
		name     string
		edit     func(content map[string]any)
		affected map[string]bool
	}{
		{
			name: "one category month",
			edit: func(content map[string]any) {
				months := content["anchors"].(map[string]any)["category_months"].([]map[string]any)
				months[0]["net_minor"] = months[0]["net_minor"].(int64) + 1
			},
			affected: map[string]bool{"spending": true, "income-spending": true, "categories": true, "payees": true, "flow": true},
		},
		{
			name: "one account balance",
			edit: func(content map[string]any) {
				balances := content["anchors"].(map[string]any)["account_balances"].([]map[string]any)
				balances[0]["balance_minor"] = balances[0]["balance_minor"].(int64) + 1
			},
			affected: map[string]bool{"accounts": true},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.1.json", 0, test.edit), 1)
			for _, view := range summaries {
				run.showTab(t, view.tab, view.summary)
				banner := run.present(t, "mismatch-"+view.tab)
				if banner != test.affected[view.tab] {
					t.Errorf("%s: banner shown = %v, want %v", view.tab, banner, test.affected[view.tab])
				}
				if banner {
					if text := run.text(t, "mismatch-"+view.tab); text == "" {
						t.Errorf("%s: the banner names nothing", view.tab)
					}
				}
				// D4: the numbers stay visible either way.
				if !run.present(t, view.summary) {
					t.Errorf("%s: the numbers are hidden", view.tab)
				}
			}
		})
	}
	run.noProblems(t)
}

func TestTheSnapshotLanguageFormatsTheNumbers(t *testing.T) {
	s, run := shared(t)
	publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.1.json", 0, func(content map[string]any) {
		content["interface_language"] = "de"
	}), 1)
	run.showTab(t, "accounts", "accounts-summary")
	want := run.evalString(t, `new Intl.NumberFormat("de", { style: "currency", currency: "EUR" }).format(49640.79)`)
	if got := run.text(t, "accounts-summary"); got != want {
		t.Errorf("German summary = %q, want %q", got, want)
	}
	if lang := run.evalString(t, `document.documentElement.lang`); lang != "de" {
		t.Errorf("<html lang> = %q, want de", lang)
	}
	// Back to English for the tests that follow.
	publishShown(t, s, run, mirrorContent(t, 0), 1)
	run.showTab(t, "accounts", "accounts-summary")
	if got := run.text(t, "accounts-summary"); got != "€49,640.79" {
		t.Errorf("English summary = %q", got)
	}
	run.noProblems(t)
}

func TestASchema10SnapshotAsksForAnUpdateOnProductsOnly(t *testing.T) {
	s, run := shared(t)
	publishShown(t, s, run, mirrorContentFrom(t, "mirror-1.0.json", 0, nil), 0)
	if got := run.evalString(t, `document.getElementById("snapshot-minor").textContent`); got != "1.0" {
		t.Errorf("schema shown = %q, want 1.0", got)
	}
	for _, view := range summaries {
		run.showTab(t, view.tab, view.summary)
		if view.tab == "products" {
			if !run.present(t, "products-update") || run.present(t, "products-summary") {
				t.Error("Products does not show the update state under 1.0")
			}

			continue
		}
		if !run.present(t, view.summary) {
			t.Errorf("%s does not work under 1.0", view.tab)
		}
	}
	publishShown(t, s, run, mirrorContent(t, 0), 1)
	run.noProblems(t)
}
