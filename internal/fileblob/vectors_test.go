package fileblob_test

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
)

// This test reads spec/vectors/file-v1.json on its own. It does not call the generator.

type vectorFile struct {
	InstallationID string `json:"installation_id"`
	Limits         struct {
		MaxSize int `json:"max_size"`
		MinBody int `json:"min_body"`
		MaxBody int `json:"max_body"`
	} `json:"limits"`
	Bodies []struct {
		Name          string  `json:"name"`
		ItemID        string  `json:"item_id"`
		MediaType     string  `json:"media_type"`
		Size          int64   `json:"size"`
		PlaintextHex  string  `json:"plaintext_hex"`
		KeyHex        string  `json:"key_hex"`
		NonceHex      string  `json:"nonce_hex"`
		AADHex        string  `json:"aad_hex"`
		CiphertextHex string  `json:"ciphertext_hex"`
		BodyHex       string  `json:"body_hex"`
		BodySHA256Hex string  `json:"body_sha256_hex"`
		Proposal      string  `json:"proposal"`
		CSVReading    string  `json:"csv_reading"`
		CSVText       *string `json:"csv_text"`
	} `json:"bodies"`
	Rejections []struct {
		Name     string `json:"name"`
		ItemID   string `json:"item_id"`
		Proposal string `json:"proposal"`
		Found    bool   `json:"found"`
		BodyHex  string `json:"body_hex"`
		Expect   struct {
			Step   int    `json:"step"`
			Check  string `json:"check"`
			Reason string `json:"reason"`
		} `json:"expect"`
	} `json:"body_rejections"`
}

func load(t *testing.T) vectorFile {
	t.Helper()
	b, err := os.ReadFile("../../spec/vectors/file-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var f vectorFile
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}

	return f
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}

	return b
}

func decode(t *testing.T, text string) *proposal.File {
	t.Helper()
	d, err := proposal.DecodeProposal([]byte(text))
	if err != nil || d.File == nil {
		t.Fatalf("the proposal does not decode: %v", err)
	}

	return d.File
}

func TestLimitsEqualTheVectors(t *testing.T) {
	f := load(t)
	if f.Limits.MaxSize != fileblob.MaxSize || f.Limits.MinBody != fileblob.MinBodySize || f.Limits.MaxBody != fileblob.MaxBodySize {
		t.Errorf("limits %+v", f.Limits)
	}
}

func TestBodyVectors(t *testing.T) {
	f := load(t)
	readings := map[string]int{}
	for _, c := range f.Bodies {
		t.Run(c.Name, func(t *testing.T) {
			plaintext := unhex(t, c.PlaintextHex)
			s, err := fileblob.SealFixed(plaintext, unhex(t, c.KeyHex), unhex(t, c.NonceHex), c.MediaType, c.ItemID, f.InstallationID)
			if err != nil {
				t.Fatal(err)
			}
			body := unhex(t, c.BodyHex)
			if !bytes.Equal(s.Body, body) || !bytes.Equal(s.Body[len(fileblob.Magic):], unhex(t, c.CiphertextHex)) {
				t.Error("sealing does not give body_hex")
			}
			if !bytes.Equal(s.Params.BodySHA256, unhex(t, c.BodySHA256Hex)) || s.Params.Size != c.Size {
				t.Error("body_sha256 or size differs")
			}
			if aad, err := fileblob.AAD(c.ItemID, f.InstallationID); err != nil || !bytes.Equal(aad, unhex(t, c.AADHex)) {
				t.Errorf("AAD %x, %v", aad, err)
			}
			file := decode(t, c.Proposal)
			if file.MediaType != c.MediaType || !bytes.Equal(file.Key, unhex(t, c.KeyHex)) || !bytes.Equal(file.Nonce, unhex(t, c.NonceHex)) {
				t.Error("the proposal does not carry the body's members")
			}
			got, err := fileblob.Open(body, true, file.Params(), c.ItemID, f.InstallationID)
			if err != nil || !bytes.Equal(got, plaintext) {
				t.Fatalf("Open = %v", err)
			}
			if c.MediaType != fileblob.MediaCSV {
				return
			}
			text, reading := fileblob.CSVText(got)
			readings[reading]++
			if reading != c.CSVReading {
				t.Errorf("reading %s, vector says %s", reading, c.CSVReading)
			}
			if c.CSVText != nil && text != *c.CSVText {
				t.Errorf("text %q, vector says %q", text, *c.CSVText)
			}
		})
	}
	if readings[fileblob.ReadingUTF8] < 2 || readings[fileblob.ReadingLatin1] < 1 {
		t.Errorf("CSV readings %v", readings)
	}
}

func TestBodyRejectionVectors(t *testing.T) {
	f := load(t)
	steps := map[int]int{}
	for _, c := range f.Rejections {
		t.Run(c.Name, func(t *testing.T) {
			var body []byte
			if c.Found {
				body = unhex(t, c.BodyHex)
			}
			_, err := fileblob.Open(body, c.Found, decode(t, c.Proposal).Params(), c.ItemID, f.InstallationID)
			if fileblob.StepOf(err) != c.Expect.Step || fileblob.ReasonOf(err) != c.Expect.Reason {
				t.Fatalf("%v; want check %d (%s), %s", err, c.Expect.Step, c.Expect.Check, c.Expect.Reason)
			}
			steps[c.Expect.Step]++
		})
	}
	for step := fileblob.StepPresent; step <= fileblob.StepContent; step++ {
		if steps[step] == 0 {
			t.Errorf("no rejection for check %d", step)
		}
	}
}
