// Package chrometest holds helpers for tests that drive headless Chrome with chromedp.
package chrometest

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"

	"github.com/chromedp/cdproto/cdp"
	"github.com/chromedp/cdproto/log"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/cdproto/webauthn"
	"github.com/chromedp/chromedp"
)

// Find returns the path of a Chrome or Chromium binary, or "" when there is none, in which case a
// test should skip.
func Find() string {
	for _, name := range []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"} {
		if path, err := exec.LookPath(name); err == nil {
			return path
		}
	}
	const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
	if _, err := os.Stat(macChrome); err == nil {
		return macChrome
	}

	return ""
}

// Problems collects what the browser reported as wrong.
type Problems struct {
	mutex sync.Mutex
	items []string
}

// Add records one problem.
func (p *Problems) Add(format string, args ...any) {
	p.mutex.Lock()
	defer p.mutex.Unlock()
	p.items = append(p.items, fmt.Sprintf(format, args...))
}

// List returns a copy of the problems so far.
func (p *Problems) List() []string {
	p.mutex.Lock()
	defer p.mutex.Unlock()

	return append([]string(nil), p.items...)
}

// Watch makes p collect every console error, uncaught exception and error-level log entry (CSP
// violations are among the latter) of the browser context. Call Enable once the page is open.
func (p *Problems) Watch(browser context.Context) error {
	return chromedp.Listen(browser, func(event any) {
		switch e := event.(type) {
		case *runtime.EventConsoleAPICalled:
			if e.Type != runtime.ConsoleAPICalledTypeError {
				return
			}
			parts := make([]string, 0, len(e.Args))
			for _, arg := range e.Args {
				if len(arg.Value) > 0 {
					parts = append(parts, string(arg.Value))
				} else {
					parts = append(parts, arg.Description)
				}
			}
			p.Add("console error: %s", strings.Join(parts, " "))
		case *runtime.EventExceptionThrown:
			p.Add("exception: %s", e.ExceptionDetails.Text)
		case *log.EventEntryAdded:
			if e.Entry.Level == log.EntryLevelError {
				p.Add("log error: %s (%s)", e.Entry.Text, e.Entry.URL)
			}
		}
	})
}

// EnableLog turns on the browser's log domain so that Watch sees CSP violations.
func EnableLog(ctx context.Context) error {
	_, err := chromedp.Call(ctx, log.Enable, cdp.Empty{})

	return err
}

// VirtualAuthenticator gives the page a CTAP 2.1 platform authenticator with resident keys and
// automatic, user-verified presence, with or without the PRF extension, through the WebAuthn
// domain of the DevTools protocol. It belongs to the page's target and survives reloads.
func VirtualAuthenticator(ctx context.Context, prf bool) (webauthn.AuthenticatorID, error) {
	if _, err := chromedp.Call(ctx, webauthn.Enable, webauthn.EnableParams{}); err != nil {
		return "", fmt.Errorf("enable WebAuthn: %w", err)
	}
	result, err := chromedp.Call(ctx, webauthn.AddVirtualAuthenticator, webauthn.AddVirtualAuthenticatorParams{
		Options: &webauthn.VirtualAuthenticatorOptions{
			Protocol:                    webauthn.AuthenticatorProtocolCtap2,
			Ctap2version:                webauthn.Ctap2versionCtap21,
			Transport:                   webauthn.AuthenticatorTransportInternal,
			HasResidentKey:              true,
			HasUserVerification:         true,
			HasPrf:                      prf,
			AutomaticPresenceSimulation: true,
			IsUserVerified:              true,
		},
	})
	if err != nil {
		return "", fmt.Errorf("add a virtual authenticator: %w", err)
	}

	return result.AuthenticatorID, nil
}
