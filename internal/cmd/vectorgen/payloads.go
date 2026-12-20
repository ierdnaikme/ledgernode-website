package main

import (
	"fmt"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// payloadCase is one claim or pairing case. Input is the exact text a reader gets.
type payloadCase struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Kind        string         `json:"kind"`
	Input       string         `json:"input"`
	Options     map[string]any `json:"options,omitempty"`
	Expect      payloadExpect  `json:"expect"`
}

type payloadExpect struct {
	OK     bool           `json:"ok"`
	Code   string         `json:"code,omitempty"`
	Fields map[string]any `json:"fields,omitempty"`
}

// textEdit changes a valid text and says which code the result must give.
type textEdit struct {
	name, desc string
	apply      func(string) string
	code       string
	options    map[string]any
}

func replace(old, new string) func(string) string {
	return func(s string) string {
		if !strings.Contains(s, old) {
			panic(fmt.Sprintf("vectorgen: %q not in %q", old, s))
		}

		return strings.Replace(s, old, new, 1)
	}
}

func whole(s string) func(string) string { return func(string) string { return s } }

func suffix(add string) func(string) string { return func(s string) string { return s + add } }

// endAdd adds a member text before the closing brace.
func endAdd(member string) func(string) string {
	return func(s string) string { return strings.TrimSuffix(s, "}") + "," + member + "}" }
}

// structural edits apply to any payload that ends with "v":1}.
func structuralEdits(withV bool) []textEdit {
	edits := []textEdit{
		{"not-json", "Not JSON.", whole("nope"), webpair.CodeMalformed, nil},
		{"empty", "Empty input.", whole(""), webpair.CodeMalformed, nil},
		{"array", "A JSON array.", whole("[]"), webpair.CodeMalformed, nil},
		{"trailing-data", "A second value after the object.", suffix(" {}"), webpair.CodeMalformed, nil},
		{"byte-order-mark", "A UTF-8 byte order mark.", func(s string) string { return "\ufeff" + s }, webpair.CodeMalformed, nil},
		{"unknown-member", "One member that the payload does not define.", endAdd(`"x":1`), webpair.CodeMalformed, nil},
	}
	if withV {
		edits = append(edits,
			textEdit{"duplicate-member", "The member v appears twice, with the same value.", endAdd(`"v":1`), webpair.CodeMalformed, nil},
			textEdit{"missing-member", "The member v is missing.", replace(`,"v":1`, ""), webpair.CodeMalformed, nil},
			textEdit{"v-float", "v is 1.0.", replace(`"v":1`, `"v":1.0`), webpair.CodeMalformed, nil},
			textEdit{"v-exponent", "v is 1e0.", replace(`"v":1`, `"v":1e0`), webpair.CodeMalformed, nil},
			textEdit{"v-string", `v is the string "1".`, replace(`"v":1`, `"v":"1"`), webpair.CodeMalformed, nil},
			textEdit{"v-minus-zero", "v is -0.", replace(`"v":1`, `"v":-0`), webpair.CodeMalformed, nil},
			textEdit{"v-zero", "v is 0.", replace(`"v":1`, `"v":0`), webpair.CodeUnsupported, nil},
			textEdit{"v-two", "v is 2.", replace(`"v":1`, `"v":2`), webpair.CodeUnsupported, nil},
			textEdit{"v-beyond-safe-integer", "v is 2^53.", replace(`"v":1`, `"v":9007199254740992`), webpair.CodeMalformed, nil},
		)
	}

	return edits
}

func protocolEdit(old, other string) textEdit {
	return textEdit{"protocol-" + other, "The protocol string is " + other + ".", replace(`"protocol":"`+old+`"`, `"protocol":"`+other+`"`), webpair.CodeUnsupported, nil}
}

// upperFirstMember renames the first member with a capital letter.
func upperFirstMember(s string) string {
	return "{\"" + strings.ToUpper(s[2:3]) + s[3:]
}

// b64Edits are the bad variants of a 32-byte canonical base64url value.
func b64Edits(member, value, code string) []textEdit {
	last := value[len(value)-1]
	alphabet := "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	index := strings.IndexByte(alphabet, last)
	noncanonical := string(alphabet[(index&^3)+1]) // low two bits set: non-zero trailing bits
	swap := func(old, new string) func(string) string {
		return replace(`"`+member+`":"`+old+`"`, `"`+member+`":"`+new+`"`)
	}

	return []textEdit{
		{member + "-short", member + " is one character short.", swap(value, value[:len(value)-1]), code, nil},
		{member + "-long", member + " has one character too many.", swap(value, value+"A"), code, nil},
		{member + "-padded", member + " carries = padding.", swap(value, value+"="), code, nil},
		{member + "-standard-alphabet", member + " uses + from the standard alphabet.", swap(value, "+"+value[1:]), code, nil},
		{member + "-trailing-bits", member + " has non-zero trailing bits.", swap(value, value[:len(value)-1]+noncanonical), code, nil},
		{member + "-empty", member + " is empty.", swap(value, ""), code, nil},
	}
}

