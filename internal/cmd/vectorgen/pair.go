package main

import (
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

const labelSafari = "Safari on Mac"

type pairFixture struct {
	claimQR  webpair.ClaimQR
	claimReq webpair.ClaimRequest
	start    webpair.PairStartRequest
	qr       webpair.PairingQR
	phone    webpair.PhonePayload
	mac      string
	k        *keys
}

func newPairFixture(k *keys) pairFixture {
	a := k.browsers["A"]
	f := pairFixture{k: k}
	token := specenc.EncodeB64(scalar("setup token"))
	f.claimQR = webpair.ClaimQR{Origin: origin, SetupToken: token}
	f.claimReq = webpair.ClaimRequest{PhoneInboxPublicKey: k.phoneInbox.Public, PhoneSigningPublicKey: k.phoneSigning.Public, SetupToken: token}
	f.start = webpair.PairStartRequest{BrowserLabel: labelSafari, BrowserRecipientPublicKey: a.Recipient.Public, BrowserSigningPublicKey: a.Signing.Public}
	f.qr = webpair.PairingQR{
		BrowserDeviceID: deviceA, BrowserLabel: labelSafari, BrowserRecipientPublicKey: a.Recipient.Public,
		BrowserSigningPublicKey: a.Signing.Public, Origin: origin,
		PairingID: specenc.EncodeB64(scalar("pairing id")), PairingSecret: specenc.EncodeB64(scalar("pairing secret")),
	}
	f.phone = webpair.PhonePayload{
		InstallationID: installationID, PhoneDeviceID: phoneDeviceID,
		PhoneInboxPublicKey: k.phoneInbox.Public, PhoneSigningPublicKey: k.phoneSigning.Public,
	}
	f.mac, _ = webpair.ConfirmationMAC(f.qr, f.phone)

	return f
}

func phoneFields(p webpair.PhonePayload) map[string]any {
	return map[string]any{
		"installation_id": p.InstallationID, "phone_device_id": p.PhoneDeviceID,
		"phone_inbox_public_key": p.PhoneInboxPublicKey, "phone_signing_public_key": p.PhoneSigningPublicKey,
	}
}

func buildPairing(k *keys) (pair, claim any, err error) {
	f := newPairFixture(k)
	pairDoc, pairCases := pairFile(f)
	claimDoc, claimCases := claimFile(f)
	if err := checkPayloads(append(pairCases, claimCases...)); err != nil {
		return nil, nil, err
	}

	return pairDoc, claimDoc, nil
}

func claimFile(f pairFixture) (any, []payloadCase) {
	var cases []payloadCase
	qr := string(f.claimQR.Encode())
	req := string(f.claimReq.Encode())
	cases = append(cases,
		accept("claim_qr", "claim-qr-valid", "A valid claim QR text, in canonical form.", qr, nil,
			map[string]any{"origin": origin, "setup_token": f.claimQR.SetupToken}),
		accept("claim_qr", "claim-qr-loopback-accepted-by-test-tools", "http://localhost:<port> is accepted when the test option is set.",
			string(webpair.ClaimQR{Origin: "http://localhost:8080", SetupToken: f.claimQR.SetupToken}.Encode()),
			map[string]any{"allow_loopback_origin": true}, map[string]any{"origin": "http://localhost:8080", "setup_token": f.claimQR.SetupToken}),
		accept("claim_request", "claim-request-valid", "A valid claim request body, in canonical form.", req, nil,
			map[string]any{
				"phone_inbox_public_key": f.claimReq.PhoneInboxPublicKey, "phone_signing_public_key": f.claimReq.PhoneSigningPublicKey,
				"setup_token": f.claimReq.SetupToken,
			}),
	)
	oversized := textEdit{"oversized", "The text is larger than 16 KiB.", endAdd(`"x":"` + padding(16*1024) + `"`), webpair.CodeMalformed, nil}
	cases = append(cases, reject("claim_qr", "claim-qr", qr,
		structuralEdits(true),
		[]textEdit{
			{"member-name-case", "The first member name starts with a capital letter.", upperFirstMember, webpair.CodeMalformed, nil},
			{"origin-number", "origin is a number.", replace(`"origin":"`+origin+`"`, `"origin":5`), webpair.CodeMalformed, nil},
			oversized,
			protocolEdit("ln-web-claim", "ln-web-pair"),
			protocolEdit("ln-web-claim", "ln-web-claim2"),
			{"loopback-origin-without-the-option", "http://localhost:8080 without the test option.", replace(origin, "http://localhost:8080"), webpair.CodeBadOrigin, nil},
		},
		originEdits("origin", origin), b64Edits("setup_token", f.claimQR.SetupToken, webpair.CodeBadToken))...)
	cases = append(cases, reject("claim_request", "claim-request", req,
		structuralEdits(true),
		[]textEdit{protocolEdit("ln-web-claim", "ln-web-pair")},
		keyEdits("phone_inbox_public_key", f.claimReq.PhoneInboxPublicKey),
		keyEdits("phone_signing_public_key", f.claimReq.PhoneSigningPublicKey),
		b64Edits("setup_token", f.claimReq.SetupToken, webpair.CodeBadToken))...)

	return map[string]any{
		"description": "Claim payloads (spec/web-pair.md, section 1). Each case gives the exact input text and either the parsed members or the error code. Valid inputs are in canonical form: compact, members in ASCII byte order.",
		"keys_file":   "keys.json",
		"kinds":       map[string]string{"claim_qr": "the text in the claim QR code", "claim_request": "the body of POST /v1/claim"},
		"options":     map[string]string{"allow_loopback_origin": "accept http://localhost:<port> and http://127.0.0.1:<port> as an origin (test tools only)"},
		"cases":       cases,
	}, cases
}

func padding(n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = 'a'
	}

	return string(b)
}
