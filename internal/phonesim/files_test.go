package phonesim_test

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/phonesim"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// Every body and every body rejection of file-v1.json through the simulator's opening path.
func TestFileVectorsThroughPhonesim(t *testing.T) {
	data, err := os.ReadFile("../../spec/vectors/file-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		InstallationID string `json:"installation_id"`
		Bodies         []struct {
			Name         string `json:"name"`
			ItemID       string `json:"item_id"`
			PlaintextHex string `json:"plaintext_hex"`
			BodyHex      string `json:"body_hex"`
			Proposal     string `json:"proposal"`
		} `json:"bodies"`
		Rejections []struct {
			Name     string `json:"name"`
			ItemID   string `json:"item_id"`
			Proposal string `json:"proposal"`
			BodyHex  string `json:"body_hex"`
			Found    bool   `json:"found"`
			Expect   struct {
				Step   int    `json:"step"`
				Reason string `json:"reason"`
			} `json:"expect"`
		} `json:"body_rejections"`
	}
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatal(err)
	}
	unhex := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}

		return b
	}
	for _, c := range f.Bodies {
		got, err := phonesim.OpenFile(unhex(c.BodyHex), true, []byte(c.Proposal), c.ItemID, f.InstallationID)
		if err != nil || !bytes.Equal(got, unhex(c.PlaintextHex)) {
			t.Errorf("%s: %v", c.Name, err)
		}
	}
	for _, c := range f.Rejections {
		_, err := phonesim.OpenFile(unhex(c.BodyHex), c.Found, []byte(c.Proposal), c.ItemID, f.InstallationID)
		if fileblob.StepOf(err) != c.Expect.Step || fileblob.ReasonOf(err) != c.Expect.Reason {
			t.Errorf("%s: %v, want check %d (%s)", c.Name, err, c.Expect.Step, c.Expect.Reason)
		}
	}
	if len(f.Bodies) < 5 || len(f.Rejections) < 15 {
		t.Errorf("%d bodies, %d rejections", len(f.Bodies), len(f.Rejections))
	}
}

// postFile seals plaintext for the item, uploads the body (unless body is given, which replaces the
// sealed one), and posts the file.import item. A nil upload skips the body.
func (b *inboxBrowser) postFile(t *testing.T, id string, plaintext []byte, mediaType string, upload func(sealed []byte) []byte) {
	t.Helper()
	sealed, err := fileblob.Seal(plaintext, mediaType, id, b.phone.State().InstallationID)
	if err != nil {
		t.Fatal(err)
	}
	if body := upload(sealed.Body); body != nil {
		if status, answer := b.send(t, "PUT", "/v1/inbox/"+id+"/file", body); status != 200 {
			t.Fatalf("PUT file = %d %s", status, answer)
		}
	}
	text := proposal.MarshalFile(proposal.File{
		BodySHA256: sealed.Params.BodySHA256, Key: sealed.Params.Key, MediaType: mediaType, Name: "statement.pdf",
		Nonce: sealed.Params.Nonce, Size: sealed.Params.Size,
	})
	phoneKey, _ := specenc.DecodeB64(b.phone.InboxPublicKey(), 65)
	item, err := inboxenv.Seal(inboxenv.SealInput{
		InstallationID: b.phone.State().InstallationID, ItemID: id, BrowserDeviceID: b.deviceID,
		CreatedAtMs: 1790000000000, PhoneInboxPublicKey: phoneKey, Proposal: text,
	}, b.signer)
	if err != nil {
		t.Fatal(err)
	}
	if status, answer := b.send(t, "POST", "/v1/inbox", item); status != 200 {
		t.Fatalf("POST /v1/inbox = %d %s", status, answer)
	}
}

func (b *inboxBrowser) send(t *testing.T, method, path string, body []byte) (int, string) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), method, b.server.URL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("Authorization", "Bearer "+b.token)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	var answer bytes.Buffer
	_, _ = answer.ReadFrom(response.Body)

	return response.StatusCode, answer.String()
}

const (
	itemFileGood    = "00000000-0000-4000-8000-0000000000f1"
	itemFileMissing = "00000000-0000-4000-8000-0000000000f2"
	itemFileSwapped = "00000000-0000-4000-8000-0000000000f3"
	itemFileDecline = "00000000-0000-4000-8000-0000000000f4"
)

