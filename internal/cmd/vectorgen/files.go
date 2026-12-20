package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"strconv"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/fileblob"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// The items of the file vectors.
var (
	itemFilePDF    = uid("file pdf")
	itemFileCSV    = uid("file csv utf-8")
	itemFileLatin1 = uid("file csv latin-1")
	itemFileLooks  = uid("file csv like a pdf")
	itemFileTiny   = uid("file csv one byte")
	itemFileOther  = uid("file another item")
)

// fileKey and fileNonce are the fixed key and nonce of a body, derived from its label like the keys.
func fileKey(label string) []byte   { return scalar("file key " + label) }
func fileNonce(label string) []byte { return scalar("file nonce " + label)[:fileblob.NonceSize] }

type fileBodyCase struct {
	Name          string  `json:"name"`
	Description   string  `json:"description"`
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
	CSVReading    string  `json:"csv_reading,omitempty"`
	CSVText       *string `json:"csv_text,omitempty"`

	plaintext []byte
	sealed    *fileblob.Sealed
}

type fileRejectExpect struct {
	Step   int    `json:"step"`
	Check  string `json:"check"`
	Reason string `json:"reason"`
}

type fileRejectionCase struct {
	Name        string           `json:"name"`
	Description string           `json:"description"`
	ItemID      string           `json:"item_id"`
	Proposal    string           `json:"proposal"`
	Found       bool             `json:"found"`
	BodyHex     string           `json:"body_hex"`
	Expect      fileRejectExpect `json:"expect"`

	body []byte
}

var fileCheckNames = map[int]string{
	fileblob.StepPresent: "present", fileblob.StepFraming: "framing", fileblob.StepHash: "hash",
	fileblob.StepOpen: "open", fileblob.StepLength: "length", fileblob.StepContent: "content",
}

// minimalPDF is a one-page blank PDF with a correct cross-reference table, so a real PDF reader
// opens it.
func minimalPDF() []byte {
	objects := []string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
	}
	var b bytes.Buffer
	b.WriteString("%PDF-1.7\n")
	offsets := make([]int, 0, len(objects))
	for i, o := range objects {
		offsets = append(offsets, b.Len())
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", i+1, o)
	}
	xref := b.Len()
	fmt.Fprintf(&b, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&b, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&b, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)

	return b.Bytes()
}

// latin1 encodes text whose characters are all at most U+00FF as ISO 8859-1.
func latin1(text string) []byte {
	out := make([]byte, 0, len(text))
	for _, r := range text {
		if r < 0 || r > 0xFF {
			panic("latin1: " + string(r))
		}
		out = append(out, byte(r)) //nolint:gosec // checked above: 0 to 0xFF
	}

	return out
}

const (
	csvUTF8   = "\uFEFFDate,Amount,Payee\n2026-11-03,-12.50,Café Müller\n2026-11-04,-3.20,Brutăria Ștefan\n"
	csvLatin1 = "Datum;Betrag;Empfänger\r\n03.11.2026;-12,50;Café Müller\r\n04.11.2026;-3,20;Bäckerei\r\n"
)

func fileProposal(name string, p fileblob.Params) string {
	return string(proposal.MarshalFile(proposal.File{
		BodySHA256: p.BodySHA256, Key: p.Key, MediaType: p.MediaType, Name: name, Nonce: p.Nonce, Size: p.Size,
	}))
}

func sealBody(name, desc, label, itemID, mediaType, fileName string, plaintext []byte) (*fileBodyCase, error) {
	key, nonce := fileKey(label), fileNonce(label)
	s, err := fileblob.SealFixed(plaintext, key, nonce, mediaType, itemID, installationID)
	if err != nil {
		return nil, err
	}
	aad, err := fileblob.AAD(itemID, installationID)
	if err != nil {
		return nil, err
	}
	c := &fileBodyCase{
		Name: name, Description: desc, ItemID: itemID, MediaType: mediaType, Size: s.Params.Size,
		PlaintextHex: hexOf(plaintext), KeyHex: hexOf(key), NonceHex: hexOf(nonce), AADHex: hexOf(aad),
		CiphertextHex: hexOf(s.Body[len(fileblob.Magic):]), BodyHex: hexOf(s.Body), BodySHA256Hex: hexOf(s.Params.BodySHA256),
		Proposal: fileProposal(fileName, s.Params), plaintext: plaintext, sealed: s,
	}
	if mediaType == fileblob.MediaCSV {
		text, reading := fileblob.CSVText(plaintext)
		c.CSVReading = reading
		if reading == fileblob.ReadingLatin1 {
			c.CSVText = &text
		}
	}

	return c, nil
}

