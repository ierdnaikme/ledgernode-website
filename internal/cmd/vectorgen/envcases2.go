package main

import (
	"crypto/elliptic"
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

func (s *suite) headerCases() {
	base := mustBuild(s.smallBase())
	h := string(base.header)
	length := fmt.Sprintf(`"content_length":%d`, len(s.m.small.bytes))
	nonce := `"nonce":"` + specenc.EncodeB64(scalar("content nonce")[:12]) + `"`
	phoneKeyID := specenc.EncodeB64(keyIDBytes(s.k.phoneSigning))
	prefix, entries, suffix := headerEdits(h)
	upper := strings.ToUpper(installationID)

	text := func(name, desc string, edit func(string) string, code string) {
		b := s.smallBase()
		b.headerText = edit
		s.add("header-"+name, desc, mustBuild(b), nil, fail(code))
	}
	with := func(name, desc string, edit func(*mirrorenv.Header), code string) {
		b := s.smallBase()
		b.headerEdit = edit
		s.add("header-"+name, desc, mustBuild(b), nil, fail(code))
	}
	// Step 2, phase (a): header.malformed.
	text("not-json", "The header is the text nope.", func(string) string { return "nope" }, mirrorenv.CodeHeaderMalformed)
	text("array", "The header is a JSON array.", func(string) string { return "[]" }, mirrorenv.CodeHeaderMalformed)
	text("non-ascii", "One byte of the header is not ASCII: the protocol value contains o with a diaeresis.", hrep(`"ln-web-mirror"`, `"ln-web-mirr`+string(rune(0xf6))+`r"`), mirrorenv.CodeHeaderMalformed)
	text("unknown-member", "A member the header does not define.", hrep(`"v":1,`, `"v":1,"x":1,`), mirrorenv.CodeHeaderMalformed)
	text("missing-member", "The member v is missing.", hrep(`"v":1,`, ``), mirrorenv.CodeHeaderMalformed)
	text("version-string", `version is the string "5".`, hrep(`"version":5`, `"version":"5"`), mirrorenv.CodeHeaderMalformed)
	text("version-zero", "version is 0.", hrep(`"version":5`, `"version":0`), mirrorenv.CodeHeaderMalformed)
	text("version-float", "version is 5.0.", hrep(`"version":5`, `"version":5.0`), mirrorenv.CodeHeaderMalformed)
	text("version-exponent", "version is 5e0.", hrep(`"version":5`, `"version":5e0`), mirrorenv.CodeHeaderMalformed)
	text("version-unsafe-integer", "version is 2^53.", hrep(`"version":5`, `"version":9007199254740992`), mirrorenv.CodeHeaderMalformed)
	text("v-zero", "v is 0: below the format minimum of 1 (v = 2 is a step 3 case).", hrep(`"v":1,`, `"v":0,`), mirrorenv.CodeHeaderMalformed)
	text("major-zero", "mirror_schema_major is 0.", hrep(`"mirror_schema_major":1`, `"mirror_schema_major":0`), mirrorenv.CodeHeaderMalformed)
	text("minor-1001", "mirror_schema_minor is 1001.", hrep(`"mirror_schema_minor":0`, `"mirror_schema_minor":1001`), mirrorenv.CodeHeaderMalformed)
	text("content-length-one", "content_length is 1.", hrep(length, `"content_length":1`), mirrorenv.CodeHeaderMalformed)
	text("content-length-over-64-mib", "content_length is 64 MiB + 1.", hrep(length, `"content_length":67108865`), mirrorenv.CodeHeaderMalformed)
	text("created-at-negative", "created_at_ms is -1.", hrep(`"created_at_ms":1790000000000`, `"created_at_ms":-1`), mirrorenv.CodeHeaderMalformed)
	text("nonce-short", "The nonce is 11 bytes.", hrep(nonce, `"nonce":"`+specenc.EncodeB64(scalar("content nonce")[:11])+`"`), mirrorenv.CodeHeaderMalformed)
	text("nonce-padded", "The nonce text carries = padding.", hrep(nonce, nonce[:len(nonce)-1]+`="`), mirrorenv.CodeHeaderMalformed)
	text("phone-key-id-short", "phone_signing_key_id is 31 bytes.", hrep(phoneKeyID, specenc.EncodeB64(keyIDBytes(s.k.phoneSigning)[:31])), mirrorenv.CodeHeaderMalformed)
	text("installation-id-uppercase", "installation_id is upper-case.", hrep(installationID, upper), mirrorenv.CodeHeaderMalformed)
	text("protocol-uppercase", "protocol has upper-case letters: outside [a-z0-9-].", hrep(`"ln-web-mirror"`, `"LN-WEB-MIRROR"`), mirrorenv.CodeHeaderMalformed)
	text("protocol-empty", "protocol is empty.", hrep(`"ln-web-mirror"`, `""`), mirrorenv.CodeHeaderMalformed)
	text("recipients-not-an-array", "recipients is an object.", func(string) string { return strings.TrimSuffix(prefix, "[") + "{}" + strings.TrimPrefix(suffix, "]") }, mirrorenv.CodeHeaderMalformed)
	text("recipients-empty", "recipients is an empty array.", func(string) string { return prefix + suffix }, mirrorenv.CodeHeaderMalformed)
	text("recipient-unknown-member", "A recipient has an extra member.", hrep(`"enc":`, `"x":1,"enc":`), mirrorenv.CodeHeaderMalformed)
	text("recipient-missing-member", "A recipient lacks wrapped_key.", func(h string) string {
		i := strings.Index(h, `,"wrapped_key":"`)
		j := strings.Index(h[i+16:], `"`) + i + 17

		return h[:i] + h[j:]
	}, mirrorenv.CodeHeaderMalformed)
	text("recipient-device-id-uppercase", "A recipient's device ID is upper-case.", hrep(deviceA, strings.ToUpper(deviceA)), mirrorenv.CodeHeaderMalformed)
	with("recipients-17", "Seventeen recipients: canonical, sorted and unique, one over the limit.", func(h *mirrorenv.Header) { h.Recipients = fakeRecipients(17) }, mirrorenv.CodeHeaderMalformed)
	with("recipients-duplicate-key-id", "Two recipients with the same key ID and different device IDs.", func(h *mirrorenv.Header) {
		h.Recipients[1].BrowserRecipientKeyID = h.Recipients[0].BrowserRecipientKeyID
	}, mirrorenv.CodeHeaderMalformed)
	with("recipients-duplicate-device-id", "Two recipients with the same device ID and different keys.", func(h *mirrorenv.Header) {
		h.Recipients[1].BrowserDeviceID = h.Recipients[0].BrowserDeviceID
	}, mirrorenv.CodeHeaderMalformed)
	with("recipient-enc-64-bytes", "A recipient's enc is 64 bytes.", func(h *mirrorenv.Header) { h.Recipients[0].Enc = h.Recipients[0].Enc[:64] }, mirrorenv.CodeHeaderMalformed)
	with("recipient-wrapped-key-49-bytes", "A recipient's wrapped_key is 49 bytes.", func(h *mirrorenv.Header) {
		h.Recipients[0].WrappedKey = append(append([]byte(nil), h.Recipients[0].WrappedKey...), 0)
	}, mirrorenv.CodeHeaderMalformed)
	with("recipients-16-accepted-shape", "Sixteen fake recipients are well formed: the reader fails later, at step 7, because it is none of them.", func(h *mirrorenv.Header) { h.Recipients = fakeRecipients(16) }, mirrorenv.CodeRecipientMissing)

	// Step 2, phase (b): header.not_canonical.
	text("whitespace", "A space after the opening brace.", hrep(`{"content_length"`, `{ "content_length"`), mirrorenv.CodeHeaderNotCanonical)
	text("escaped-character", "A JSON escape for the hyphen in the protocol value.", hrep(`"ln-web-mirror"`, `"ln`+string(rune(92))+`u002dweb-mirror"`), mirrorenv.CodeHeaderNotCanonical)
	text("reordered-members", "version first: the same values in another member order.", func(h string) string {
		return `{"version":5,` + strings.TrimSuffix(h, `,"version":5}`)[1:] + `}`
	}, mirrorenv.CodeHeaderNotCanonical)
	text("duplicate-member", "version appears twice with the same value.", func(h string) string { return strings.TrimSuffix(h, "}") + `,"version":5}` }, mirrorenv.CodeHeaderNotCanonical)
	text("recipients-unsorted", "The two recipients in descending key ID order.", func(string) string {
		return joinRecipients(prefix, []string{entries[1], entries[0]}, suffix)
	}, mirrorenv.CodeHeaderNotCanonical)
	text("duplicate-member-with-a-format-error", "version appears twice and the last occurrence is 0: phase (a) fails first, so the code is header.malformed.", func(h string) string {
		return strings.TrimSuffix(h, "}") + `,"version":0}`
	}, mirrorenv.CodeHeaderMalformed)

	// Step 3: header.unsupported.
	text("v-two", "v is 2.", hrep(`"v":1,`, `"v":2,`), mirrorenv.CodeHeaderUnsupported)
	text("major-two", "mirror_schema_major is 2.", hrep(`"mirror_schema_major":1`, `"mirror_schema_major":2`), mirrorenv.CodeHeaderUnsupported)
	text("protocol-other", "protocol is ln-web-other.", hrep(`"ln-web-mirror"`, `"ln-web-other"`), mirrorenv.CodeHeaderUnsupported)
}

func fakeRecipients(n int) []mirrorenv.Recipient {
	var out []mirrorenv.Recipient
	for i := 0; i < n; i++ {
		id := specenc.KeyID([]byte(fmt.Sprintf("fake recipient %d", i)))
		out = append(out, mirrorenv.Recipient{
			BrowserDeviceID:       fmt.Sprintf("22222222-0000-4000-8000-%012d", i),
			BrowserRecipientKeyID: id[:], Enc: append([]byte{4}, make([]byte, 64)...), WrappedKey: make([]byte, 48),
		})
	}
	sortRecipients(out)

	return out
}

func (s *suite) readerCases() {
	pinned := func(f func(*pinsSpec)) func(*readerSpec) { return func(r *readerSpec) { f(&r.Pins) } }
	build := func(b envBuild) *built { return mustBuild(b) }
	small := s.smallBase()
	s.addOf("header-wrong-installation", "The reader pinned another installation ID.", "small-v5",
		pinned(func(p *pinsSpec) { p.InstallationID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef" }), fail(mirrorenv.CodeWrongInstallation))
	s.addOf("header-wrong-phone-key", "The reader pinned another phone signing key.", "small-v5",
		pinned(func(p *pinsSpec) { p.PhoneSigningPublicKey = s.k.otherPhoneSigning.Public }), fail(mirrorenv.CodeWrongPhoneKey))

	// Step 5: signature.invalid.
	altered := small
	altered.createdAt = baseTime + 1
	alteredHeader := build(altered).header
	headerSwap := small
	headerSwap.envEdit = func(e []byte) []byte {
		out := append([]byte(nil), e...)
		copy(out[12:], alteredHeader) // same length, still canonical: only the signature is now wrong

		return out
	}
	s.add("signature-over-a-modified-header", "The header carries created_at_ms + 1 but the signature covers the original header.", build(headerSwap), nil, fail(mirrorenv.CodeSignatureInvalid))
	flip := func(at func(e []byte) int) func([]byte) []byte {
		return func(e []byte) []byte {
			out := append([]byte(nil), e...)
			out[at(out)] ^= 1

			return out
		}
	}
	flipCT := small
	flipCT.envEdit = flip(func(e []byte) int { return 12 + len(alteredHeader) + 4 + 3 })
	s.add("signature-ciphertext-byte-flipped", "One ciphertext byte flipped after signing.", build(flipCT), nil, fail(mirrorenv.CodeSignatureInvalid))
	flipSig := small
	flipSig.envEdit = flip(func(e []byte) int { return len(e) - 5 })
	s.add("signature-byte-flipped", "One signature byte flipped.", build(flipSig), nil, fail(mirrorenv.CodeSignatureInvalid))
	foreign := small
	foreign.signer = s.k.otherPhoneSigning.ecdsaKey()
	s.add("signature-by-another-key", "Signed with a key other than the one the header names and the reader pinned.", build(foreign), nil, fail(mirrorenv.CodeSignatureInvalid))
	zero := small
	zero.envEdit = func(e []byte) []byte { return append(append([]byte(nil), e[:len(e)-64]...), make([]byte, 64)...) }
	s.add("signature-all-zero", "r = 0 and s = 0.", build(zero), nil, fail(mirrorenv.CodeSignatureInvalid))
	order := small
	order.envEdit = func(e []byte) []byte {
		n := elliptic.P256().Params().N.Bytes()

		return append(append(append([]byte(nil), e[:len(e)-64]...), n...), n...)
	}
	s.add("signature-r-and-s-equal-the-group-order", "r = s = n: out of range.", build(order), nil, fail(mirrorenv.CodeSignatureInvalid))

	// Step 6.
	s.addOf("version-rollback", "The reader has seen version 6; this is version 5.", "small-v5",
		func(r *readerSpec) { r.State = stateSpec{HighestVersion: 6} }, fail(mirrorenv.CodeVersionRollback))
	s.addOf("version-replay", "The reader has version 5 cached as small-v5; this envelope is version 5 with different bytes.", "small-v5-other",
		func(r *readerSpec) { r.State = stateSpec{5, "small-v5"} }, fail(mirrorenv.CodeVersionReplay))

	// Step 7.
	s.addOf("recipient-missing-not-a-recipient", "Browser C is not in the envelope.", "small-v5",
		func(r *readerSpec) { r.Identity = identitySpec{"C", deviceC} }, fail(mirrorenv.CodeRecipientMissing))
	s.addOf("recipient-missing-device-id-differs", "The reader holds browser A's key but names browser B's device ID: the key ID matches an entry, the device ID does not.", "small-v5",
		func(r *readerSpec) { r.Identity = identitySpec{"A", deviceB} }, fail(mirrorenv.CodeRecipientMissing))
	s.addOf("recipient-missing-key-differs", "The reader names browser A's device ID but holds browser C's key: the device ID matches an entry, the key ID does not.", "small-v5",
		func(r *readerSpec) { r.Identity = identitySpec{"C", deviceA} }, fail(mirrorenv.CodeRecipientMissing))
}

func (s *suite) cryptoCases() {
	wrongVersion := s.smallBase()
	wrongVersion.wrapVersion = 99
	s.add("recipient-open-failed-aad-has-another-version", "The key wraps were sealed with version 99 in their AAD; the header says 5.", mustBuild(wrongVersion), nil, fail(mirrorenv.CodeRecipientOpenFailed))
	flipWrapped := s.smallBase()
	flipWrapped.headerEdit = func(h *mirrorenv.Header) {
		for i := range h.Recipients {
			if h.Recipients[i].BrowserDeviceID == deviceA {
				w := append([]byte(nil), h.Recipients[i].WrappedKey...)
				w[0] ^= 1
				h.Recipients[i].WrappedKey = w
			}
		}
	}
	s.add("recipient-open-failed-wrapped-key-flipped", "One byte of browser A's wrapped_key changed (re-signed).", mustBuild(flipWrapped), nil, fail(mirrorenv.CodeRecipientOpenFailed))
	swapEnc := s.smallBase()
	swapEnc.headerEdit = func(h *mirrorenv.Header) {
		h.Recipients[0].Enc, h.Recipients[1].Enc = h.Recipients[1].Enc, h.Recipients[0].Enc
	}
	s.add("recipient-open-failed-enc-swapped", "The two recipients' enc values swapped.", mustBuild(swapEnc), nil, fail(mirrorenv.CodeRecipientOpenFailed))

	tag := s.smallBase()
	tag.cipherEdit = func(c []byte) []byte { out := append([]byte(nil), c...); out[len(out)-1] ^= 1; return out }
	s.add("content-open-failed-tag-flipped", "The last byte of the content tag flipped, then validly signed.", mustBuild(tag), nil, fail(mirrorenv.CodeContentOpenFailed))
	aad := s.smallBase()
	otherHeader := s.smallBase()
	otherHeader.createdAt = baseTime + 1
	aad.aadHeader = mustBuild(otherHeader).header
	s.add("content-open-failed-aad-is-another-header", "The content was sealed with the AAD of another header.", mustBuild(aad), nil, fail(mirrorenv.CodeContentOpenFailed))
	key := s.smallBase()
	key.cipherKey = scalar("another content key")
	s.add("content-open-failed-another-key", "The content was sealed under a key other than the wrapped one.", mustBuild(key), nil, fail(mirrorenv.CodeContentOpenFailed))
}

func (s *suite) contentCases() {
	content := s.m.small.bytes
	good, _ := mirrorenv.Deflate(content)
	with := func(name, desc string, mod func(*envBuild), code string) {
		b := s.smallBase()
		mod(&b)
		s.add(name, desc, mustBuild(b), nil, fail(code))
	}
	with("inflate-invalid-data", "The compressed bytes are not DEFLATE.", func(b *envBuild) { b.compressed = []byte{0xff, 0xff, 0xff, 0xff, 0xff} }, mirrorenv.CodeContentInflateFailed)
	with("inflate-cut-before-the-final-block", "The stream ends before its final block.", func(b *envBuild) { b.compressed = good[:len(good)-3] }, mirrorenv.CodeContentInflateFailed)
	with("inflate-trailing-byte", "One byte after the final block.", func(b *envBuild) { b.compressed = append(append([]byte(nil), good...), 0) }, mirrorenv.CodeContentInflateFailed)
	with("length-one-byte-short", "content_length is one more than the stream inflates to.", func(b *envBuild) { b.contentLength = int64(len(content)) + 1 }, mirrorenv.CodeContentLengthMiss)
	with("length-one-byte-over", "The stream inflates to one byte more than content_length.", func(b *envBuild) { b.contentLength = int64(len(content)) - 1 }, mirrorenv.CodeContentLengthMiss)
	bomb, _ := mirrorenv.Deflate(make([]byte, 50<<20))
	with("length-decompression-bomb", "content_length is 1 MiB and the stream inflates to 50 MiB: the reader stops at 1 MiB + 1 bytes.", func(b *envBuild) { b.compressed = bomb; b.contentLength = 1 << 20 }, mirrorenv.CodeContentLengthMiss)
	notObject := []byte(`[1,2]`)
	with("content-not-an-object", "The content is a JSON array.", func(b *envBuild) { b.content = notObject }, "mirror.malformed")
}
