package specenc

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// MaxIntegerMagnitude is 2^53 - 1, the largest integer a JSON number may carry in these specs.
const MaxIntegerMagnitude = 1<<53 - 1

// Kind is the type of a parsed JSON value.
type Kind uint8

// The JSON value kinds.
const (
	Null Kind = iota
	Bool
	Number
	String
	Array
	Object
)

// Member is one name and value of a parsed object. Objects keep every member, duplicates included,
// in source order.
type Member struct {
	Name string
	Val  Value
}

// Value is a parsed JSON value. Str holds a string's text, or a number's exact source literal, so
// that 1.0, 1e3 and -0 stay visible.
type Value struct {
	Kind    Kind
	Str     string
	Bool    bool
	Arr     []Value
	Members []Member
}

// ErrSyntax is returned for invalid JSON, invalid UTF-8, a byte order mark, trailing data or
// nesting deeper than maxDepth.
var ErrSyntax = errors.New("specenc: invalid JSON")

const maxDepth = 16

// ParseJSON parses exactly one JSON value and rejects anything after it. Duplicate members are
// kept, so the caller decides what they mean. A BOM is a syntax error.
func ParseJSON(data []byte) (Value, error) {
	if !utf8.Valid(data) {
		return Value{}, ErrSyntax
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	v, err := parseValue(dec, 0)
	if err != nil {
		return Value{}, ErrSyntax
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Value{}, ErrSyntax
	}

	return v, nil
}

func parseValue(dec *json.Decoder, depth int) (Value, error) {
	if depth > maxDepth {
		return Value{}, ErrSyntax
	}
	tok, err := dec.Token()
	if err != nil {
		return Value{}, err
	}

	return parseFrom(dec, tok, depth)
}

func parseFrom(dec *json.Decoder, tok json.Token, depth int) (Value, error) {
	switch t := tok.(type) {
	case nil:
		return Value{Kind: Null}, nil
	case bool:
		return Value{Kind: Bool, Bool: t}, nil
	case json.Number:
		return Value{Kind: Number, Str: t.String()}, nil
	case string:
		return Value{Kind: String, Str: t}, nil
	case json.Delim:
		if t == '[' {
			return parseArray(dec, depth)
		}
		if t == '{' {
			return parseObject(dec, depth)
		}
	}

	return Value{}, ErrSyntax
}

func parseArray(dec *json.Decoder, depth int) (Value, error) {
	out := Value{Kind: Array, Arr: []Value{}}
	for dec.More() {
		item, err := parseValue(dec, depth+1)
		if err != nil {
			return Value{}, err
		}
		out.Arr = append(out.Arr, item)
	}
	if _, err := dec.Token(); err != nil {
		return Value{}, err
	}

	return out, nil
}

func parseObject(dec *json.Decoder, depth int) (Value, error) {
	out := Value{Kind: Object}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return Value{}, err
		}
		name, ok := key.(string)
		if !ok {
			return Value{}, ErrSyntax
		}
		val, err := parseValue(dec, depth+1)
		if err != nil {
			return Value{}, err
		}
		out.Members = append(out.Members, Member{Name: name, Val: val})
	}
	if _, err := dec.Token(); err != nil {
		return Value{}, err
	}

	return out, nil
}

// HasDuplicates reports whether any object at any depth repeats a member name.
func (v Value) HasDuplicates() bool {
	switch v.Kind {
	case Object:
		seen := make(map[string]struct{}, len(v.Members))
		for _, m := range v.Members {
			if _, dup := seen[m.Name]; dup {
				return true
			}
			seen[m.Name] = struct{}{}
			if m.Val.HasDuplicates() {
				return true
			}
		}
	case Array:
		for _, e := range v.Arr {
			if e.HasDuplicates() {
				return true
			}
		}
	}

	return false
}

// Get returns the last member with the name, as JSON.parse would.
func (v Value) Get(name string) (Value, bool) {
	for i := len(v.Members) - 1; i >= 0; i-- {
		if v.Members[i].Name == name {
			return v.Members[i].Val, true
		}
	}

	return Value{}, false
}

// HasExactly reports whether the object's set of member names equals names. Duplicates collapse.
func (v Value) HasExactly(names ...string) bool {
	if v.Kind != Object {
		return false
	}
	want := make(map[string]struct{}, len(names))
	for _, n := range names {
		want[n] = struct{}{}
	}
	got := make(map[string]struct{}, len(v.Members))
	for _, m := range v.Members {
		if _, ok := want[m.Name]; !ok {
			return false
		}
		got[m.Name] = struct{}{}
	}

	return len(got) == len(want)
}

// Int reads a JSON integer: no fraction, no exponent, no "-0", and within plus or minus 2^53 - 1.
func (v Value) Int() (int64, bool) {
	if v.Kind != Number {
		return 0, false
	}
	s := v.Str
	digits := strings.TrimPrefix(s, "-")
	if digits == "" || strings.IndexFunc(digits, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return 0, false
	}
	if len(digits) > 1 && digits[0] == '0' || s == "-0" {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n > MaxIntegerMagnitude || n < -MaxIntegerMagnitude {
		return 0, false
	}

	return n, true
}

// IntMember reads the named member as an integer within [lo, hi]. It is false when the member is
// missing, is not a JSON integer (see Int) or is out of range.
func (v Value) IntMember(name string, lo, hi int64) (int64, bool) {
	m, _ := v.Get(name)
	n, ok := m.Int()

	return n, ok && n >= lo && n <= hi
}

// StringMember reads the named member as a string. It is false when the member is missing or is
// not a string.
func (v Value) StringMember(name string) (string, bool) {
	m, _ := v.Get(name)

	return m.Str, m.Kind == String
}

// BinaryMember reads the named member as canonical base64url of exactly n bytes.
func (v Value) BinaryMember(name string, n int) ([]byte, bool) {
	s, ok := v.StringMember(name)
	if !ok {
		return nil, false
	}

	return DecodeB64(s, n)
}

// JSONString encodes a string with the escapes JSON requires and no HTML escaping.
func JSONString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)

	return strings.TrimSuffix(buf.String(), "\n")
}

// ObjectBuilder writes a compact JSON object with members in the order they are added. Callers add
// them in ASCII byte order of the names, which is the canonical order.
type ObjectBuilder struct {
	buf   bytes.Buffer
	count int
}

func (b *ObjectBuilder) name(n string) {
	if b.count == 0 {
		b.buf.WriteByte('{')
	} else {
		b.buf.WriteByte(',')
	}
	b.count++
	b.buf.WriteString(JSONString(n))
	b.buf.WriteByte(':')
}

// Str adds a string member.
func (b *ObjectBuilder) Str(n, v string) *ObjectBuilder {
	b.name(n)
	b.buf.WriteString(JSONString(v))

	return b
}

// Int adds an integer member.
func (b *ObjectBuilder) Int(n string, v int64) *ObjectBuilder {
	b.name(n)
	b.buf.WriteString(strconv.FormatInt(v, 10))

	return b
}

// Raw adds a member whose value is already JSON text.
func (b *ObjectBuilder) Raw(n string, v []byte) *ObjectBuilder {
	b.name(n)
	b.buf.Write(v)

	return b
}

// Bytes closes the object and returns its text.
func (b *ObjectBuilder) Bytes() []byte {
	if b.count == 0 {
		return []byte("{}")
	}

	return append(b.buf.Bytes(), '}')
}
