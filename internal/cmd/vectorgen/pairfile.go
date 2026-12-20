package main

import (
	"encoding/hex"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

func pairFile(f pairFixture) (any, []payloadCase) {
	qr := string(f.qr.Encode())
	start := string(f.start.Encode())
	phone := string(f.phone.Encode())
	complete := webpair.CompleteRequest{ConfirmationMAC: f.mac, Phone: f.phone}
	completeText := string(complete.Encode())
	completed := webpair.StatusAnswer{State: webpair.StateCompleted, ConfirmationMAC: f.mac, Phone: f.phone}
	completedText := string(completed.Encode())

	qrFields := map[string]any{
		"browser_device_id": f.qr.BrowserDeviceID, "browser_label": f.qr.BrowserLabel,
		"browser_recipient_public_key": f.qr.BrowserRecipientPublicKey,
		"browser_signing_public_key":   f.qr.BrowserSigningPublicKey, "origin": f.qr.Origin,
		"pairing_id": f.qr.PairingID, "pairing_secret": f.qr.PairingSecret,
	}
	completeFields := map[string]any{"confirmation_mac": f.mac, "phone": phoneFields(f.phone)}
	reordered := `{ "v": 1, "protocol": "ln-web-pair", "phone_signing_public_key": "` + f.phone.PhoneSigningPublicKey +
		`", "phone_inbox_public_key": "` + f.phone.PhoneInboxPublicKey + `", "phone_device_id": "` + f.phone.PhoneDeviceID +
		`", "installation_id": "` + f.phone.InstallationID + `" }`

	cases := []payloadCase{
		accept("pairing_qr", "pairing-qr-valid", "A valid pairing QR text, in canonical form.", qr, nil, qrFields),
		accept("pairing_qr", "pairing-qr-loopback-accepted-by-test-tools", "A loopback origin with the test option.",
			strings.Replace(qr, origin, "http://127.0.0.1:9000", 1), map[string]any{"allow_loopback_origin": true},
			withField(qrFields, "origin", "http://127.0.0.1:9000")),
		accept("pair_start_request", "pair-start-valid", "A valid pair start body, in canonical form.", start, nil,
			map[string]any{"browser_label": labelSafari, "browser_recipient_public_key": f.start.BrowserRecipientPublicKey, "browser_signing_public_key": f.start.BrowserSigningPublicKey}),
		accept("phone_payload", "phone-payload-valid", "A valid phone payload, in canonical form.", phone, nil, phoneFields(f.phone)),
		accept("phone_payload", "phone-payload-reordered-with-whitespace", "The same values as the canonical payload, in another member order and with whitespace. Accepted: equality is on decoded values.", reordered, nil, phoneFields(f.phone)),
		accept("complete_request", "complete-valid", "A valid complete request body, in canonical form.", completeText, nil, completeFields),
		accept("status_answer", "status-waiting", "The waiting answer.", `{"state":"waiting"}`, nil, map[string]any{"state": "waiting"}),
		accept("status_answer", "status-cancelled", "The cancelled answer.", `{"state":"cancelled"}`, nil, map[string]any{"state": "cancelled"}),
		accept("status_answer", "status-completed", "The completed answer.", completedText, nil,
			map[string]any{"state": "completed", "confirmation_mac": f.mac, "phone": phoneFields(f.phone)}),
	}
	cases = append(cases, reject("pairing_qr", "pairing-qr", qr,
		structuralEdits(true),
		[]textEdit{
			{"member-name-case", "The first member name starts with a capital letter.", upperFirstMember, webpair.CodeMalformed, nil},
			protocolEdit("ln-web-pair", "ln-web-claim"),
			{"loopback-origin-without-the-option", "A loopback origin without the test option.", replace(origin, "http://localhost:8080"), webpair.CodeBadOrigin, nil},
		},
		idEdits("browser_device_id", f.qr.BrowserDeviceID, webpair.CodeBadID),
		labelEdits("browser_label", labelSafari),
		keyEdits("browser_recipient_public_key", f.qr.BrowserRecipientPublicKey),
		keyEdits("browser_signing_public_key", f.qr.BrowserSigningPublicKey),
		originEdits("origin", origin),
		b64Edits("pairing_id", f.qr.PairingID, webpair.CodeBadID),
		b64Edits("pairing_secret", f.qr.PairingSecret, webpair.CodeBadSecret))...)
	cases = append(cases, reject("pair_start_request", "pair-start", start,
		structuralEdits(true), []textEdit{protocolEdit("ln-web-pair", "ln-web-claim")},
		labelEdits("browser_label", labelSafari),
		keyEdits("browser_recipient_public_key", f.start.BrowserRecipientPublicKey),
		keyEdits("browser_signing_public_key", f.start.BrowserSigningPublicKey))...)
	cases = append(cases, reject("phone_payload", "phone-payload", phone,
		structuralEdits(true), []textEdit{protocolEdit("ln-web-pair", "ln-web-claim")},
		idEdits("installation_id", f.phone.InstallationID, webpair.CodeBadID),
		idEdits("phone_device_id", f.phone.PhoneDeviceID, webpair.CodeBadID),
		keyEdits("phone_inbox_public_key", f.phone.PhoneInboxPublicKey),
		keyEdits("phone_signing_public_key", f.phone.PhoneSigningPublicKey))...)
	cases = append(cases, reject("complete_request", "complete", completeText,
		structuralEdits(false),
		[]textEdit{
			{"missing-phone", "The phone member is missing.", whole(`{"confirmation_mac":"` + f.mac + `"}`), webpair.CodeMalformed, nil},
			{"phone-missing-v", "The nested phone object lacks v.", replace(`,"v":1}}`, `}}`), webpair.CodeMalformed, nil},
			{"phone-v-two", "The nested phone object has v = 2.", replace(`"v":1}}`, `"v":2}}`), webpair.CodeUnsupported, nil},
			{"phone-unknown-member", "The nested phone object has an extra member.", replace(`,"v":1}}`, `,"v":1,"x":1}}`), webpair.CodeMalformed, nil},
			{"phone-protocol", "The nested phone object has the claim protocol.", replace(`"protocol":"ln-web-pair"`, `"protocol":"ln-web-claim"`), webpair.CodeUnsupported, nil},
			{"phone-not-an-object", "phone is a string.", replace(`"phone":{`+phone[1:len(phone)-1]+`}`, `"phone":"x"`), webpair.CodeMalformed, nil},
		},
		b64Edits("confirmation_mac", f.mac, webpair.CodeBadMAC),
		idEdits("installation_id", f.phone.InstallationID, webpair.CodeBadID),
		keyEdits("phone_signing_public_key", f.phone.PhoneSigningPublicKey))...)
	cases = append(cases, reject("status_answer", "status", completedText,
		[]textEdit{
			{"unknown-state", "state is \"done\".", replace(`"completed"`, `"done"`), webpair.CodeMalformed, nil},
			{"state-number", "state is a number.", replace(`"state":"completed"`, `"state":3`), webpair.CodeMalformed, nil},
			{"missing-state", "state is missing.", replace(`,"state":"completed"`, ``), webpair.CodeMalformed, nil},
			{"completed-without-phone", "completed without phone and MAC.", whole(`{"state":"completed"}`), webpair.CodeMalformed, nil},
			{"waiting-with-members", "waiting with the completed members.", replace(`"completed"`, `"waiting"`), webpair.CodeMalformed, nil},
		},
		b64Edits("confirmation_mac", f.mac, webpair.CodeBadMAC))...)

	return map[string]any{
		"description": "Pairing payloads and the confirmation MAC (spec/web-pair.md, section 2). Cases give the exact input text and either the parsed members or the error code. The mac, mac_mutations and mac_checks sections carry every intermediate byte string.",
		"keys_file":   "keys.json",
		"kinds": map[string]string{
			"pairing_qr": "the text in the pairing QR code", "pair_start_request": "the body of POST /v1/pair/start",
			"phone_payload": "the phone payload", "complete_request": "the body of POST /v1/pair/{id}/complete",
			"status_answer": "the body of GET /v1/pair/{id}/status",
		},
		"options":       map[string]string{"allow_loopback_origin": "accept http://localhost:<port> and http://127.0.0.1:<port> as an origin (test tools only)"},
		"cases":         cases,
		"mac":           macSection(f),
		"mac_mutations": macMutations(f),
		"mac_checks":    macChecks(f),
		"origin_checks": originChecks(f),
	}, cases
}

func withField(fields map[string]any, name string, value any) map[string]any {
	out := map[string]any{}
	for k, v := range fields {
		out[k] = v
	}
	out[name] = value

	return out
}

func macSection(f pairFixture) any {
	secret, _ := specenc.DecodeB64(f.qr.PairingSecret, 32)

	return map[string]any{
		"description":           "The known answer. confirmation_mac = HMAC-SHA256(key = the raw pairing secret, mac_input); mac_input = ASCII(domain) || frame(canonical_browser) || frame(canonical_phone). Values are hex, except the MAC, which is base64url as on the wire.",
		"pairing_qr":            string(f.qr.Encode()),
		"phone_payload":         string(f.phone.Encode()),
		"domain":                webpair.MACDomain,
		"pairing_secret_hex":    hex.EncodeToString(secret),
		"canonical_browser_hex": hex.EncodeToString(webpair.CanonicalBrowser(f.qr)),
		"canonical_phone_hex":   hex.EncodeToString(webpair.CanonicalPhone(f.phone)),
		"mac_input_hex":         hex.EncodeToString(webpair.MACInput(f.qr, f.phone)),
		"confirmation_mac":      f.mac,
	}
}

type macMutation struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	PairingQR    string `json:"pairing_qr"`
	PhonePayload string `json:"phone_payload"`
	// ConfirmationMAC is the MAC of this mutated pair. It differs from the base MAC, and the base
	// MAC does not verify against this pair (pair.mac_mismatch).
	ConfirmationMAC string `json:"confirmation_mac"`
}