func buildFileBodies() ([]*fileBodyCase, error) {
	specs := []struct {
		name, desc, label, itemID, mediaType, fileName string
		plaintext                                      []byte
	}{
		{"valid-pdf", "A one-page blank PDF with a correct cross-reference table.", "pdf", itemFilePDF, fileblob.MediaPDF, "statement-2026-10.pdf", minimalPDF()},
		{"valid-csv-utf-8-with-bom", "A UTF-8 CSV file with a byte order mark, read as UTF-8. The BOM is part of the file's bytes; dropping it is the CSV import's business.", "csv utf-8", itemFileCSV, fileblob.MediaCSV, "bank-2026-10.csv", []byte(csvUTF8)},
		{"valid-csv-latin-1", "An ISO 8859-1 CSV file: not well-formed UTF-8, so the phone reads it as Latin-1 (inbox.md 7.3, check 6). csv_text is the text that reading gives.", "csv latin-1", itemFileLatin1, fileblob.MediaCSV, "Umsätze 2026-10.csv", latin1(csvLatin1)},
		{"valid-csv-whose-bytes-start-like-a-pdf", "A text/csv file that starts with %PDF-: a CSV has no content check, so it opens.", "csv like a pdf", itemFileLooks, fileblob.MediaCSV, "notes.txt", []byte("%PDF- is only text in a CSV file\n")},
		{"valid-one-byte-csv", "The smallest file, one byte: the body is 25 bytes.", "csv one byte", itemFileTiny, fileblob.MediaCSV, "a.csv", []byte("x")},
	}
	out := make([]*fileBodyCase, 0, len(specs))
	for _, s := range specs {
		c, err := sealBody(s.name, s.desc, s.label, s.itemID, s.mediaType, s.fileName, s.plaintext)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", s.name, err)
		}
		out = append(out, c)
	}

	return out, nil
}

func flipByte(b []byte, i int) []byte {
	out := bytes.Clone(b)
	out[i] ^= 0x01

	return out
}

func withHash(p fileblob.Params, body []byte) fileblob.Params {
	sum := sha256.Sum256(body)
	p.BodySHA256 = sum[:]

	return p
}

func buildFileRejections(bodies []*fileBodyCase) ([]*fileRejectionCase, error) {
	pdf, csv := bodies[0], bodies[1]
	const pdfName = "statement-2026-10.pdf"
	base := pdf.sealed.Params
	var out []*fileRejectionCase
	add := func(name, desc string, p fileblob.Params, found bool, body []byte, step int) {
		reason := fileblob.ReasonInvalid
		if step == fileblob.StepPresent {
			reason = fileblob.ReasonMissing
		}
		out = append(out, &fileRejectionCase{
			Name: name, Description: desc, ItemID: itemFilePDF, Proposal: fileProposal(pdfName, p), Found: found,
			BodyHex: hexOf(body), Expect: fileRejectExpect{Step: step, Check: fileCheckNames[step], Reason: reason}, body: body,
		})
	}
	sealAs := func(plaintext []byte, mediaType, itemID, installation string) (*fileblob.Sealed, error) {
		return fileblob.SealFixed(plaintext, fileKey("pdf"), fileNonce("pdf"), mediaType, itemID, installation)
	}
	body := pdf.sealed.Body

	add("present-no-body", "The server answered 404: there is no body.", base, false, nil, fileblob.StepPresent)
	add("framing-empty-body", "A body of 0 bytes.", base, true, []byte{}, fileblob.StepFraming)
	add("framing-wrong-magic", "The body starts with LNWEBFV2.", base, true, append([]byte("LNWEBFV2"), body[8:]...), fileblob.StepFraming)
	add("framing-below-the-minimum", "The first 24 bytes of the body: shorter than the 25 bytes of a one-byte file.", base, true, body[:24], fileblob.StepFraming)
	add("hash-truncated-by-one-byte", "The body without its last byte: long enough, so the hash catches it.", base, true, body[:len(body)-1], fileblob.StepHash)
	add("hash-changed-byte", "One ciphertext byte changed.", base, true, flipByte(body, len(fileblob.Magic)+3), fileblob.StepHash)
	add("hash-another-items-body", "The body of another item (the UTF-8 CSV) served for this one.", base, true, csv.sealed.Body, fileblob.StepHash)
	other, err := sealAs(pdf.plaintext, fileblob.MediaPDF, itemFileOther, installationID)
	if err != nil {
		return nil, err
	}
	add("open-sealed-for-another-item", "The same file, key and nonce sealed for another item ID, with body_sha256 over that body: the AAD differs.", other.Params, true, other.Body, fileblob.StepOpen)
	elsewhere, err := sealAs(pdf.plaintext, fileblob.MediaPDF, itemFilePDF, wrongID)
	if err != nil {
		return nil, err
	}
	add("open-sealed-for-another-installation", "Sealed for this item ID under another installation ID, with body_sha256 over that body.", elsewhere.Params, true, elsewhere.Body, fileblob.StepOpen)
	wrongKey := base
	wrongKey.Key = fileKey("another key")
	add("open-wrong-key", "The proposal carries another key.", wrongKey, true, body, fileblob.StepOpen)
	wrongNonce := base
	wrongNonce.Nonce = fileNonce("another nonce")
	add("open-wrong-nonce", "The proposal carries another nonce.", wrongNonce, true, body, fileblob.StepOpen)
	tagged := flipByte(body, len(body)-1)
	add("open-changed-tag-with-a-matching-hash", "The last tag byte changed, and body_sha256 recomputed over the changed body.", withHash(base, tagged), true, tagged, fileblob.StepOpen)
	longer := base
	longer.Size++
	add("length-size-one-more", "The proposal's size is one more than the file: hash and AEAD are right, so check 5 catches it.", longer, true, body, fileblob.StepLength)
	shorter := base
	shorter.Size--
	add("length-size-one-less", "The proposal's size is one less than the file.", shorter, true, body, fileblob.StepLength)
	for _, c := range []struct {
		name, desc string
		plaintext  []byte
	}{
		{"content-pdx", "A PDF whose file starts with %PDX-.", bytes.Replace(pdf.plaintext, []byte("%PDF-"), []byte("%PDX-"), 1)},
		{"content-pdf-after-a-leading-newline", "A PDF whose %PDF- comes after one newline: it must be at offset 0.", append([]byte("\n"), pdf.plaintext...)},
		{"content-csv-text-as-pdf", "CSV text sent as application/pdf.", csv.plaintext},
	} {
		s, err := sealAs(c.plaintext, fileblob.MediaPDF, itemFilePDF, installationID)
		if err != nil {
			return nil, err
		}
		add(c.name, c.desc, s.Params, true, s.Body, fileblob.StepContent)
	}

	return out, nil
}

