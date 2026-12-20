package main

import (
	"crypto/elliptic"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"sort"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
)

type pinsSpec struct {
	InstallationID        string `json:"installation_id"`
	PhoneSigningPublicKey string `json:"phone_signing_public_key"`
}

type identitySpec struct {
	BrowserKey string `json:"browser_key"`
	DeviceID   string `json:"device_id"`
}

type stateSpec struct {
	HighestVersion     int64  `json:"highest_version"`
	CachedEnvelopeCase string `json:"cached_envelope_case,omitempty"`
}

type readerSpec struct {
	Pins           pinsSpec     `json:"pins"`
	Identity       identitySpec `json:"identity"`
	State          stateSpec    `json:"state"`
	SupportedMinor int          `json:"supported_minor"`
}

type expectHeader struct {
	Version       int64    `json:"version"`
	SchemaMinor   int64    `json:"mirror_schema_minor"`
	CreatedAtMs   int64    `json:"created_at_ms"`
	ContentLength int64    `json:"content_length"`
	DeviceIDs     []string `json:"recipient_device_ids"`
}

type envExpect struct {
	OK        bool           `json:"ok"`
	Code      string         `json:"code,omitempty"`
	NoOp      bool           `json:"no_op,omitempty"`
	Header    *expectHeader  `json:"header,omitempty"`
	Content   string         `json:"content,omitempty"`
	RowCounts map[string]int `json:"row_counts,omitempty"`
}

type envCase struct {
	Name          string     `json:"name"`
	Description   string     `json:"description"`
	EnvelopeHex   string     `json:"envelope_hex,omitempty"`
	EnvelopeOf    string     `json:"envelope_of,omitempty"`
	Reader        readerSpec `json:"reader"`
	Expect        envExpect  `json:"expect"`
	Intermediates any        `json:"intermediates,omitempty"`

	raw []byte
}

type suite struct {
	k      *keys
	m      *mirrors
	cases  []*envCase
	byName map[string]*envCase
}

func (s *suite) defaultReader() readerSpec {
	return readerSpec{
		Pins:     pinsSpec{installationID, s.k.phoneSigning.Public},
		Identity: identitySpec{"A", deviceA}, SupportedMinor: 1,
	}
}

// add appends a case with its own envelope bytes.
func (s *suite) add(name, desc string, b *built, reader func(*readerSpec), expect envExpect) *envCase {
	c := &envCase{Name: name, Description: desc, Reader: s.defaultReader(), Expect: expect, raw: b.envelope, EnvelopeHex: hex.EncodeToString(b.envelope)}
	if reader != nil {
		reader(&c.Reader)
	}
	s.cases = append(s.cases, c)
	s.byName[name] = c

	return c
}

// addOf appends a case that reuses another case's envelope.
func (s *suite) addOf(name, desc, of string, reader func(*readerSpec), expect envExpect) *envCase {
	c := &envCase{Name: name, Description: desc, EnvelopeOf: of, Reader: s.defaultReader(), Expect: expect, raw: s.byName[of].raw}
	if reader != nil {
		reader(&c.Reader)
	}
	s.cases = append(s.cases, c)
	s.byName[name] = c

	return c
}

func fail(code string) envExpect { return envExpect{Code: code} }

func (s *suite) smallBase() envBuild {
	return envBuild{k: s.k, content: s.m.small.bytes}
}

func headerEdits(h string) (prefix string, entries []string, suffix string) {
	const open, closing = `"recipients":[`, `],"v":1,`
	i := strings.Index(h, open) + len(open)
	j := strings.Index(h, closing)

	return h[:i], strings.Split(h[i:j], "},{"), h[j:]
}

func joinRecipients(prefix string, entries []string, suffix string) string {
	for i := range entries {
		entries[i] = strings.TrimPrefix(strings.TrimSuffix(entries[i], "}"), "{")
	}

	return prefix + "{" + strings.Join(entries, "},{") + "}" + suffix
}

func hrep(old, new string) func(string) string {
	return func(h string) string {
		if !strings.Contains(h, old) {
			panic(fmt.Sprintf("vectorgen: %q not in header %q", old, h))
		}

		return strings.Replace(h, old, new, 1)
	}
}

func buildEnvelopes(k *keys, m *mirrors) (any, error) {
	s := &suite{k: k, m: m, byName: map[string]*envCase{}}
	if err := s.validCases(); err != nil {
		return nil, err
	}
	s.step1Cases()
	s.headerCases()
	s.readerCases()
	s.cryptoCases()
	s.contentCases()
	if err := s.selfCheck(); err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Envelope cases (spec/envelope.md). Every case carries the envelope bytes (envelope_hex, or envelope_of naming another case), the reader's pins, identity and state, the minor the reader supports, and the expected result. Rejection cases have exactly one defect, are validly signed with the vector phone key unless the defect is the signature, and are built over base_content, a small valid 1.0 mirror.",
		"encodings":   "hex for envelope bytes, scalars, AADs and other byte strings; base64url for keys and IDs as they appear in protocol text",
		"reader": map[string]string{
			"pins":            "installation_id and phone_signing_public_key (base64url, 65 bytes): what the reader pinned",
			"identity":        "browser_key names an entry of keys.json (browsers.A, B or C) whose recipient private key the reader holds; device_id is the reader's device ID",
			"state":           "highest_version: the highest version the reader has seen; cached_envelope_case: the case whose envelope the reader has cached for that version, if any",
			"supported_minor": "the highest mirror schema minor the reader reads",
		},
		"expect": map[string]string{
			"ok":         "validation steps 1 to 11 pass",
			"no_op":      "the envelope is byte-identical to the cached one: nothing is decrypted",
			"content":    "base_content, or the name of a mirror-*.json file whose content the envelope carries (compare parsed values, never bytes)",
			"row_counts": "rows per loaded table",
			"code":       "the error code of the first failing step",
		},
		"keys_file":    "keys.json",
		"base_content": json.RawMessage(m.small.bytes),
		"cases":        s.cases,
	}, nil
}

