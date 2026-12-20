package webtest

import (
	"testing"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
)

// waitDialog waits until the <dialog> with this ID is open. element.click() works on an element
// inside a closed dialog, so a test must not act in one before it is (quick-entry plan, trap T5).
func (r *appRun) waitDialog(t *testing.T, id string) {
	t.Helper()
	r.waitFor(t, `document.getElementById("`+id+`")?.open === true`)
}

// openWaiting opens the Waiting panel from its chip in the Transactions card head and waits until the
// dialog is open (T5). Opening an open panel does nothing.
func (r *appRun) openWaiting(t *testing.T) {
	t.Helper()
	if r.evalString(t, `String(document.getElementById("waiting-panel")?.open === true)`) == "true" {
		return
	}
	r.waitFor(t, `document.getElementById("waiting-chip") !== null`)
	r.js(t, `document.getElementById("waiting-chip").click()`)
	r.waitDialog(t, "waiting-panel")
}

// closeWaiting closes the Waiting panel if it is open.
func (r *appRun) closeWaiting(t *testing.T) {
	t.Helper()
	if r.evalString(t, `String(document.getElementById("waiting-panel") !== null)`) == "true" {
		r.js(t, `document.getElementById("waiting-close")?.click()`)
		r.waitFor(t, `document.getElementById("waiting-panel") === null`)
	}
}

// waitEntryGone waits until the Waiting panel no longer lists the entry (or there is no entry at all).
func (r *appRun) waitEntryGone(t *testing.T, itemID string) {
	t.Helper()
	if r.evalString(t, `String(document.getElementById("waiting-chip") !== null || document.getElementById("waiting-panel") !== null)`) == "true" {
		r.openWaiting(t)
	}
	r.waitFor(t, `document.querySelector('#waiting-section [data-item-id="`+itemID+`"]') === null`)
}

// openQuick presses "Add transaction" and waits for the palette, with its amount focused.
func (r *appRun) openQuick(t *testing.T) {
	t.Helper()
	r.closeWaiting(t)
	r.waitFor(t, `document.getElementById("entry-open") !== null && !document.getElementById("entry-open").disabled`)
	r.click(t, "entry-open")
	r.waitDialog(t, "quick-entry")
	r.waitFor(t, `document.activeElement?.id === "qe-amount"`)
}

// pickWord opens a word of the palette's sentence and picks the option with this ID.
func (r *appRun) pickWord(t *testing.T, slot, optionID string) {
	t.Helper()
	r.js(t, `document.getElementById("qe-word-`+slot+`").click()`)
	r.waitFor(t, `document.getElementById("qe-word-input") !== null`)
	option := `document.querySelector('#qe-options [data-option-id="` + optionID + `"]')`
	r.waitFor(t, option+` !== null`)
	r.js(t, option+`.click()`)
}

// newPayee types a payee that does not exist yet into the payee word and picks "Create ...".
func (r *appRun) newPayee(t *testing.T, name string) {
	t.Helper()
	r.js(t, `document.getElementById("qe-word-payee").click()`)
	r.waitFor(t, `document.getElementById("qe-word-input") !== null`)
	r.setInput(t, "qe-word-input", name)
	create := `document.querySelector('#qe-options [data-option-id="__create"]')`
	r.waitFor(t, create+` !== null`)
	r.js(t, create+`.click()`)
}

// sendQuick presses the palette's send button.
func (r *appRun) sendQuick(t *testing.T) {
	t.Helper()
	r.js(t, `document.getElementById("qe-send").click()`)
}

// viewport sets the size of the window the page sees, for screenshots of dialogs.
func (r *appRun) viewport(t *testing.T, width, height int64) {
	t.Helper()
	if _, err := chromedp.Call(r.ctx, emulation.SetDeviceMetricsOverride,
		emulation.SetDeviceMetricsOverrideParams{Width: width, Height: height, DeviceScaleFactor: 1}); err != nil {
		t.Fatal(err)
	}
}

// TestReducedMotionStopsTheEntranceAnimations checks the plan's motion rule: the palette and the selection
// bar animate on entry, and not at all under prefers-reduced-motion: reduce (the toast and the other
// dialogs share the rule in styles.css).
func TestReducedMotionStopsTheEntranceAnimations(t *testing.T) {
	s, run := newInboxSession(t)
	openEntryForm(t, s, run)
	animation := func(selector string) string {
		return run.evalString(t, `getComputedStyle(document.querySelector("`+selector+`")).animationName`)
	}
	media := func(value string) {
		if _, err := chromedp.Call(run.ctx, emulation.SetEmulatedMedia, emulation.SetEmulatedMediaParams{
			Features: []*emulation.MediaFeature{{Name: "prefers-reduced-motion", Value: value}},
		}); err != nil {
			t.Fatal(err)
		}
	}
	media("no-preference")
	if got := animation("dialog.quick-entry"); got == "none" {
		t.Fatalf("the palette has no entrance animation without the preference (%q): the test would prove nothing", got)
	}
	media("reduce")
	if got := animation("dialog.quick-entry"); got != "none" {
		t.Errorf("the palette animates under reduced motion: %q", got)
	}
	run.js(t, `document.getElementById("qe-close").click()`)
	run.waitFor(t, `document.getElementById("quick-entry") === null`)
	run.js(t, `document.querySelector("input.tx-select").click()`)
	run.waitFor(t, `document.getElementById("selection-bar") !== null`)
	if got := animation("#selection-bar"); got != "none" {
		t.Errorf("the selection bar animates under reduced motion: %q", got)
	}
	media("no-preference")
	if got := animation("#selection-bar"); got == "none" {
		t.Errorf("the selection bar has no entrance animation without the preference (%q)", got)
	}
	run.noProblems(t)
}