// keyEdits are the bad variants of a public key.
func keyEdits(member, value string) []textEdit {
	swap := func(new string) func(string) string {
		return replace(`"`+member+`":"`+value+`"`, `"`+member+`":"`+new+`"`)
	}
	compressed := append([]byte{0x02}, make([]byte, 32)...)
	offCurve := make([]byte, 65)
	offCurve[0], offCurve[32], offCurve[64] = 0x04, 1, 1
	wrongPrefix := append([]byte{0x05}, make([]byte, 64)...)
	raw, _ := specenc.DecodeB64(value, 65)

	return []textEdit{
		{member + "-zero-point", member + " is 65 zero bytes.", swap(specenc.EncodeB64(make([]byte, 65))), webpair.CodeBadKey, nil},
		{member + "-compressed", member + " is a 33-byte compressed point.", swap(specenc.EncodeB64(compressed)), webpair.CodeBadKey, nil},
		{member + "-off-curve", member + " is an uncompressed point that is not on the curve.", swap(specenc.EncodeB64(offCurve)), webpair.CodeBadKey, nil},
		{member + "-wrong-prefix", member + " starts with 0x05.", swap(specenc.EncodeB64(wrongPrefix)), webpair.CodeBadKey, nil},
		{member + "-64-bytes", member + " is one byte short.", swap(specenc.EncodeB64(raw[:64])), webpair.CodeBadKey, nil},
		{member + "-padded", member + " carries = padding.", swap(value + "="), webpair.CodeBadKey, nil},
		{member + "-empty", member + " is empty.", swap(""), webpair.CodeBadKey, nil},
	}
}

func originEdits(member, value string) []textEdit {
	swap := func(new string) func(string) string {
		return replace(`"`+member+`":"`+value+`"`, `"`+member+`":"`+new+`"`)
	}
	bad := []struct{ name, origin string }{
		{"http", "http://ln-web.example.ts.net"}, {"uppercase", "https://LN-WEB.example.ts.net"},
		{"trailing-slash", value + "/"}, {"port", value + ":443"}, {"path", value + "/app"},
		{"userinfo", "https://user@ln-web.example.ts.net"}, {"no-dot", "https://localhost"},
		{"trailing-dot", value + "."}, {"empty-label", "https://ln-web..example.ts.net"},
		{"loopback-without-the-test-option", "http://localhost:8080"}, {"empty", ""},
	}
	var out []textEdit
	for _, b := range bad {
		out = append(out, textEdit{member + "-" + b.name, member + " is " + b.origin + ".", swap(b.origin), webpair.CodeBadOrigin, nil})
	}

	return out
}

func labelEdits(member, value string) []textEdit {
	swap := func(new string) func(string) string {
		return replace(`"`+member+`":"`+value+`"`, `"`+member+`":"`+new+`"`)
	}
	bad := []struct{ name, label string }{
		{"empty", ""}, {"leading-space", " Safari on Mac"}, {"trailing-space", "Safari on Mac "},
		{"tab", `Safari\tMac`}, {"non-ascii", "Safari on Mac\u00e9"}, {"65-bytes", strings.Repeat("x", 65)},
		{"del", `Safari\u007f`},
	}
	var out []textEdit
	for _, b := range bad {
		out = append(out, textEdit{member + "-" + b.name, member + " is not a valid label.", swap(b.label), webpair.CodeBadLabel, nil})
	}

	return out
}

func idEdits(member, value, code string) []textEdit {
	swap := func(new string) func(string) string {
		return replace(`"`+member+`":"`+value+`"`, `"`+member+`":"`+new+`"`)
	}

	return []textEdit{
		{member + "-uppercase", member + " is upper-case UUID text.", swap(strings.ToUpper(value)), code, nil},
		{member + "-no-hyphens", member + " has no hyphens.", swap(strings.ReplaceAll(value, "-", "")), code, nil},
		{member + "-short", member + " is one character short.", swap(value[:len(value)-1]), code, nil},
		{member + "-not-hex", member + " has a non-hex character.", swap(value[:35] + "g"), code, nil},
		{member + "-empty", member + " is empty.", swap(""), code, nil},
	}
}

// reject turns edits into rejection cases of one kind.
func reject(kind, prefix, base string, edits ...[]textEdit) []payloadCase {
	var out []payloadCase
	for _, group := range edits {
		for _, e := range group {
			out = append(out, payloadCase{
				Name: prefix + "-" + e.name, Description: e.desc, Kind: kind, Input: e.apply(base), Options: e.options,
				Expect: payloadExpect{Code: e.code},
			})
		}
	}

	return out
}

func accept(kind, name, desc, input string, opts map[string]any, fields map[string]any) payloadCase {
	return payloadCase{Name: name, Description: desc, Kind: kind, Input: input, Options: opts, Expect: payloadExpect{OK: true, Fields: fields}}
}