func (s *suite) validCases() error {
	one := mustBuild(envBuild{k: s.k, content: s.m.v10.bytes, version: 1, minor: 0, recipients: []string{"A"}})
	two := mustBuild(envBuild{k: s.k, content: s.m.v11.bytes, version: 2, minor: 1, createdAt: baseTime + 1000})
	// Recipients are in header order: sorted by the base64url text of their key IDs.
	headerOf := func(b *built, version, minor, created, length int64, devices ...string) *expectHeader {
		sortedIDs := append([]string(nil), devices...)
		keyID := func(device string) string {
			for _, bk := range s.k.browsers {
				if bk.DeviceID == device {
					return bk.Recipient.KeyID
				}
			}
			return ""
		}
		sort.Slice(sortedIDs, func(i, j int) bool { return keyID(sortedIDs[i]) < keyID(sortedIDs[j]) })

		return &expectHeader{Version: version, SchemaMinor: minor, CreatedAtMs: created, ContentLength: length, DeviceIDs: sortedIDs}
	}
	inter := func(b *built, content string) map[string]any {
		return map[string]any{
			"content_file": content, "header": string(b.header), "header_length": len(b.header),
			"content_key_hex": hex.EncodeToString(scalar("content key")), "content_nonce_hex": hex.EncodeToString(scalar("content nonce")[:12]),
			"key_wraps": b.wraps, "ciphertext_length": len(b.ciphertext), "signature_hex": hex.EncodeToString(b.signature),
			"envelope_length": len(b.envelope),
		}
	}
	c := s.add("valid-1.0-one-recipient", "Schema 1.0 content (mirror-1.0.json), version 1, one recipient (browser A).", one, nil,
		envExpect{OK: true, Header: headerOf(one, 1, 0, baseTime, int64(len(s.m.v10.bytes)), deviceA), Content: "mirror-1.0.json", RowCounts: s.m.v10.RowCounts})
	c.Intermediates = inter(one, "mirror-1.0.json")
	c = s.add("valid-1.1-two-recipients", "Schema 1.1 content (mirror-1.1.json), version 2, two recipients; read by browser A.", two, nil,
		envExpect{OK: true, Header: headerOf(two, 2, 1, baseTime+1000, int64(len(s.m.v11.bytes)), deviceA, deviceB), Content: "mirror-1.1.json", RowCounts: s.m.v11.RowCounts})
	c.Intermediates = inter(two, "mirror-1.1.json")
	s.addOf("valid-1.1-two-recipients-reader-b", "The same envelope read by browser B.", "valid-1.1-two-recipients",
		func(r *readerSpec) { r.Identity = identitySpec{"B", deviceB} },
		envExpect{OK: true, Header: headerOf(two, 2, 1, baseTime+1000, int64(len(s.m.v11.bytes)), deviceA, deviceB), Content: "mirror-1.1.json", RowCounts: s.m.v11.RowCounts})
	s.addOf("valid-1.1-read-by-a-1.0-reader", "A reader that supports minor 0 reads a 1.1 envelope: the content is the 1.1 file's, and it loads the nine 1.0 tables and ignores the receipt tables.", "valid-1.1-two-recipients",
		func(r *readerSpec) { r.SupportedMinor = 0 },
		envExpect{OK: true, Header: headerOf(two, 2, 1, baseTime+1000, int64(len(s.m.v11.bytes)), deviceA, deviceB), Content: "mirror-1.1.json", RowCounts: s.m.v10.RowCounts})

	small := mustBuild(s.smallBase())
	smallHeader := headerOf(small, 5, 0, baseTime, int64(len(s.m.small.bytes)), deviceA, deviceB)
	smallOK := envExpect{OK: true, Header: smallHeader, Content: "base_content", RowCounts: s.m.small.RowCounts}
	s.add("small-v5", "The small base content, version 5, two recipients.", small, nil, smallOK)
	other := mustBuild(envBuild{k: s.k, content: s.m.small.bytes, contentKey: scalar("content key 2"), nonce: scalar("content nonce 2")[:12]})
	s.add("small-v5-other", "The same version and content under another content key and nonce: different bytes. Used for the replay case.", other, nil, smallOK)
	s.addOf("small-v5-no-op", "The reader already has these exact bytes at version 5: a no-op, not an error.", "small-v5",
		func(r *readerSpec) { r.State = stateSpec{5, "small-v5"} }, envExpect{OK: true, NoOp: true, Header: smallHeader})
	s.addOf("small-v5-newer-than-seen", "The reader has seen version 4 and caches another envelope: version 5 opens normally.", "small-v5-other",
		func(r *readerSpec) { r.State = stateSpec{4, "small-v5"} }, smallOK)
	s.addOf("small-v5-same-version-no-cache", "The reader has seen version 5 but has no cached envelope: it opens normally.", "small-v5",
		func(r *readerSpec) { r.State = stateSpec{HighestVersion: 5} }, smallOK)

	// The signature with the other S: the signature accepts high-S and low-S alike.
	n := elliptic.P256().Params().N
	twin := append([]byte(nil), small.signature...)
	new(big.Int).Sub(n, new(big.Int).SetBytes(small.signature[32:])).FillBytes(twin[32:])
	highS := append(append([]byte(nil), small.envelope[:len(small.envelope)-64]...), twin...)
	s.add("small-v5-other-s-value", "The signature with s replaced by n - s: still valid, because a verifier accepts high-S and low-S.", &built{envelope: highS}, nil, smallOK)

	// Minor 5 header over a document that adds a table and a top-level member: a reader that supports
	// minor 1 ignores them.
	var doc map[string]any
	_ = json.Unmarshal(s.m.small.bytes, &doc)
	t := doc["tables"].(map[string]any)
	t["receipts"], t["receipt_lines"], t["receipt_product_memories"] = []any{}, []any{}, []any{}
	doc["future_member"] = []any{1}
	doc["tables"].(map[string]any)["future_table"] = []any{map[string]any{"x": 1}}
	future, _ := json.Marshal(doc)
	b := mustBuild(envBuild{k: s.k, content: future, minor: 5})
	s.add("small-minor-5-extra-members", "A header with schema minor 5 and content with an extra table and an extra top-level member: a reader that supports minor 1 requires and checks the members of minor 1, ignores the rest and loads the twelve tables of minor 1 (the receipt tables are empty).", b, nil,
		envExpect{OK: true, Header: headerOf(b, 5, 5, baseTime, int64(len(future)), deviceA, deviceB), RowCounts: withZeroReceipts(s.m.small.RowCounts)})

	return nil
}

