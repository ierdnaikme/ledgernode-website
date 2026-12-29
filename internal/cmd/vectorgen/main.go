// Command vectorgen deterministically rebuilds the shared test vectors in spec/vectors. It is a
// development tool and never ships in the lnweb image: lnweb must not import anything under
// internal/cmd. Nothing here reads the clock or the system's randomness, so a second run gives the
// same bytes.
//
// spec/vectors/reports-v1.json is written by hand (M4) and is left alone.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	out := flag.String("out", "spec/vectors", "vector output directory")
	flag.Parse()
	if err := generate(*out); err != nil {
		fmt.Fprintln(os.Stderr, "vectorgen:", err)
		os.Exit(1)
	}
}

// file is one output file. Depth is how many JSON nesting levels get their own lines; deeper
// values are written compactly, so a table row is one line.
type file struct {
	name  string
	value any
	depth int
}

func generate(dir string) error {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	k := newKeys()
	pair, claim, err := buildPairing(k)
	if err != nil {
		return err
	}
	hpkeFile, err := buildHPKE(k)
	if err != nil {
		return err
	}
	m, err := buildMirrors()
	if err != nil {
		return err
	}
	env, err := buildEnvelopes(k, m)
	if err != nil {
		return err
	}
	rej, err := buildMirrorRejections(m)
	if err != nil {
		return err
	}
	for _, key := range fixtureKeys {
		if !bytes.Contains(m.v11.bytes, []byte(key)) {
			return fmt.Errorf("the proposals refer to %s, which mirror-1.1.json does not hold", key)
		}
	}
	m.v12, err = buildMirror12(m)
	if err != nil {
		return err
	}
	rej12, err := buildMirrorRejections12()
	if err != nil {
		return err
	}
	m.v13, err = buildMirror13(m)
	if err != nil {
		return err
	}
	rej13, err := buildMirrorRejections13()
	if err != nil {
		return err
	}
	m.v15, err = buildMirror15(m)
	if err != nil {
		return err
	}
	rej15, err := buildMirrorRejections15()
	if err != nil {
		return err
	}
	changes, err := buildChangeProposals()
	if err != nil {
		return err
	}
	inbox, err := buildItems(k)
	if err != nil {
		return err
	}
	proposals, err := buildProposals()
	if err != nil {
		return err
	}
	fileVectors, err := buildFiles()
	if err != nil {
		return err
	}
	withdrawals, err := buildWithdrawals()
	if err != nil {
		return err
	}
	files := []file{
		{"keys.json", k.file(), 4},
		{"claim-v1.json", claim, 3},
		{"pair-v1.json", pair, 3},
		{"hpke-v1.json", hpkeFile, 3},
		{"mirror-1.0.json", m.v10, 4},
		{"mirror-1.1.json", m.v11, 4},
		{"envelope-v1.json", env, 3},
		{"mirror-rejections-v1.json", rej, 3},
		{"api-errors-v1.json", buildAPIErrors(), 3},
		{"inbox-v1.json", inbox, 3},
		{"proposal-v1.json", proposals, 3},
		{"currency-exponents-v1.json", buildExponents(), 3},
		{"mirror-1.2.json", m.v12, 4},
		{"mirror-rejections-1.2.json", rej12, 3},
		{"proposal-changes-v1.json", changes, 3},
		{"mirror-1.3.json", m.v13, 4},
		{"mirror-rejections-1.3.json", rej13, 3},
		{"file-v1.json", fileVectors, 3},
		{"mirror-1.5.json", m.v15, 4},
		{"mirror-rejections-1.5.json", rej15, 3},
		{"withdraw-v1.json", withdrawals, 3},
	}
	for _, f := range files {
		raw, err := marshal(f.value)
		if err != nil {
			return fmt.Errorf("%s: %w", f.name, err)
		}
		if err := os.WriteFile(filepath.Join(dir, f.name), indent(raw, f.depth), 0o600); err != nil {
			return err
		}
	}

	return nil
}

// marshal writes compact JSON without HTML escaping.
func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}

	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// indent lays out compact JSON with a newline and two spaces per level down to depth, and leaves
// everything deeper compact. Strings are copied untouched.
func indent(compact []byte, depth int) []byte {
	var out bytes.Buffer
	level := 0
	inString, escaped := false, false
	newline := func() {
		out.WriteByte('\n')
		for i := 0; i < level; i++ {
			out.WriteString("  ")
		}
	}
	for i := 0; i < len(compact); i++ {
		c := compact[i]
		if inString {
			out.WriteByte(c)
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				inString = false
			}

			continue
		}
		switch c {
		case '"':
			inString = true
			out.WriteByte(c)
		case '{', '[':
			out.WriteByte(c)
			level++
			if compact[i+1] != '}' && compact[i+1] != ']' && level <= depth {
				newline()
			}
		case '}', ']':
			broken := compact[i-1] != '{' && compact[i-1] != '[' && level <= depth
			level--
			if broken {
				newline()
			}
			out.WriteByte(c)
		case ',':
			out.WriteByte(c)
			if level <= depth {
				newline()
			}
		case ':':
			if level <= depth {
				out.WriteString(": ")
			} else {
				out.WriteByte(c)
			}
		default:
			out.WriteByte(c)
		}
	}
	out.WriteByte('\n')

	return out.Bytes()
}
