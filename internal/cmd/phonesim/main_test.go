package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

func TestContentOf(t *testing.T) {
	vector, _ := os.ReadFile("../../../spec/vectors/mirror-1.1.json")
	content, minor, err := contentOf(vector)
	if err != nil || minor != 1 || !bytes.HasPrefix(bytes.TrimSpace(content), []byte("{")) || bytes.Contains(content[:200], []byte("row_counts")) {
		t.Fatalf("vector 1.1: minor %d, %v, %.80s", minor, err, content)
	}
	var inner struct {
		Tables map[string]json.RawMessage `json:"tables"`
	}
	if err := json.Unmarshal(content, &inner); err != nil || inner.Tables["receipts"] == nil {
		t.Fatalf("vector content: %v", err)
	}
	vector10, _ := os.ReadFile("../../../spec/vectors/mirror-1.0.json")
	if _, minor, err := contentOf(vector10); err != nil || minor != 0 {
		t.Fatalf("vector 1.0: minor %d, %v", minor, err)
	}
	if raw, minor, err := contentOf(content); err != nil || minor != 1 || !bytes.Equal(raw, content) {
		t.Fatalf("raw 1.1: minor %d, %v", minor, err)
	}
	for raw, want := range map[string]int{
		`{"tables":{"payees":[]}}`:                                             0,
		`{"tables":{"payees":[],"receipts":[]},"inbox":{}}`:                    2,
		`{"tables":{"transaction_review_reasons":[]},"inbox":{}}`:              3,
		`{"tables":{"transaction_reporting_dates":[]},"inbox":{}}`:             4,
		`{"tables":{"products":[],"product_texts":[],"payees":[]},"inbox":{}}`: 5,
	} {
		if _, minor, err := contentOf([]byte(raw)); err != nil || minor != want {
			t.Fatalf("raw %s: minor %d, want %d, %v", raw, minor, want, err)
		}
	}
	for _, bad := range []string{`[]`, `nope`, `{"content":{}}`} {
		if _, _, err := contentOf([]byte(bad)); err == nil {
			t.Errorf("contentOf(%q) succeeded", bad)
		}
	}
}

func TestUsageAndErrors(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), nil, &stdout, &stderr); code != 2 || !strings.Contains(stderr.String(), "TEST ONLY") {
		t.Fatalf("no arguments: %d %q", code, stderr.String())
	}
	if code := run(context.Background(), []string{"bogus"}, &stdout, &stderr); code != 2 {
		t.Fatalf("bogus: %d", code)
	}
	stderr.Reset()
	if code := run(context.Background(), []string{"devices"}, &stdout, &stderr); code != 1 || !strings.Contains(stderr.String(), "--state") {
		t.Fatalf("devices without state: %d %q", code, stderr.String())
	}
}