func (s *suite) step1Cases() {
	base := mustBuild(s.smallBase())
	e := base.envelope
	hEnd := 12 + len(base.header)
	for _, t := range []struct {
		name string
		n    int
	}{
		{"empty", 0}, {"seven-bytes", 7}, {"magic-only", 8}, {"magic-and-three-length-bytes", 11}, {"through-the-header-length", 12},
		{"inside-the-header", hEnd - 1}, {"header-without-ciphertext-length", hEnd}, {"ciphertext-length-incomplete", hEnd + 3},
		{"ciphertext-length-only", hEnd + 4}, {"sixteen-ciphertext-bytes", hEnd + 4 + 16}, {"signature-missing-one-more-byte", len(e) - 65}, {"last-byte-missing", len(e) - 1},
	} {
		s.add("envelope-truncated-"+t.name, fmt.Sprintf("The envelope cut to %d bytes.", t.n), &built{envelope: e[:t.n]}, nil, fail(mirrorenv.CodeEnvelopeMalformed))
	}
	edit := func(f func(b []byte)) *built {
		b := append([]byte(nil), e...)
		f(b)

		return &built{envelope: b}
	}
	put := func(b []byte, at int, v uint32) {
		binary.BigEndian.PutUint32(b[at:], v)
	}
	tooLong := uint32(len(base.ciphertext) + 1) //nolint:gosec // a few hundred bytes
	s.add("envelope-wrong-magic", "The first byte of the magic is X.", edit(func(b []byte) { b[0] = 'X' }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-header-length-zero", "H = 0.", edit(func(b []byte) { put(b, 8, 0) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-header-length-16385", "H = 16385, one over the limit.", edit(func(b []byte) { put(b, 8, 16385) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-header-length-huge", "H = 0xffffffff.", edit(func(b []byte) { put(b, 8, 0xffffffff) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-ciphertext-length-16", "C = 16, below the 17-byte minimum.", edit(func(b []byte) { put(b, hEnd, 16) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-ciphertext-length-one-too-long", "C is one more than the bytes present.", edit(func(b []byte) { put(b, hEnd, tooLong) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-ciphertext-length-huge", "C = 0xffffffff.", edit(func(b []byte) { put(b, hEnd, 0xffffffff) }), nil, fail(mirrorenv.CodeEnvelopeMalformed))
	s.add("envelope-trailing-byte", "One byte after the signature.", &built{envelope: append(append([]byte(nil), e...), 0)}, nil, fail(mirrorenv.CodeEnvelopeMalformed))
}

func withZeroReceipts(in map[string]int) map[string]int {
	out := map[string]int{"receipts": 0, "receipt_lines": 0, "receipt_product_memories": 0}
	for k, v := range in {
		out[k] = v
	}

	return out
}
