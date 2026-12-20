package main

import (
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/inboxenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv/fixedseal"
	"github.com/ierdnaikme/ledgernode-website/internal/proposal"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

type itemExpectHeader struct {
	ItemID          string `json:"item_id"`
	BrowserDeviceID string `json:"browser_device_id"`
	CreatedAtMs     int64  `json:"created_at_ms"`
}

// itemExpect is what the phone makes of an item (all seven steps). Step is the validation step that
// fails.
type itemExpect struct {
	OK       bool              `json:"ok"`
	Step     int               `json:"step,omitempty"`
	Code     string            `json:"code,omitempty"`
	Header   *itemExpectHeader `json:"header,omitempty"`
	Proposal string            `json:"proposal,omitempty"`
}

// serverExpect is what the server's steps 1 to 5 make of the same bytes, posted by the browser
// named in posted_by.
type serverExpect struct {
	Catches bool   `json:"catches"`
	Code    string `json:"code,omitempty"`
}

type itemCase struct {
	Name          string       `json:"name"`
	Description   string       `json:"description"`
	ItemHex       string       `json:"item_hex"`
	PostedBy      string       `json:"posted_by"`
	Expect        itemExpect   `json:"expect"`
	Server        serverExpect `json:"server"`
	Intermediates any          `json:"intermediates,omitempty"`

	raw []byte
}

type outboxCase struct {
	Name           string `json:"name"`
	Description    string `json:"description"`
	Browser        string `json:"browser"`
	ItemID         string `json:"item_id"`
	InstallationID string `json:"installation_id"`
	hpkeCase
}

// itemSuite collects the cases.
type itemSuite struct {
	k     *keys
	cases []*itemCase
}

var stepOf = map[string]int{
	inboxenv.CodeItemMalformed: 1, inboxenv.CodeHeaderMalformed: 2, inboxenv.CodeHeaderNotCanonical: 2,
	inboxenv.CodeHeaderUnsupported: 3, inboxenv.CodeWrongInstallation: 4, inboxenv.CodeWrongPhoneKey: 4,
	inboxenv.CodeUnknownBrowser: 4, inboxenv.CodeSignatureInvalid: 5, inboxenv.CodeContentOpenFailed: 6,
}

func stepFor(code string) int {
	if strings.HasPrefix(code, "proposal.") {
		return 7
	}

	return stepOf[code]
}

func (b itemBuild) withDefaults() itemBuild {
	if b.browser == "" {
		b.browser = "A"
	}
	if b.itemID == "" {
		b.itemID = itemA
	}
	if b.createdAt == 0 {
		b.createdAt = baseTime
	}
	if b.ephemeral == nil {
		b.ephemeral = scalar("inbox ephemeral " + b.itemID)
	}

	return b
}

// addValid appends an item the phone opens. The server accepts it too.
func (s *itemSuite) addValid(name, desc string, b itemBuild, intermediates bool) {
	b.k = s.k
	b = b.withDefaults()
	p := mustBuildItem(b)
	c := &itemCase{
		Name: name, Description: desc, ItemHex: hexOf(p.item), PostedBy: b.browser, raw: p.item,
		Expect: itemExpect{OK: true, Header: &itemExpectHeader{b.itemID, s.k.browsers[b.browser].DeviceID, b.createdAt}, Proposal: string(b.proposal)},
	}
	if intermediates {
		c.Intermediates = itemIntermediates(b, p)
	}
	s.cases = append(s.cases, c)
}

// addReject appends an item with one defect. posted is the browser whose token posts it.
func (s *itemSuite) addReject(name, desc string, b itemBuild, posted, code string, serverCatches bool) {
	b.k = s.k
	p := mustBuildItem(b)
	s.addRaw(name, desc, p.item, posted, code, serverCatches)
}

func (s *itemSuite) addRaw(name, desc string, raw []byte, posted, code string, serverCatches bool) *itemCase {
	c := &itemCase{
		Name: name, Description: desc, ItemHex: hexOf(raw), PostedBy: posted, raw: raw,
		Expect: itemExpect{Step: stepFor(code), Code: code}, Server: serverExpect{Catches: serverCatches},
	}
	if serverCatches {
		c.Server.Code = code
	}
	s.cases = append(s.cases, c)

	return c
}

func simpleExpenseText() []byte {
	return proposal.Marshal(expense(func(tx *proposal.Transaction) { tx.Note = nil }))
}

func crossCurrencyTransferText() []byte {
	return proposal.Marshal(expense(func(tx *proposal.Transaction) {
		transferTx(tx, "RON", 24850)
		tx.ToAccountID = sp(accTravel)
		tx.AmountMinor = 5000
		tx.Note = sp("Cash for the trip")
	}))
}

func buildItems(k *keys) (any, error) {
	s := &itemSuite{k: k}
	base := itemBuild{k: k, proposal: simpleExpenseText()}
	baseBuilt := mustBuildItem(base)
	hLen, cLen := len(baseBuilt.header), len(baseBuilt.ciphertext)
	hOff, cOff := len(inboxenv.Magic), len(inboxenv.Magic)+4+hLen
	rawEdit := func(name, desc string, edit func([]byte) []byte, code string) {
		b := base
		b.itemEdit = edit
		s.addReject(name, desc, b, "A", code, true)
	}
	truncate := func(name, desc string, n int) {
		rawEdit(name, desc, func(item []byte) []byte { return item[:n] }, inboxenv.CodeItemMalformed)
	}
	headerText := func(name, desc string, edit func(string) string, code string) {
		b := base
		b.headerText = edit
		s.addReject(name, desc, b, "A", code, true)
	}
	headerEdit := func(name, desc string, edit func(*inboxenv.Header), code string) {
		b := base
		b.headerEdit = edit
		s.addReject(name, desc, b, "A", code, true)
	}

	// Valid items.
	s.addValid("valid-browser-a-simple-expense", "Browser A's simple expense, sealed to the phone's inbox key with a fixed ephemeral key. Every intermediate value is published.", base, true)
	s.addValid("valid-browser-b-cross-currency-transfer", "Browser B's transfer from EUR to RON, with a note. Every intermediate value is published.",
		itemBuild{browser: "B", itemID: itemB, createdAt: baseTime + 1000, proposal: crossCurrencyTransferText()}, true)
	padded := string(simpleExpenseText())
	s.addValid("valid-largest-proposal", "A proposal of exactly 8192 bytes (the object, then JSON whitespace): C is 8208 and the item is as long as an item with this header can be.",
		itemBuild{itemID: uid("item big"), proposal: []byte(padded + strings.Repeat(" ", inboxenv.MaxProposal-len(padded)))}, false)
	s.addValid("valid-high-s-signature", "A signature whose s is n - s of the one a signer writes. A verifier accepts high-S and low-S.",
		itemBuild{itemID: uid("item high s"), proposal: base.proposal, itemEdit: highS}, false)

	// Step 1: item.malformed.
	truncate("item-empty", "No bytes.", 0)
	truncate("item-truncated-in-magic", "Seven bytes: the magic is cut.", 7)
	truncate("item-magic-only", "The magic and nothing after it.", hOff)
	truncate("item-truncated-in-header-length", "The header length prefix is cut.", hOff+2)
	truncate("item-no-header", "The header length prefix and nothing after it.", hOff+4)
	truncate("item-truncated-in-header", "Half of the header.", hOff+4+hLen/2)
	truncate("item-header-only", "Up to the end of the header.", cOff)
	truncate("item-truncated-in-ciphertext-length", "The ciphertext length prefix is cut.", cOff+2)
	truncate("item-no-ciphertext", "The ciphertext length prefix and nothing after it.", cOff+4)
	truncate("item-truncated-in-ciphertext", "Half of the ciphertext.", cOff+4+cLen/2)
	truncate("item-no-signature", "Everything but the signature.", len(baseBuilt.item)-64)
	truncate("item-truncated-signature", "The signature is one byte short.", len(baseBuilt.item)-1)
	rawEdit("item-trailing-byte", "One byte after the signature.", func(item []byte) []byte { return append(item, 0) }, inboxenv.CodeItemMalformed)
	rawEdit("item-wrong-magic", "LNWEBIV2: the last magic byte changed.", func(item []byte) []byte { item[7] = '2'; return item }, inboxenv.CodeItemMalformed)
	rawEdit("item-envelope-magic", "The envelope's magic LNWEBMV1: an envelope is not an item.", func(item []byte) []byte { item[6] = 'M'; return item }, inboxenv.CodeItemMalformed)
	rawEdit("item-header-length-0", "H = 0.", setU32(hOff, 0), inboxenv.CodeItemMalformed)
	rawEdit("item-header-length-2049", "H = 2049.", setU32(hOff, inboxenv.MaxHeader+1), inboxenv.CodeItemMalformed)
	rawEdit("item-header-length-huge", "H = 4294967295: checked arithmetic, no slicing past the end.", setU32(hOff, 0xFFFFFFFF), inboxenv.CodeItemMalformed)
	rawEdit("item-header-length-one-too-long", "H is one more than the real header: the lengths no longer add up.", setU32(hOff, uint32(hLen+1)), inboxenv.CodeItemMalformed) //nolint:gosec // small
	rawEdit("item-ciphertext-length-17", "C = 17, one below the smallest ciphertext (a two-byte proposal and the 16-byte tag).", setU32(cOff, 17), inboxenv.CodeItemMalformed)
	rawEdit("item-ciphertext-length-8209", "C = 8209, one above the largest.", setU32(cOff, inboxenv.MaxCiphertext+1), inboxenv.CodeItemMalformed)
	rawEdit("item-ciphertext-length-huge", "C = 4294967295.", setU32(cOff, 0xFFFFFFFF), inboxenv.CodeItemMalformed)
	rawEdit("item-ciphertext-length-one-short", "C is one less than the real ciphertext.", setU32(cOff, uint32(cLen-1)), inboxenv.CodeItemMalformed) //nolint:gosec // small

	// Step 2: header.malformed and header.not_canonical.
	headerText("header-not-json", "The header is not JSON.", func(string) string { return "{" }, inboxenv.CodeHeaderMalformed)
	headerText("header-not-an-object", "The header is an array.", func(string) string { return "[]" }, inboxenv.CodeHeaderMalformed)
	headerText("header-not-ascii", "A non-ASCII byte in the protocol.", replace("ln-web-inbox", "ln-web-inbo\xc3\xa9"), inboxenv.CodeHeaderMalformed)
	headerText("header-missing-member", "v is missing.", replace(`,"v":1`, ``), inboxenv.CodeHeaderMalformed)
	headerText("header-unknown-member", "An unknown member x.", replace(`{`, `{"x":1,`), inboxenv.CodeHeaderMalformed)
	headerText("header-v-is-a-string", `"v":"1".`, replace(`"v":1`, `"v":"1"`), inboxenv.CodeHeaderMalformed)
	headerText("header-v-is-0", "v = 0 (below the format minimum).", replace(`"v":1`, `"v":0`), inboxenv.CodeHeaderMalformed)
	headerText("header-item-id-upper-case", "item_id in upper case.", replace(itemA, strings.ToUpper(itemA)), inboxenv.CodeHeaderMalformed)
	headerText("header-protocol-upper-case", "protocol LN-WEB-INBOX.", replace("ln-web-inbox", "LN-WEB-INBOX"), inboxenv.CodeHeaderMalformed)
	headerText("header-negative-time", "created_at_ms -1.", replace(fmt.Sprintf(`"created_at_ms":%d`, baseTime), `"created_at_ms":-1`), inboxenv.CodeHeaderMalformed)
	headerEdit("header-enc-64-bytes", "enc is 64 bytes.", func(h *inboxenv.Header) { h.Enc = h.Enc[:64] }, inboxenv.CodeHeaderMalformed)
	headerEdit("header-key-id-31-bytes", "phone_inbox_key_id is 31 bytes.", func(h *inboxenv.Header) { h.PhoneInboxKeyID = h.PhoneInboxKeyID[:31] }, inboxenv.CodeHeaderMalformed)
	headerText("header-whitespace", "A space after a comma.", replace(`,"created_at_ms"`, `, "created_at_ms"`), inboxenv.CodeHeaderNotCanonical)
	headerText("header-members-reordered", "v moved to the front.", func(h string) string {
		return `{"v":1,` + strings.TrimPrefix(replace(`,"v":1`, ``)(h), `{`)
	}, inboxenv.CodeHeaderNotCanonical)
	headerText("header-duplicate-member", "v appears twice.", replace(`"v":1`, `"v":1,"v":1`), inboxenv.CodeHeaderNotCanonical)
	headerText("header-escape", "A hyphen of the protocol written as an escape.", replace("ln-web-inbox", "ln"+backslash+"u002dweb-inbox"), inboxenv.CodeHeaderNotCanonical)

	// Step 3: header.unsupported.
	headerEdit("header-v-2", "v = 2.", func(h *inboxenv.Header) { h.V = 2 }, inboxenv.CodeHeaderUnsupported)
	headerEdit("header-another-protocol", "protocol ln-web-mirror.", func(h *inboxenv.Header) { h.Protocol = "ln-web-mirror" }, inboxenv.CodeHeaderUnsupported)

	// Step 4: the pins.
	headerEdit("header-wrong-installation", "Another installation ID.", func(h *inboxenv.Header) { h.InstallationID = wrongID }, inboxenv.CodeWrongInstallation)
	headerEdit("header-wrong-phone-key", "phone_inbox_key_id is the key ID of another key.", func(h *inboxenv.Header) { h.PhoneInboxKeyID = keyIDBytes(k.otherPhoneSigning) }, inboxenv.CodeWrongPhoneKey)
	unpaired := base
	unpaired.browser = "C"
	s.addReject("header-unpaired-browser", "Browser C signed the item with its own key, but the phone never paired it. The server knows C, so its steps 1 to 5 accept the item when C posts it.", unpaired, "C", inboxenv.CodeUnknownBrowser, false)
	headerEdit("header-wrong-signing-key-id", "browser_signing_key_id is B's key ID in an item signed by A.", func(h *inboxenv.Header) { h.BrowserSigningKeyID = keyIDBytes(k.browsers["B"].Signing) }, inboxenv.CodeUnknownBrowser)
	headerEdit("header-unknown-device-id", "browser_device_id is a device the phone never paired.", func(h *inboxenv.Header) { h.BrowserDeviceID = wrongID }, inboxenv.CodeUnknownBrowser)
	posted := s.addRaw("header-posted-by-another-browser", "A valid item of browser A posted with browser B's token: the phone opens it, the server refuses (the header must name the authenticated device).", baseBuilt.item, "B", inboxenv.CodeUnknownBrowser, true)
	posted.Expect = itemExpect{OK: true, Header: &itemExpectHeader{itemA, deviceA, baseTime}, Proposal: string(base.proposal)}

	// Step 5: signature.invalid.
	rawEdit("signature-over-a-changed-header", "created_at_ms is one more than the signed header said: a valid header that the signature does not cover.", func(item []byte) []byte {
		return []byte(replace(fmt.Sprintf(`"created_at_ms":%d`, baseTime), fmt.Sprintf(`"created_at_ms":%d`, baseTime+1))(string(item)))
	}, inboxenv.CodeSignatureInvalid)
	rawEdit("signature-over-a-changed-ciphertext", "One ciphertext byte flipped after signing.", func(item []byte) []byte { item[cOff+4+3] ^= 1; return item }, inboxenv.CodeSignatureInvalid)
	rawEdit("signature-changed-byte", "The last signature byte flipped.", func(item []byte) []byte { item[len(item)-1] ^= 1; return item }, inboxenv.CodeSignatureInvalid)
	rawEdit("signature-all-zero", "r = s = 0.", func(item []byte) []byte { clear(item[len(item)-64:]); return item }, inboxenv.CodeSignatureInvalid)
	other := base
	other.signer = k.browsers["B"].Signing.ecdsaKey()
	s.addReject("signature-by-another-browser", "Signed with browser B's key while the header names browser A.", other, "A", inboxenv.CodeSignatureInvalid, true)

	// Step 6: content.open_failed. The server cannot see these.
	anotherAAD := base
	anotherAAD.aad = []byte("another aad")
	s.addReject("content-sealed-with-another-aad", "Validly signed, sealed with the AAD another aad instead of LNWEB-INBOX-AAD-v1 || H || header.", anotherAAD, "A", inboxenv.CodeContentOpenFailed, false)
	anotherInfo := base
	anotherInfo.info = []byte("LNWEB-INBOX-v2")
	s.addReject("content-sealed-with-another-info", "Validly signed, sealed with HPKE info LNWEB-INBOX-v2.", anotherInfo, "A", inboxenv.CodeContentOpenFailed, false)
	anotherKey := base
	anotherKey.to = &k.otherPhoneSigning
	s.addReject("content-sealed-to-another-key", "Validly signed, with the right phone_inbox_key_id in the header, but sealed to a different key.", anotherKey, "A", inboxenv.CodeContentOpenFailed, false)
	notPoint := base
	notPoint.headerEdit = func(h *inboxenv.Header) { h.Enc = make([]byte, 65) }
	s.addReject("content-enc-is-not-a-point", "Validly signed; enc is 65 zero bytes, which is no P-256 point.", notPoint, "A", inboxenv.CodeContentOpenFailed, false)
	flipped := base
	flipped.cipherEdit = func(ct []byte) []byte { ct[0] ^= 1; return ct }
	s.addReject("content-flipped-ciphertext-resigned", "A ciphertext byte flipped before signing: the signature is valid and HPKE fails.", flipped, "A", inboxenv.CodeContentOpenFailed, false)

	// Step 7: the proposal. The phone opens these; the server cannot tell.
	notJSON := base
	notJSON.proposal = []byte("this is not json")
	s.addReject("proposal-plaintext-is-not-json", "Validly signed and sealed, and the plaintext is not JSON: step 7, proposal.malformed (the item is authentic, so the phone records it as invalid).", notJSON, "A", proposal.Code(proposal.ReasonMalformed), false)
	badUTF8 := base
	badUTF8.proposal = []byte(replace(`"note":null`, "\"note\":\"a\xffb\"")(string(base.proposal)))
	s.addReject("proposal-plaintext-invalid-utf8", "Validly signed and sealed; the plaintext is a valid proposal except that the note holds the byte 0xFF, which is not UTF-8: proposal.malformed. A JSON file cannot carry this input, so it is tested here.", badUTF8, "A", proposal.Code(proposal.ReasonMalformed), false)
	bom := base
	bom.proposal = append([]byte{0xEF, 0xBB, 0xBF}, base.proposal...)
	s.addReject("proposal-plaintext-bom", "Validly signed and sealed; the plaintext is a valid proposal prefixed with EF BB BF (a byte order mark, which inbox.md section 1.2 forbids): proposal.malformed.", bom, "A", proposal.Code(proposal.ReasonMalformed), false)
	smallest := base
	smallest.proposal = []byte("{}")
	s.addReject("proposal-smallest-plaintext", "A two-byte plaintext, {}: C is 18, the smallest allowed, and the proposal lacks its members.", smallest, "A", proposal.Code(proposal.ReasonMalformed), false)
	unsupported := base
	unsupported.proposal = []byte(replace(`"transaction.create"`, `"transaction.edit"`)(string(base.proposal)))
	s.addReject("proposal-unsupported-kind", "A well-formed proposal of a kind this version does not take: proposal.unsupported.", unsupported, "A", proposal.Code(proposal.ReasonUnsupported), false)
	badAmount := base
	badAmount.proposal = []byte(replace(`"amount_minor":1250`, `"amount_minor":0`)(string(base.proposal)))
	s.addReject("proposal-amount-zero", "A structurally invalid proposal: proposal.amount_invalid.", badAmount, "A", proposal.Code(proposal.ReasonAmountInvalid), false)

	if err := s.selfCheck(); err != nil {
		return nil, err
	}
	outbox, err := buildOutbox(k)
	if err != nil {
		return nil, err
	}

	return map[string]any{
		"description": "Inbox items (spec/inbox.md, part 1) with the reader's pins. item_hex is the whole item. expect is what the phone makes of it: the seven validation steps, the first failure winning, with step 7 being the proposal. server says whether the server's steps 1 to 5, run with the token of posted_by (the authenticated browser), reject the same bytes and with which code. A case that fails at step 5 or later is validly signed, so it reaches the step it tests. The two valid cases with intermediates publish the HPKE values, the header, the signed bytes and the signature. outbox_cases are the browser's own copy of a proposal (spec/web-pair.md, part 3).",
		"reader": map[string]any{
			"installation_id":        installationID,
			"phone_inbox_public_key": k.phoneInbox.Public,
			"phone_inbox_key":        "keys.json: phone.inbox",
			"paired_browsers":        pairedBrowsers(k, "A", "B"),
		},
		"server": map[string]any{
			"pins":                "the same installation_id and phone_inbox_public_key",
			"registered_browsers": pairedBrowsers(k, "A", "B", "C"),
		},
		"cases":        s.cases,
		"outbox_cases": outbox,
	}, nil
}

type pairedBrowser struct {
	BrowserKey       string `json:"browser_key"`
	DeviceID         string `json:"device_id"`
	SigningPublicKey string `json:"signing_public_key"`
}

func pairedBrowsers(k *keys, names ...string) []pairedBrowser {
	var out []pairedBrowser
	for _, n := range names {
		out = append(out, pairedBrowser{n, k.browsers[n].DeviceID, k.browsers[n].Signing.Public})
	}

	return out
}

// buildOutbox seals each valid proposal to its browser's own recipient key, as the browser does for
// the local copy of an entry.
func buildOutbox(k *keys) ([]outboxCase, error) {
	var out []outboxCase
	for _, c := range []struct {
		browser, itemID string
		plaintext       []byte
	}{{"A", itemA, simpleExpenseText()}, {"B", itemB, crossCurrencyTransferText()}} {
		recipient := k.browsers[c.browser].Recipient
		aad, ok := inboxenv.OutboxAAD(c.itemID, installationID)
		if !ok {
			return nil, fmt.Errorf("outbox AAD for %s", c.itemID)
		}
		skE := scalar("outbox ephemeral " + c.browser)
		res, err := fixedseal.Wrap(skE, recipient.pub, []byte(inboxenv.DomainOutboxInfo), aad, c.plaintext)
		if err != nil {
			return nil, err
		}
		out = append(out, outboxCase{
			Name:        "outbox-browser-" + strings.ToLower(c.browser),
			Description: "The local copy of browser " + c.browser + "'s proposal: HPKE to the browser's own recipient key, info LNWEB-OUTBOX-v1, AAD LNWEB-OUTBOX-AAD-v1 || item_id (36 ASCII bytes) || installation_id (16 raw bytes). The first message uses sequence number 0.",
			Browser:     c.browser, ItemID: c.itemID, InstallationID: installationID,
			hpkeCase: hpkeCase{
				SkRHex: recipient.ScalarHex, PkRHex: hexOf(recipient.pub), SkEHex: hexOf(skE), EncHex: hexOf(res.PkE), DHHex: hexOf(res.DH),
				InfoHex: hexOf([]byte(inboxenv.DomainOutboxInfo)), AADHex: hexOf(aad), SharedHex: hexOf(res.SharedSecret),
				KeyHex: hexOf(res.Key), BaseNonceHex: hexOf(res.BaseNonce), PlaintextHex: hexOf(c.plaintext), CipherHex: hexOf(res.Ciphertext),
			},
		})
	}

	return out, nil
}

// selfCheck runs every case through the Go reference, as the phone and as the server.
func (s *itemSuite) selfCheck() error {
	pins := inboxenv.Pins{InstallationID: installationID, PhoneInboxPublicKey: s.k.phoneInbox.pub}
	browser := func(name string) inboxenv.Browser {
		return inboxenv.Browser{DeviceID: s.k.browsers[name].DeviceID, SigningPublicKey: s.k.browsers[name].Signing.pub}
	}
	paired := map[string]inboxenv.Browser{deviceA: browser("A"), deviceB: browser("B")}
	phone := func(id string) (inboxenv.Browser, bool) { b, ok := paired[id]; return b, ok }
	for _, c := range s.cases {
		opened, err := inboxenv.Open(c.raw, pins, phone, s.k.phoneInbox.ecdhKey())
		code := specenc.CodeOf(err)
		if err == nil {
			if _, err := proposal.Decode(opened.Proposal); err != nil {
				code = specenc.CodeOf(err)
			}
		}
		if c.Expect.OK != (code == "") || code != c.Expect.Code {
			return fmt.Errorf("%s: phone code %q, expected ok=%v code %q", c.Name, code, c.Expect.OK, c.Expect.Code)
		}
		if c.Expect.OK && (string(opened.Proposal) != c.Expect.Proposal || opened.Header.ItemID != c.Expect.Header.ItemID) {
			return fmt.Errorf("%s: opened item differs", c.Name)
		}
		_, err = inboxenv.VerifyForStore(c.raw, pins, inboxenv.SingleBrowser(browser(c.PostedBy)))
		if got := specenc.CodeOf(err); got != c.Server.Code || (err != nil) != c.Server.Catches {
			return fmt.Errorf("%s: server code %q, expected catches=%v code %q", c.Name, got, c.Server.Catches, c.Server.Code)
		}
	}

	return nil
}