// TestOpenAVectorEnvelopeWithoutAServer decrypts an envelope of spec/vectors/envelope-v1.json with
// the default pins and a vector browser key, as M25 will on Swift-made envelopes.
func TestOpenAVectorEnvelopeWithoutAServer(t *testing.T) {
	data, err := os.ReadFile("../../../spec/vectors/envelope-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name        string `json:"name"`
			EnvelopeHex string `json:"envelope_hex"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	var envelope []byte
	for _, c := range vectors.Cases {
		if c.Name == "valid-1.1-two-recipients" {
			if envelope, err = hex.DecodeString(c.EnvelopeHex); err != nil {
				t.Fatal(err)
			}
		}
	}
	file := filepath.Join(t.TempDir(), "envelope.bin")
	if err := os.WriteFile(file, envelope, 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), []string{"open", "--browser", "A", file}, &stdout, &stderr); code != 0 {
		t.Fatalf("open A: %d %s", code, stderr.String())
	}
	for _, want := range []string{"ok: version 2, schema minor 1", "transactions\t215", "receipts\t1", "11111111-2222-4333-8444-5555555555aa"} {
		if !strings.Contains(stdout.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, stdout.String())
		}
	}
	stdout.Reset()
	if code := run(context.Background(), []string{"open", "--browser", "B", "--device-id", "11111111-2222-4333-8444-5555555555ab", file}, &stdout, &stderr); code != 0 {
		t.Fatalf("open B: %d %s", code, stderr.String())
	}
	// C is not a recipient; a wrong pin is refused with the spec code.
	stderr.Reset()
	if code := run(context.Background(), []string{"open", "--browser", "C", file}, &stdout, &stderr); code != 1 || !strings.Contains(stderr.String(), "recipient.missing") {
		t.Fatalf("open C: %d %s", code, stderr.String())
	}
	stderr.Reset()
	if code := run(context.Background(), []string{"open", "--installation", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef", file}, &stdout, &stderr); code != 1 || !strings.Contains(stderr.String(), "header.wrong_installation") {
		t.Fatalf("wrong installation: %d %s", code, stderr.String())
	}
}

// command runs a built binary and returns its stdout.
func command(t *testing.T, binary string, arguments ...string) (string, string, error) {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), binary, arguments...) //nolint:gosec // a binary the test built
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()

	return stdout.String(), stderr.String(), err
}

func build(t *testing.T, directory, pkg string) string {
	t.Helper()
	binary := filepath.Join(directory, filepath.Base(pkg))
	if output, err := exec.CommandContext(t.Context(), "go", "build", "-o", binary, pkg).CombinedOutput(); err != nil { //nolint:gosec // fixed package paths
		t.Fatalf("build %s: %v\n%s", pkg, err, output)
	}

	return binary
}

// TestAgainstARealServe drives built binaries: lnweb serve, then phonesim claim from the printed
// setup address, pair, publish, devices and open.
func TestAgainstARealServe(t *testing.T) {
	bin := t.TempDir()
	lnweb := build(t, bin, "github.com/ierdnaikme/ledgernode-website/cmd/lnweb")
	phonesimBin := build(t, bin, "github.com/ierdnaikme/ledgernode-website/internal/cmd/phonesim")

	serve := exec.CommandContext(t.Context(), lnweb, "serve", "--data-dir", t.TempDir(), "--listen", "127.0.0.1:0") //nolint:gosec // built above
	pipe, err := serve.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := serve.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = serve.Process.Kill(); _ = serve.Wait() })
	scanner := bufio.NewScanner(pipe)
	var listening, setupLine string
	for scanner.Scan() {
		line := scanner.Text()
		if rest, ok := strings.CutPrefix(line, "listening on "); ok {
			listening = rest
		}
		if strings.HasPrefix(line, "setup address: ") {
			setupLine = line

			break
		}
	}
	if listening == "" || setupLine == "" {
		t.Fatal("serve printed no setup address")
	}
	address := strings.TrimPrefix(setupLine, "setup address: ")
	origin, token, _ := strings.Cut(address, "/#setup=")

	// The claim QR text, built the way the browser would.
	qrFile := filepath.Join(t.TempDir(), "claim.txt")
	if err := os.WriteFile(qrFile, webpair.ClaimQR{Origin: origin, SetupToken: token}.Encode(), 0o600); err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(t.TempDir(), "phone.json")
	out, errText, err := command(t, phonesimBin, "claim", "--state", state, "@"+qrFile)
	if err != nil || !strings.Contains(out, "claimed installation") {
		t.Fatalf("claim: %v %s %s", err, out, errText)
	}
	info, err := os.Stat(state)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("state file: %v %v", info, err)
	}
	stateText, _ := os.ReadFile(state) //nolint:gosec // a temp path
	if !strings.Contains(string(stateText), "TEST ONLY") {
		t.Error("the state file carries no TEST ONLY note")
	}
	if out, _, _ := command(t, phonesimBin, "devices", "--state", state); !strings.Contains(out, "no browsers") {
		t.Fatalf("devices = %q", out)
	}
	// Publishing with no browser fails and says why.
	if _, errText, err := command(t, phonesimBin, "publish", "--state", state, "../../../spec/vectors/mirror-1.1.json"); err == nil || !strings.Contains(errText, "no active browser") {
		t.Fatalf("publish without browsers: %v %s", err, errText)
	}

	// The test is the browser: vector key A, a start call, and the pairing QR in a file.
	recipient, err := ecdh.P256().NewPrivateKey(phonesim.VectorScalar("browser A recipient"))
	if err != nil {
		t.Fatal(err)
	}
	signing, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	signingPublic, _ := signing.PublicKey.Bytes()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	start := webpair.PairStartRequest{
		BrowserLabel: "Safari on Mac", BrowserRecipientPublicKey: specenc.EncodeB64(recipient.PublicKey().Bytes()),
		BrowserSigningPublicKey: specenc.EncodeB64(signingPublic),
	}
	request, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+"/v1/pair/start", bytes.NewReader(start.Encode()))
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	var started struct {
		DeviceID  string `json:"browser_device_id"`
		PairingID string `json:"pairing_id"`
		Token     string `json:"token"`
	}
	if response.StatusCode != 200 || json.Unmarshal(body, &started) != nil {
		t.Fatalf("start = %d %s", response.StatusCode, body)
	}
	pairingQR := webpair.PairingQR{
		BrowserDeviceID: started.DeviceID, BrowserLabel: start.BrowserLabel, BrowserRecipientPublicKey: start.BrowserRecipientPublicKey,
		BrowserSigningPublicKey: start.BrowserSigningPublicKey, Origin: origin, PairingID: started.PairingID,
		PairingSecret: specenc.EncodeB64(secret),
	}
	pairFile := filepath.Join(t.TempDir(), "pair.txt")
	if err := os.WriteFile(pairFile, pairingQR.Encode(), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, errText, err := command(t, phonesimBin, "pair", "--state", state, "@"+pairFile); err != nil || !strings.Contains(out, "pairing completed") {
		t.Fatalf("pair: %v %s %s", err, out, errText)
	}
	if out, _, _ := command(t, phonesimBin, "devices", "--state", state); !strings.Contains(out, started.DeviceID+"\tactive\tSafari on Mac") {
		t.Fatalf("devices = %q", out)
	}

	envelope := filepath.Join(t.TempDir(), "envelope.bin")
	out, errText, err = command(t, phonesimBin, "publish", "--state", state, "--out", envelope, "../../../spec/vectors/mirror-1.1.json")
	if err != nil || !strings.Contains(out, "published version 1") {
		t.Fatalf("publish: %v %s %s", err, out, errText)
	}
	out, errText, err = command(t, phonesimBin, "publish", "--state", state, "../../../spec/vectors/mirror-1.1.json")
	if err != nil || !strings.Contains(out, "published version 2") {
		t.Fatalf("second publish: %v %s %s", err, out, errText)
	}
	// The inbox: the browser posts an expense, the phone lists it, decides it and acknowledges it, and
	// the next snapshot carries the result and the row.
	phoneState := loadedState(t, state)
	phoneKey, _ := specenc.DecodeB64(phoneInboxKey(t, phoneState), 65)
	const itemID = "00000000-0000-4000-8000-0000000000aa"
	plaintext := `{"kind":"transaction.create","transaction":{"account_id":"2C2DEB60-E7D6-463C-B86F-BA9013B566A2","amount_minor":1250,` +
		`"category_id":"6DDA1338-3695-4A38-AEDB-689CDB2FD6A9","currency":"EUR","note":null,"payee_id":null,"payee_name":"Corner Cafe",` +
		`"split_legs":[],"tag_ids":[],"to_account_id":null,"to_amount_minor":null,"to_currency":null,"transaction_date":"2026-11-09","type":"expense"},"v":1}`
	item, err := inboxenv.Seal(inboxenv.SealInput{
		InstallationID: phoneState.InstallationID, ItemID: itemID, BrowserDeviceID: started.DeviceID,
		CreatedAtMs: 1790000000000, PhoneInboxPublicKey: phoneKey, Proposal: []byte(plaintext),
	}, signing)
	if err != nil {
		t.Fatal(err)
	}
	post, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, origin+"/v1/inbox", bytes.NewReader(item))
	post.Header.Set("Content-Type", "application/octet-stream")
	post.Header.Set("Authorization", "Bearer "+started.Token)
	posted, err := http.DefaultClient.Do(post)
	if err != nil {
		t.Fatal(err)
	}
	_ = posted.Body.Close()
	if posted.StatusCode != 200 {
		t.Fatalf("POST /v1/inbox = %d", posted.StatusCode)
	}
	if out, errText, err := command(t, phonesimBin, "inbox", "--state", state); err != nil || !strings.Contains(out, itemID+"\t"+started.DeviceID+"\tok\t"+plaintext) {
		t.Fatalf("inbox: %v %s %s", err, out, errText)
	}
	if _, errText, err := command(t, phonesimBin, "decide", "--state", state, "--applied", "bad", "../../../spec/vectors/mirror-1.1.json"); err == nil || !strings.Contains(errText, "not an item ID") {
		t.Fatalf("decide with a bad ID: %v %s", err, errText)
	}
	decided := filepath.Join(t.TempDir(), "decided.bin")
	out, errText, err = command(t, phonesimBin, "decide", "--state", state, "--applied", itemID, "--ack", "--out", decided, "../../../spec/vectors/mirror-1.1.json")
	if err != nil || !strings.Contains(out, "published version 3 ") || !strings.Contains(out, "1 applied, 0 declined, 0 invalid") || !strings.Contains(out, "acknowledged 1 item(s)") {
		t.Fatalf("decide: %v %s %s", err, out, errText)
	}
	if out, _, _ := command(t, phonesimBin, "inbox", "--state", state); !strings.Contains(out, "no waiting items") {
		t.Fatalf("inbox after the acknowledgement: %q", out)
	}
	// A second run from the same base keeps the earlier decision (the state file holds it).
	out, errText, err = command(t, phonesimBin, "publish", "--state", state, "--inbox", "../../../spec/vectors/mirror-1.1.json")
	if err != nil || !strings.Contains(out, "published version 4 (") || !strings.Contains(out, "schema minor 3") {
		t.Fatalf("publish --inbox: %v %s %s", err, out, errText)
	}
	// --phase2 keeps publishing 1.2, for a browser in front of a Phase 2 phone.
	out, errText, err = command(t, phonesimBin, "publish", "--state", state, "--inbox", "--phase2", "../../../spec/vectors/mirror-1.1.json")
	if err != nil || !strings.Contains(out, "published version 5 (") || !strings.Contains(out, "schema minor 2") {
		t.Fatalf("publish --inbox --phase2: %v %s %s", err, out, errText)
	}
	// open reads the pins from the state file and needs no server.
	_ = serve.Process.Kill()
	_ = serve.Wait()
	out, errText, err = command(t, phonesimBin, "open", "--state", state, "--browser", "A", "--device-id", started.DeviceID, envelope)
	if err != nil || !strings.Contains(out, "ok: version 1, schema minor 1") || !strings.Contains(out, "transactions\t215") {
		t.Fatalf("open: %v %s %s", err, out, errText)
	}
	out, errText, err = command(t, phonesimBin, "open", "--state", state, "--browser", "A", "--device-id", started.DeviceID, decided)
	if err != nil || !strings.Contains(out, "schema minor 3") || !strings.Contains(out, "transactions\t216") ||
		!strings.Contains(out, "inbox\taccepts "+strings.Join(phonesim.AcceptedKinds, ",")+", 1 result(s)") ||
		!strings.Contains(out, "result\t"+itemID+"\tapplied\t-\t"+phonesim.TransactionID(itemID)) {
		t.Fatalf("open of the decided snapshot: %v %s %s", err, out, errText)
	}
}

func loadedState(t *testing.T, path string) phonesim.State {
	t.Helper()
	state, found, err := loadState(path)
	if err != nil || !found {
		t.Fatalf("state: %v", err)
	}

	return state
}

// phoneInboxKey is the phone's inbox public key (base64url), from its private scalar.
func phoneInboxKey(t *testing.T, state phonesim.State) string {
	t.Helper()
	phone, err := phonesim.FromState(state)
	if err != nil {
		t.Fatal(err)
	}

	return phone.InboxPublicKey()
}