func macMutations(f pairFixture) any {
	b, c := f.k.browsers["B"], f.k.browsers["C"]
	type edit struct {
		name, desc string
		qr         func(*webpair.PairingQR)
		phone      func(*webpair.PhonePayload)
	}
	edits := []edit{
		{"origin", "Another origin.", func(q *webpair.PairingQR) { q.Origin = "https://other.example.ts.net" }, nil},
		{"pairing-id", "Another pairing ID.", func(q *webpair.PairingQR) { q.PairingID = specenc.EncodeB64(scalar("pairing id 2")) }, nil},
		{"browser-device-id", "Another browser device ID.", func(q *webpair.PairingQR) { q.BrowserDeviceID = deviceB }, nil},
		{"browser-label", "Another label.", func(q *webpair.PairingQR) { q.BrowserLabel = "Web browser" }, nil},
		{"browser-recipient-key", "Another recipient key.", func(q *webpair.PairingQR) { q.BrowserRecipientPublicKey = b.Recipient.Public }, nil},
		{"browser-signing-key", "Another signing key.", func(q *webpair.PairingQR) { q.BrowserSigningPublicKey = b.Signing.Public }, nil},
		{"pairing-secret", "Another pairing secret: the MAC key changes.", func(q *webpair.PairingQR) { q.PairingSecret = specenc.EncodeB64(scalar("pairing secret 2")) }, nil},
		{"installation-id", "Another installation ID.", nil, func(p *webpair.PhonePayload) { p.InstallationID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef" }},
		{"phone-device-id", "Another phone device ID.", nil, func(p *webpair.PhonePayload) { p.PhoneDeviceID = "99999999-8888-4777-8666-555555555556" }},
		{"phone-signing-key", "Another phone signing key.", nil, func(p *webpair.PhonePayload) { p.PhoneSigningPublicKey = f.k.otherPhoneSigning.Public }},
		{"phone-inbox-key", "Another phone inbox key.", nil, func(p *webpair.PhonePayload) { p.PhoneInboxPublicKey = c.Recipient.Public }},
		{"phone-keys-swapped", "The phone's inbox and signing keys swapped: canonical_phone puts the signing key first.", nil, func(p *webpair.PhonePayload) {
			p.PhoneInboxPublicKey, p.PhoneSigningPublicKey = p.PhoneSigningPublicKey, p.PhoneInboxPublicKey
		}},
	}
	var out []macMutation
	for _, e := range edits {
		q, p := f.qr, f.phone
		if e.qr != nil {
			e.qr(&q)
		}
		if e.phone != nil {
			e.phone(&p)
		}
		mac, _ := webpair.ConfirmationMAC(q, p)
		out = append(out, macMutation{Name: "mutate-" + e.name, Description: e.desc, PairingQR: string(q.Encode()), PhonePayload: string(p.Encode()), ConfirmationMAC: mac})
	}

	return out
}

type macCheck struct {
	Name            string        `json:"name"`
	Description     string        `json:"description"`
	PairingQR       string        `json:"pairing_qr"`
	PhonePayload    string        `json:"phone_payload"`
	ConfirmationMAC string        `json:"confirmation_mac"`
	Expect          payloadExpect `json:"expect"`
}

func macChecks(f pairFixture) any {
	qr, phone := string(f.qr.Encode()), string(f.phone.Encode())
	wrong := specenc.EncodeB64(scalar("some other mac"))

	return []macCheck{
		{"mac-verifies", "The MAC of the base pair.", qr, phone, f.mac, payloadExpect{OK: true}},
		{"mac-wrong", "A well-formed MAC that does not verify.", qr, phone, wrong, payloadExpect{Code: webpair.CodeMACMismatch}},
		{"mac-one-bit-flipped", "The right MAC with the last character changed.", qr, phone, f.mac[:42] + flip(f.mac[42]), payloadExpect{Code: webpair.CodeMACMismatch}},
		{"mac-short", "A MAC one character short.", qr, phone, f.mac[:42], payloadExpect{Code: webpair.CodeBadMAC}},
		{"mac-padded", "A MAC with = padding.", qr, phone, f.mac + "=", payloadExpect{Code: webpair.CodeBadMAC}},
		{"mac-empty", "An empty MAC.", qr, phone, "", payloadExpect{Code: webpair.CodeBadMAC}},
	}
}

// flip returns a different character that keeps a 43-character value canonical (the last
// character of a 32-byte value must have its low two bits clear).
func flip(c byte) string {
	if c == 'A' {
		return "E"
	}

	return "A"
}

func originChecks(f pairFixture) any {
	qr := string(f.qr.Encode())
	type check struct {
		Name         string        `json:"name"`
		PairingQR    string        `json:"pairing_qr"`
		PinnedOrigin string        `json:"pinned_origin"`
		Expect       payloadExpect `json:"expect"`
	}

	return []check{
		{"same-origin", qr, origin, payloadExpect{OK: true}},
		{"different-host", qr, "https://other.example.ts.net", payloadExpect{Code: webpair.CodeOriginMismatch}},
		{"different-scheme", qr, "http://ln-web.example.ts.net", payloadExpect{Code: webpair.CodeOriginMismatch}},
	}
}