// buildFileProposals writes the file.import cases in the format of proposal-changes-v1.json.
func buildFileProposals(bodies []*fileBodyCase) []changeCase {
	var cases []changeCase
	canonical, notCanonical := true, false
	valid := func(name, desc, input string, isCanonical *bool) {
		cases = append(cases, changeCase{name, desc, input, changeExpect{OK: true, Kind: proposal.KindFile, Canonical: isCanonical}})
	}
	reject := func(name, desc, input, reason string) {
		cases = append(cases, changeCase{name, desc, input, changeExpect{Reason: reason, Code: proposal.Code(reason)}})
	}
	base := bodies[0].sealed.Params
	named := func(name string) string { return fileProposal(name, base) }
	good := bodies[0].Proposal
	sized := func(size string) string {
		return strings.Replace(good, `"size":`+strconv.FormatInt(base.Size, 10), `"size":`+size, 1)
	}
	member := func(name, value string) string { // replaces the value of a string member of file
		old := `"` + name + `":"`
		start := strings.Index(good, old) + len(old)
		end := start + strings.Index(good[start:], `"`)

		return good[:start-1] + value + good[end+1:]
	}
	key := specenc.EncodeB64(base.Key)

	valid("valid-pdf", "The proposal of the valid-pdf body.", good, &canonical)
	valid("valid-csv", "The proposal of the valid-csv-utf-8-with-bom body.", bodies[1].Proposal, &canonical)
	valid("valid-latin-1-csv-with-a-non-ascii-name", "The proposal of the valid-csv-latin-1 body: its name is NFC text.", bodies[2].Proposal, &canonical)
	valid("valid-name-255-scalars", "A name of 255 Unicode scalar values (251 precomposed e-acute, then .pdf): the limit counts scalars, not bytes.", named(strings.Repeat("é", 251)+".pdf"), &canonical)
	valid("valid-name-with-a-path", "A name that looks like a path: the phone shows it and never uses it as one.", named("../Statements/2026-10.pdf"), &canonical)
	valid("valid-name-with-an-emoji", "A name with a character outside the BMP.", named("\U0001F4C4 statement.pdf"), &canonical)
	valid("valid-size-16-mib", "size 16,777,216, the largest.", sized("16777216"), &canonical)
	valid("valid-members-in-another-order", "The same proposal with members in another order and whitespace: valid, and not canonical.",
		`{ "v": 1, "kind": "file.import", "file": {"size": `+strconv.FormatInt(base.Size, 10)+`, "nonce": "`+specenc.EncodeB64(base.Nonce)+`", "name": "statement-2026-10.pdf", "media_type": "application/pdf", "key": "`+key+`", "body_sha256": "`+specenc.EncodeB64(base.BodySHA256)+`"} }`, &notCanonical)

	// malformed: the shape.
	reject("malformed-extra-top-member", "An extra top-level member.", strings.TrimSuffix(good, "}")+`,"x":1}`, "malformed")
	reject("malformed-missing-file", "No file member.", `{"kind":"file.import","v":1}`, "malformed")
	reject("malformed-with-the-phase-2-shape", "kind, transaction and v: not the shape of file.import v1.", `{"kind":"file.import","transaction":{},"v":1}`, "malformed")
	reject("malformed-file-not-an-object", "file is an array.", `{"file":[],"kind":"file.import","v":1}`, "malformed")
	reject("malformed-file-extra-member", "file has a seventh member.", strings.Replace(good, `"size":`, `"path":"/tmp","size":`, 1), "malformed")
	reject("malformed-file-missing-member", "file has no nonce.", strings.Replace(good, `"nonce":"`+specenc.EncodeB64(base.Nonce)+`",`, "", 1), "malformed")
	reject("malformed-duplicate-member-in-file", "size twice.", strings.Replace(good, `"size":`, `"size":1,"size":`, 1), "malformed")
	reject("malformed-surrogate-in-name", "An unpaired surrogate escape in name.", member("name", `"a`+backslash+`ud800.pdf"`), "malformed")
	reject("malformed-name-null", "name is null.", member("name", `null`), "malformed")
	// malformed: the values.
	reject("malformed-size-zero", "size 0.", sized("0"), "malformed")
	reject("malformed-size-over-16-mib", "size 16,777,217.", sized("16777217"), "malformed")
	reject("malformed-size-negative", "size -1.", sized("-1"), "malformed")
	reject("malformed-size-fraction", "size 1.5.", sized("1.5"), "malformed")
	reject("malformed-size-string", "size as a string.", sized(`"312"`), "malformed")
	reject("malformed-media-type-text-plain", "media_type text/plain.", member("media_type", `"text/plain"`), "malformed")
	reject("malformed-media-type-upper-case", "media_type Application/PDF.", member("media_type", `"Application/PDF"`), "malformed")
	reject("malformed-media-type-empty", "media_type empty.", member("media_type", `""`), "malformed")
	reject("malformed-key-31-bytes", "A key of 31 bytes.", member("key", `"`+specenc.EncodeB64(base.Key[:31])+`"`), "malformed")
	reject("malformed-key-padded", "The key with base64 padding.", member("key", `"`+key+`="`), "malformed")
	reject("malformed-key-standard-alphabet", "The key in the standard base64 alphabet.", member("key", `"+`+key[1:]+`"`), "malformed")
	reject("malformed-nonce-16-bytes", "A nonce of 16 bytes.", member("nonce", `"`+specenc.EncodeB64(fileKey("pdf")[:16])+`"`), "malformed")
	sha := specenc.EncodeB64(base.BodySHA256)
	reject("malformed-body-sha256-trailing-bits", "body_sha256 whose last character leaves non-zero trailing bits.", member("body_sha256", `"`+sha[:42]+trailingBitsChar(sha[42])+`"`), "malformed")

	// text_invalid: the name.
	reject("text-name-256-scalars", "A name of 256 Unicode scalar values.", named(strings.Repeat("é", 252)+".pdf"), "text_invalid")
	reject("text-name-nfd", "A name in NFD.", member("name", `"Cafe`+backslash+`u0301.csv"`), "text_invalid")
	reject("text-name-empty", "An empty name.", named(""), "text_invalid")
	reject("text-name-blank", "A name of spaces.", named("   "), "text_invalid")
	reject("text-name-newline", "A newline in the name.", named("a\nb.pdf"), "text_invalid")
	reject("text-name-bidi-override", "A right-to-left override, which would make a name that ends in fdp.exe show as one that ends in exe.pdf.", named("statement\u202Efdp.exe"), "text_invalid")
	reject("text-name-c1-control", "A C1 control in the name.", named("a\u0085b.pdf"), "text_invalid")

	// unsupported (inbox.md 7.1).
	reject("unsupported-file-import-v2", "file.import at v 2 with a v1 body.", strings.Replace(good, `"v":1`, `"v":2`, 1), "unsupported")
	reject("unsupported-file-import-v2-with-a-broken-body", "file.import at v 2: the body is not looked at.", `{"kind":"file.import","v":2}`, "unsupported")

	// Order (inbox.md 7.1).
	reject("order-malformed-before-text", "size 0 and an NFD name: malformed wins.", strings.Replace(member("name", `"Cafe`+backslash+`u0301.csv"`), `"size":`+strconv.FormatInt(base.Size, 10), `"size":0`, 1), "malformed")
	reject("order-unsupported-before-text", "v 2 and an NFD name: unsupported wins.", strings.Replace(member("name", `"Cafe`+backslash+`u0301.csv"`), `"v":1`, `"v":2`, 1), "unsupported")

	return cases
}