func TestFileItemsEndToEnd(t *testing.T) {
	ctx := t.Context()
	s := newServer(t)
	now := time.Unix(1_790_000_000, 0)
	phone, err := phonesim.New(phonesim.WithClock(func() time.Time { return now }))
	if err != nil {
		t.Fatal(err)
	}
	if err := phone.Claim(ctx, s.claimQR(t)); err != nil {
		t.Fatal(err)
	}
	a := newInboxBrowser(t, s, phone, "A")
	content, counts := readVector(t, "mirror-1.1.json")
	pdf := []byte("%PDF-1.7\nstatement\n")
	keep := func(body []byte) []byte { return body }
	a.postFile(t, itemFileGood, pdf, fileblob.MediaPDF, keep)
	a.postFile(t, itemFileMissing, pdf, fileblob.MediaPDF, func([]byte) []byte { return nil })
	other, err := fileblob.Seal(pdf, fileblob.MediaPDF, itemFileSwapped, phone.State().InstallationID)
	if err != nil {
		t.Fatal(err)
	}
	a.postFile(t, itemFileSwapped, pdf, fileblob.MediaPDF, func([]byte) []byte { return other.Body }) // another seal of the same file
	a.postFile(t, itemFileDecline, []byte("a,b\n"), fileblob.MediaCSV, keep)

	items, err := phone.Inbox(ctx)
	if err != nil || len(items) != 4 {
		t.Fatalf("Inbox = %d items, %v", len(items), err)
	}
	byID := map[string]phonesim.InboxItem{}
	for _, item := range items {
		byID[item.ItemID] = item
		if item.Err != nil || item.Change == nil || item.Change.File == nil {
			t.Fatalf("item %s did not decode as a file: %v", item.ItemID, item.Err)
		}
	}
	if got := byID[itemFileGood]; !bytes.Equal(got.File, pdf) || got.FileErr != nil {
		t.Errorf("the good file: %q, %v", got.File, got.FileErr)
	}
	for id, want := range map[string]struct {
		step   int
		reason string
	}{itemFileMissing: {fileblob.StepPresent, fileblob.ReasonMissing}, itemFileSwapped: {fileblob.StepHash, fileblob.ReasonInvalid}} {
		got := byID[id]
		var rejection *fileblob.Rejection
		if got.File != nil || !errors.As(got.FileErr, &rejection) || rejection.Step != want.step || rejection.Reason != want.reason {
			t.Errorf("%s: %v, want check %d (%s)", id, got.FileErr, want.step, want.reason)
		}
	}

	// A file whose body failed a check cannot be applied.
	if _, _, err := phone.Decide(ctx, content, []phonesim.Result{{ItemID: itemFileMissing, Outcome: phonesim.OutcomeApplied}}); err == nil {
		t.Fatal("a missing file was applied")
	}
	now = now.Add(time.Minute)
	_, envelope, err := phone.Decide(ctx, content, []phonesim.Result{
		{ItemID: itemFileGood, Outcome: phonesim.OutcomeApplied},
		{ItemID: itemFileMissing, Outcome: phonesim.OutcomeInvalid, Reason: fileblob.ReasonMissing},
		{ItemID: itemFileSwapped, Outcome: phonesim.OutcomeInvalid, Reason: fileblob.ReasonInvalid},
		{ItemID: itemFileDecline, Outcome: phonesim.OutcomeDeclined},
	})
	if err != nil {
		t.Fatal(err)
	}
	opened, err := a.open(t, phone, envelope)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(opened.Mirror.Tables["transactions"]); got != counts["transactions"] {
		t.Errorf("an applied file added rows: %d transactions, want %d", got, counts["transactions"])
	}
	results := map[string]string{}
	for _, o := range opened.Mirror.Inbox.Outcomes {
		reason := ""
		if o.Reason != nil {
			reason = *o.Reason
		}
		results[o.ItemID] = o.Outcome + " " + reason
		if o.TransactionID != nil {
			t.Errorf("%s carries a transaction ID", o.ItemID)
		}
	}
	want := map[string]string{
		itemFileGood: "applied ", itemFileMissing: "invalid file_missing", itemFileSwapped: "invalid file_invalid", itemFileDecline: "declined ",
	}
	for id, outcome := range want {
		if results[id] != outcome {
			t.Errorf("%s: %q, want %q", id, results[id], outcome)
		}
	}

	// Acknowledging deletes the items and their bodies.
	for id := range want {
		if err := phone.Ack(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if contents, err := s.store.Contents(ctx); err != nil || contents.Items != 0 || contents.Files != 0 {
		t.Errorf("after the acknowledgements: %+v, %v", contents, err)
	}
}
