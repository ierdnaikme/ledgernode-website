// Command phonesim is a TEST-ONLY stand-in for the LedgerNode phone app, for developing and testing
// ln-web without an iPhone. It keeps its state, private keys included, in a plain file. Never point
// it at real data, and never use its keys for anything real. It is not part of the lnweb image.
package main

import (
	"context"
	"crypto/ecdh"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

const usage = `phonesim: TEST ONLY. A stand-in for the phone app. Its state file holds private keys in clear.

Usage (flags go before the arguments):
  phonesim claim   --state FILE [--vector-keys] <claim-QR-text | @file>
  phonesim pair    --state FILE [--wrong-secret] <pairing-QR-text | @file>
  phonesim publish --state FILE [--minor N] [--inbox] [--phase2] [--out FILE] <mirror.json>
  phonesim inbox   --state FILE
  phonesim ack     --state FILE <item-id>
  phonesim decide  --state FILE [--applied ID]... [--declined ID]... [--conflicted ID]... [--invalid ID:REASON]... [--ack] [--phase2]
                   [--out FILE] <mirror.json>
  phonesim devices --state FILE
  phonesim revoke  --state FILE <device-id>
  phonesim wipe    --state FILE
  phonesim open    [--state FILE] [--browser A|B|C] [--device-id ID] [--installation ID]
                   [--phone-key BASE64URL] [--minor N] <envelope-file>

claim reads the claim QR text the website shows (the origin is taken from it). publish takes either
a raw mirror content file or a vector file such as spec/vectors/mirror-1.1.json, whose "content"
member it uses; the minor defaults to the vector's, or to the lowest one that has the content's
members and tables. publish --inbox publishes at minor 3, or at that of the content's tables if it is
higher, with the decisions the state file holds and the four kinds in accepts; --phase2 publishes 1.2 with only transaction.create.v1
instead, like a Phase 2 phone. inbox lists the waiting items, opened with the phone's inbox key: the
item ID, the sending browser, and the proposal or the code that rejected the item. decide records a
result for each named item (at least one flag is repeatable) and publishes the next snapshot at the
minor of publish --inbox (2 with --phase2) from the given mirror content, which is the same file every time: the state
file keeps the decisions, and an applied simple expense or income adds its rows, an applied update,
deletion or review answer changes them, and the anchors are computed again. --conflicted records
an update or a deletion as conflicted (nothing changes). --ack then
acknowledges the decided items. open needs no server: it decrypts with a vector browser key (spec/vectors/keys.json) and
prints the validated header and the row counts. Its pins come from --state when given, otherwise
from the vectors, and --installation and --phone-key override either.
`

func main() {
	os.Exit(run(context.Background(), os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, arguments []string, stdout, stderr io.Writer) int {
	if len(arguments) == 0 || arguments[0] == "-h" || arguments[0] == "--help" || arguments[0] == "help" {
		_, _ = io.WriteString(stderr, usage)

		return 2
	}
	commands := map[string]func(context.Context, []string, io.Writer, io.Writer) error{
		"claim": runClaim, "pair": runPair, "publish": runPublish, "devices": runDevices,
		"revoke": runRevoke, "wipe": runWipe, "open": runOpen, "inbox": runInbox, "ack": runAck, "decide": runDecide,
	}
	command, ok := commands[arguments[0]]
	if !ok {
		_, _ = io.WriteString(stderr, usage)

		return 2
	}
	if err := command(ctx, arguments[1:], stdout, stderr); err != nil {
		_, _ = fmt.Fprintf(stderr, "phonesim: %v\n", err)

		return 1
	}

	return 0
}

// stateFile is the file format: the state plus a warning that travels with the keys.
type stateFile struct {
	Warning string `json:"_warning"`
	phonesim.State
}

const warning = "TEST ONLY: phonesim keys and token in clear text. Never use for real data."

func loadState(path string) (phonesim.State, bool, error) {
	data, err := os.ReadFile(path) //nolint:gosec // the path is the operator's argument
	if errors.Is(err, os.ErrNotExist) {
		return phonesim.State{}, false, nil
	}
	if err != nil {
		return phonesim.State{}, false, err
	}
	var file stateFile
	if err := json.Unmarshal(data, &file); err != nil {
		return phonesim.State{}, false, fmt.Errorf("%s: %w", path, err)
	}

	return file.State, true, nil
}

// saveState writes the file with mode 0600, tightening an existing looser file first.
func saveState(path string, state phonesim.State) error {
	data, err := json.MarshalIndent(stateFile{Warning: warning, State: state}, "", "  ")
	if err != nil {
		return err
	}
	if info, err := os.Stat(path); err == nil && info.Mode().Perm()&0o077 != 0 {
		if err := os.Chmod(path, 0o600); err != nil {
			return err
		}
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), ".phonesim-state-*") // created 0600
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(temporary.Name()) }()
	if _, err := temporary.Write(append(data, '\n')); err != nil {
		_ = temporary.Close()

		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}

	return os.Rename(temporary.Name(), path)
}

// session loads the state file, or makes a new phone when there is none.
func session(path string, vectorKeys bool, options ...phonesim.Option) (*phonesim.Phone, error) {
	if path == "" {
		return nil, errors.New("--state FILE is required")
	}
	state, found, err := loadState(path)
	if err != nil {
		return nil, err
	}
	if found {
		return phonesim.FromState(state, append([]phonesim.Option{phonesim.WithClock(time.Now)}, options...)...)
	}
	if vectorKeys {
		options = append(options, phonesim.WithVectorKeys())
	}

	return phonesim.New(options...)
}

// text returns an argument, or the contents of the file named by @file.
func text(argument string) (string, error) {
	if path, ok := strings.CutPrefix(argument, "@"); ok {
		data, err := os.ReadFile(path) //nolint:gosec // the path is the operator's argument
		if err != nil {
			return "", err
		}

		return strings.TrimSpace(string(data)), nil
	}

	return argument, nil
}

func parse(name string, arguments []string, stderr io.Writer, wantArguments int, define func(*flag.FlagSet)) (*flag.FlagSet, error) {
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.SetOutput(stderr)
	define(flags)
	if err := flags.Parse(arguments); err != nil {
		return nil, err
	}
	if flags.NArg() != wantArguments {
		return nil, fmt.Errorf("%s takes %d argument(s) after its flags", name, wantArguments)
	}

	return flags, nil
}

func runClaim(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	var vectorKeys bool
	flags, err := parse("claim", arguments, stderr, 1, func(f *flag.FlagSet) {
		f.StringVar(&statePath, "state", "", "state file (created 0600)")
		f.BoolVar(&vectorKeys, "vector-keys", false, "use the phone keys of spec/vectors/keys.json")
	})
	if err != nil {
		return err
	}
	qr, err := text(flags.Arg(0))
	if err != nil {
		return err
	}
	phone, err := session(statePath, vectorKeys)
	if err != nil {
		return err
	}
	if err := phone.Claim(ctx, qr); err != nil {
		return err
	}
	if err := saveState(statePath, phone.State()); err != nil {
		return err
	}
	state := phone.State()
	_, _ = fmt.Fprintf(stdout, "claimed installation %s as phone %s on %s\n", state.InstallationID, state.PhoneDeviceID, state.Origin)

	return nil
}

func runPair(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	var wrong bool
	flags, err := parse("pair", arguments, stderr, 1, func(f *flag.FlagSet) {
		f.StringVar(&statePath, "state", "", "state file")
		f.BoolVar(&wrong, "wrong-secret", false, "compute the MAC under a wrong secret (the browser must reject it)")
	})
	if err != nil {
		return err
	}
	qr, err := text(flags.Arg(0))
	if err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	var options []phonesim.PairOption
	if wrong {
		options = append(options, phonesim.WithWrongSecret())
	}
	if err := phone.CompletePairing(ctx, qr, options...); err != nil {
		return err
	}
	_, _ = fmt.Fprintln(stdout, "pairing completed")

	return nil
}

// contentOf accepts a raw mirror content file or a vector file. A vector file is a JSON object
// with a "content" member that is itself an object (spec/vectors/mirror-1.0.json and 1.1.json);
// raw mirror content never has a top-level "content" member. The default minor is the vector's
// mirror_schema_minor, or for raw content the lowest one that has its members and tables.
func contentOf(data []byte) ([]byte, int, error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil {
		return nil, 0, fmt.Errorf("not a JSON object: %w", err)
	}
	if inner, ok := top["content"]; ok {
		var minor struct {
			Minor *int `json:"mirror_schema_minor"`
		}
		_ = json.Unmarshal(data, &minor)
		if minor.Minor == nil {
			return nil, 0, errors.New(`a "content" member without mirror_schema_minor`)
		}

		return inner, *minor.Minor, nil
	}
	var tables struct {
		Tables map[string]json.RawMessage `json:"tables"`
	}
	_ = json.Unmarshal(data, &tables)
	minor := mirrorschema.MinorWith(func(table string) bool { return tables.Tables[table] != nil })
	if _, ok := top["inbox"]; ok {
		minor = max(minor, 2)
	}

	return data, minor, nil
}

func runPublish(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath, out string
	var withInbox, phase2 bool
	minor := -1
	flags, err := parse("publish", arguments, stderr, 1, func(f *flag.FlagSet) {
		f.StringVar(&statePath, "state", "", "state file")
		f.IntVar(&minor, "minor", -1, "mirror schema minor (default: see --help)")
		f.BoolVar(&withInbox, "inbox", false, "publish with the inbox results the state file holds")
		f.BoolVar(&phase2, "phase2", false, "with --inbox, publish 1.2 with only transaction.create.v1")
		f.StringVar(&out, "out", "", "also write the envelope to this file")
	})
	if err != nil {
		return err
	}
	data, err := os.ReadFile(flags.Arg(0)) //nolint:gosec // the operator names the file
	if err != nil {
		return err
	}
	content, defaultMinor, err := contentOf(data)
	if err != nil {
		return err
	}
	if minor < 0 {
		minor = defaultMinor
	}
	phone, err := session(statePath, false, phase2Options(phase2)...)
	if err != nil {
		return err
	}
	var version int64
	var envelope []byte
	var publishErr error
	if withInbox {
		if minor, err = phone.InboxMinor(content); err != nil {
			return err
		}
		version, envelope, publishErr = phone.PublishInbox(ctx, content)
	} else {
		version, envelope, publishErr = phone.Publish(ctx, content, minor)
	}
	// Save even after a failure: a 412 retry may have adopted the server's version.
	saveErr := saveState(statePath, phone.State())
	if publishErr != nil {
		return publishErr
	}
	if saveErr != nil {
		return saveErr
	}
	if out != "" {
		if err := os.WriteFile(out, envelope, 0o600); err != nil { //nolint:gosec // the operator names the file
			return err
		}
	}
	_, _ = fmt.Fprintf(stdout, "published version %d (%d bytes, schema minor %d)\n", version, len(envelope), minor)

	return nil
}

func phase2Options(phase2 bool) []phonesim.Option {
	if phase2 {
		return []phonesim.Option{phonesim.WithPhase2()}
	}

	return nil
}

// multiFlag is a flag that may be given several times.
type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

func runInbox(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	if _, err := parse("inbox", arguments, stderr, 0, func(f *flag.FlagSet) { f.StringVar(&statePath, "state", "", "state file") }); err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	items, err := phone.Inbox(ctx)
	if err != nil {
		return err
	}
	// The lists of withdrawn items that this fetch read have to outlive it.
	if err := saveState(statePath, phone.State()); err != nil {
		return err
	}
	if len(items) == 0 {
		_, _ = fmt.Fprintln(stdout, "no waiting items")
	}
	for _, item := range items {
		switch {
		case item.Err == nil && item.Change != nil && item.Change.File != nil:
			_, _ = fmt.Fprintf(stdout, "%s\t%s\tok\t%s\tfile: %s\n", item.ItemID, item.BrowserDeviceID, item.Proposal, fileState(item))
		case item.Err == nil:
			_, _ = fmt.Fprintf(stdout, "%s\t%s\tok\t%s\n", item.ItemID, item.BrowserDeviceID, item.Proposal)
		case item.Authentic:
			_, _ = fmt.Fprintf(stdout, "%s\t%s\t%s\t%s\n", item.ItemID, item.BrowserDeviceID, specenc.CodeOf(item.Err), item.Proposal)
		default:
			_, _ = fmt.Fprintf(stdout, "%s\t-\tnot authentic\t%s\n", item.ItemID, specenc.CodeOf(item.Err))
		}
	}

	return nil
}

// fileState says what the phone's six checks made of a file.import item's body.
func fileState(item phonesim.InboxItem) string {
	var rejection *fileblob.Rejection
	switch {
	case item.FileErr == nil:
		return fmt.Sprintf("ok, %d bytes", len(item.File))
	case errors.As(item.FileErr, &rejection):
		return fmt.Sprintf("%s at check %d", rejection.Reason, rejection.Step)
	default:
		return "not fetched: " + item.FileErr.Error()
	}
}

func runAck(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	flags, err := parse("ack", arguments, stderr, 1, func(f *flag.FlagSet) { f.StringVar(&statePath, "state", "", "state file") })
	if err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	if err := phone.Ack(ctx, flags.Arg(0)); err != nil {
		return err
	}
	_, _ = fmt.Fprintln(stdout, "acknowledged")

	return nil
}

func runDecide(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath, out string
	var applied, declined, invalid, conflicted multiFlag
	var ack, phase2 bool
	flags, err := parse("decide", arguments, stderr, 1, func(f *flag.FlagSet) {
		f.StringVar(&statePath, "state", "", "state file")
		f.Var(&applied, "applied", "an item ID to add to the ledger (repeatable)")
		f.Var(&declined, "declined", "an item ID to decline (repeatable)")
		f.Var(&conflicted, "conflicted", "an update or deletion item ID whose base no longer holds (repeatable)")
		f.BoolVar(&phase2, "phase2", false, "publish 1.2 with only transaction.create.v1")
		f.Var(&invalid, "invalid", "ITEM-ID:REASON, an item that cannot be added (repeatable)")
		f.BoolVar(&ack, "ack", false, "acknowledge the decided items after publishing")
		f.StringVar(&out, "out", "", "also write the envelope to this file")
	})
	if err != nil {
		return err
	}
	var results []phonesim.Result
	for outcome, arguments := range map[string]multiFlag{phonesim.OutcomeApplied: applied, phonesim.OutcomeDeclined: declined, phonesim.OutcomeInvalid: invalid, phonesim.OutcomeConflicted: conflicted} {
		for _, argument := range arguments {
			result, err := phonesim.ParseResult(outcome, argument)
			if err != nil {
				return err
			}
			results = append(results, result)
		}
	}
	sort.Slice(results, func(i, j int) bool { return results[i].ItemID < results[j].ItemID })
	data, err := os.ReadFile(flags.Arg(0)) //nolint:gosec // the operator names the file
	if err != nil {
		return err
	}
	content, _, err := contentOf(data)
	if err != nil {
		return err
	}
	phone, err := session(statePath, false, phase2Options(phase2)...)
	if err != nil {
		return err
	}
	version, envelope, decideErr := phone.Decide(ctx, content, results)
	// Save even after a failure: a 412 retry may have adopted the server's version.
	saveErr := saveState(statePath, phone.State())
	if decideErr != nil {
		return decideErr
	}
	if saveErr != nil {
		return saveErr
	}
	if out != "" {
		if err := os.WriteFile(out, envelope, 0o600); err != nil { //nolint:gosec // the operator names the file
			return err
		}
	}
	minor, err := phone.InboxMinor(content)
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(stdout, "published version %d (%d bytes, schema minor %d): %d applied, %d declined, %d invalid, %d conflicted\n",
		version, len(envelope), minor, len(applied), len(declined), len(invalid), len(conflicted))
	if ack {
		for _, result := range results {
			if err := phone.Ack(ctx, result.ItemID); err != nil {
				return err
			}
		}
		_, _ = fmt.Fprintf(stdout, "acknowledged %d item(s)\n", len(results))
	}

	return nil
}

func runDevices(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	if _, err := parse("devices", arguments, stderr, 0, func(f *flag.FlagSet) { f.StringVar(&statePath, "state", "", "state file") }); err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	devices, err := phone.Devices(ctx)
	if err != nil {
		return err
	}
	if len(devices) == 0 {
		_, _ = fmt.Fprintln(stdout, "no browsers")
	}
	for _, device := range devices {
		status := "active"
		if device.RevokedAtMS != nil {
			status = "revoked"
		}
		_, _ = fmt.Fprintf(stdout, "%s\t%s\t%s\n", device.DeviceID, status, device.Label)
	}

	return nil
}

func runRevoke(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	flags, err := parse("revoke", arguments, stderr, 1, func(f *flag.FlagSet) { f.StringVar(&statePath, "state", "", "state file") })
	if err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	if err := phone.Revoke(ctx, flags.Arg(0)); err != nil {
		return err
	}
	_, _ = fmt.Fprintln(stdout, "revoked")

	return nil
}

func runWipe(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath string
	if _, err := parse("wipe", arguments, stderr, 0, func(f *flag.FlagSet) { f.StringVar(&statePath, "state", "", "state file") }); err != nil {
		return err
	}
	phone, err := session(statePath, false)
	if err != nil {
		return err
	}
	if err := phone.Wipe(ctx); err != nil {
		return err
	}
	if err := saveState(statePath, phone.State()); err != nil {
		return err
	}
	_, _ = fmt.Fprintln(stdout, "wiped; the server printed a new setup address")

	return nil
}

// vectorBrowserIDs are the device IDs of browsers A, B and C in spec/vectors/keys.json.
var vectorBrowserIDs = map[string]string{
	"A": "11111111-2222-4333-8444-5555555555aa",
	"B": "11111111-2222-4333-8444-5555555555ab",
	"C": "11111111-2222-4333-8444-5555555555ac",
}

const (
	vectorInstallationID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
)

func runOpen(_ context.Context, arguments []string, stdout, stderr io.Writer) error {
	var statePath, browserName, deviceID, installation, phoneKey string
	minor := mirrorschema.SupportedMinor
	flags, err := parse("open", arguments, stderr, 1, func(f *flag.FlagSet) {
		f.StringVar(&statePath, "state", "", "take the pins from this state file")
		f.StringVar(&browserName, "browser", "A", "vector browser key to decrypt with: A, B or C")
		f.StringVar(&deviceID, "device-id", "", "the browser's device ID in the envelope (default: the vector's)")
		f.StringVar(&installation, "installation", "", "pinned installation ID (default: state file, else the vector's)")
		f.StringVar(&phoneKey, "phone-key", "", "pinned phone signing public key, base64url (default: state file, else the vector's)")
		f.IntVar(&minor, "minor", mirrorschema.SupportedMinor, "highest schema minor this reader reads")
	})
	if err != nil {
		return err
	}
	if _, ok := vectorBrowserIDs[browserName]; !ok {
		return fmt.Errorf("--browser must be A, B or C, not %q", browserName)
	}
	if deviceID == "" {
		deviceID = vectorBrowserIDs[browserName]
	}
	if installation == "" {
		installation = vectorInstallationID
	}
	if phoneKey == "" {
		phoneKey = specenc.EncodeB64(vectorPhoneKey())
	}
	if statePath != "" {
		phone, err := session(statePath, false)
		if err != nil {
			return err
		}
		if state := phone.State(); state.InstallationID != "" {
			if !flagGiven(flags, "installation") {
				installation = state.InstallationID
			}
			if !flagGiven(flags, "phone-key") {
				phoneKey = phone.SigningPublicKey()
			}
		}
	}
	pub, ok := specenc.DecodeB64(phoneKey, 65)
	if !ok {
		return errors.New("--phone-key is not canonical base64url of 65 bytes")
	}
	recipient, err := ecdh.P256().NewPrivateKey(phonesim.VectorScalar("browser " + browserName + " recipient"))
	if err != nil {
		return err
	}
	envelope, err := os.ReadFile(flags.Arg(0)) //nolint:gosec // the operator names the file
	if err != nil {
		return err
	}
	opened, err := mirrorschema.OpenEnvelope(envelope,
		mirrorenv.Pins{InstallationID: installation, PhoneSigningPublicKey: pub},
		mirrorenv.Self{DeviceID: deviceID, RecipientKey: recipient}, mirrorenv.State{}, minor)
	if err != nil {
		return fmt.Errorf("open: %s: %w", specenc.CodeOf(err), err)
	}
	header := opened.Header
	recipients := make([]string, 0, len(header.Recipients))
	for _, r := range header.Recipients {
		recipients = append(recipients, r.BrowserDeviceID)
	}
	counts := map[string]int{}
	var tables []string
	for name, rows := range opened.Mirror.Tables {
		counts[name] = len(rows)
		tables = append(tables, name)
	}
	sort.Strings(tables)
	_, _ = fmt.Fprintf(stdout, "ok: version %d, schema minor %d, created_at_ms %d, content_length %d\n",
		header.Version, header.SchemaMinor, header.CreatedAtMs, header.ContentLength)
	_, _ = fmt.Fprintf(stdout, "recipients: %s\n", strings.Join(recipients, ", "))
	for _, name := range tables {
		_, _ = fmt.Fprintf(stdout, "%s\t%d\n", name, counts[name])
	}
	if inbox := opened.Mirror.Inbox; inbox != nil {
		_, _ = fmt.Fprintf(stdout, "inbox\taccepts %s, %d result(s)\n", strings.Join(inbox.Accepts, ","), len(inbox.Outcomes))
		for _, outcome := range inbox.Outcomes {
			reason, transaction := "-", "-"
			if outcome.Reason != nil {
				reason = *outcome.Reason
			}
			if outcome.TransactionID != nil {
				transaction = *outcome.TransactionID
			}
			_, _ = fmt.Fprintf(stdout, "result\t%s\t%s\t%s\t%s\n", outcome.ItemID, outcome.Outcome, reason, transaction)
		}
	}

	return nil
}

func flagGiven(flags *flag.FlagSet, name string) bool {
	given := false
	flags.Visit(func(f *flag.Flag) {
		if f.Name == name {
			given = true
		}
	})

	return given
}

func vectorPhoneKey() []byte {
	private, err := ecdh.P256().NewPrivateKey(phonesim.VectorScalar("phone signing"))
	if err != nil {
		panic(err)
	}

	return private.PublicKey().Bytes()
}