// trailingBitsChar returns the base64url character c with its lowest bit set. The last character
// of a 32-byte value carries two unused bits, which a canonical encoding leaves at zero.
func trailingBitsChar(c byte) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

	return string(alphabet[strings.IndexByte(alphabet, c)|1])
}

func buildFiles() (any, error) {
	bodies, err := buildFileBodies()
	if err != nil {
		return nil, err
	}
	rejections, err := buildFileRejections(bodies)
	if err != nil {
		return nil, err
	}
	proposals := buildFileProposals(bodies)
	if err := checkFiles(bodies, rejections, proposals); err != nil {
		return nil, err
	}

	return map[string]any{
		"description":     "File drop (Phase 3 Part B, inbox.md part 7). bodies are sealed files: AES-256-GCM with key_hex and nonce_hex, AAD aad_hex (LNWEB-FILE-AAD-v1 || item_id as 36 ASCII bytes || installation_id as 16 raw bytes), body = LNWEBFV1 || ciphertext_hex; body_sha256_hex is the SHA-256 of the whole body; proposal is the exact file.import plaintext that carries them. A reader seals plaintext_hex with the key and nonce and must get body_hex, and opens body_hex with the proposal. For text/csv, csv_reading is how the phone reads the file (utf-8 when well-formed, otherwise latin-1), and csv_text the text of a latin-1 reading. body_rejections each fail one check of inbox.md 7.3: open body_hex (found false means the server answered 404) for item_id with the proposal, and expect names the check (step 1 to 6), its name and the reason. proposal_cases are file.import cases in the format of proposal-changes-v1.json.",
		"installation_id": installationID,
		"limits": map[string]int{
			"max_size": fileblob.MaxSize, "overhead": fileblob.Overhead, "min_body": fileblob.MinBodySize, "max_body": fileblob.MaxBodySize,
			"max_name_scalars": proposal.MaxFileName,
		},
		"bodies":          bodies,
		"body_rejections": rejections,
		"proposal_cases":  proposals,
	}, nil
}

// checkFiles runs every case through the Go reference before the file is written.
func checkFiles(bodies []*fileBodyCase, rejections []*fileRejectionCase, proposals []changeCase) error {
	open := func(name, itemID, text string, found bool, body []byte) ([]byte, error) {
		d, err := proposal.DecodeProposal([]byte(text))
		if err != nil || d.File == nil {
			return nil, fmt.Errorf("%s: the proposal does not decode: %w", name, err)
		}

		return fileblob.Open(body, found, d.File.Params(), itemID, installationID)
	}
	for _, c := range bodies {
		plaintext, err := open(c.Name, c.ItemID, c.Proposal, true, c.sealed.Body)
		if err != nil || !bytes.Equal(plaintext, c.plaintext) {
			return fmt.Errorf("%s: does not open: %w", c.Name, err)
		}
	}
	for _, c := range rejections {
		_, err := open(c.Name, c.ItemID, c.Proposal, c.Found, c.body)
		if fileblob.StepOf(err) != c.Expect.Step || fileblob.ReasonOf(err) != c.Expect.Reason {
			return fmt.Errorf("%s: want check %d: %w", c.Name, c.Expect.Step, err)
		}
	}
	for _, c := range proposals {
		d, err := proposal.DecodeProposal([]byte(c.Input))
		if c.Expect.OK != (err == nil) || proposal.Reason(err) != c.Expect.Reason {
			return fmt.Errorf("%s: want ok=%v reason %q: %w", c.Name, c.Expect.OK, c.Expect.Reason, err)
		}
		if c.Expect.OK && (d.File == nil || (string(proposal.MarshalFile(*d.File)) == c.Input) != *c.Expect.Canonical) {
			return fmt.Errorf("%s: canonical form", c.Name)
		}
	}

	return nil
}
