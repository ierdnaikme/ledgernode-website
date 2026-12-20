package mirrorschema

import (
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
)

// Opened is the result of OpenEnvelope: what mirrorenv.Open returns, plus the validated content.
// When OpenEnvelope fails after step 5, the embedded Header is still set, because the browser
// stores the highest version seen once step 5 has passed.
type Opened struct {
	*mirrorenv.Opened
	// Mirror is nil when the envelope was a no-op.
	Mirror *Content
}

// OpenEnvelope runs the whole validation order. Steps 1 to 10 are mirrorenv.Open. Step 11 parses
// the content under the minor rule (mirror.malformed) and loads it into SQLite
// (mirror.constraint). readerMinor is the highest minor the caller reads (SupportedMinor in
// production). The caller compares anchors with CompareAnchors. The dependency runs this way so
// that a server linking mirrorenv does not carry the content parser.
func OpenEnvelope(env []byte, pins mirrorenv.Pins, self mirrorenv.Self, state mirrorenv.State, readerMinor int) (*Opened, error) {
	opened, err := mirrorenv.Open(env, pins, self, state)
	if opened == nil {
		return nil, err
	}
	out := &Opened{Opened: opened}
	if err != nil || opened.NoOp {
		return out, err
	}
	mirror, err := Parse(opened.Content, int(opened.Header.SchemaMinor), readerMinor)
	if err != nil {
		return out, err
	}
	if err := Load(mirror); err != nil {
		return out, err
	}
	out.Mirror = mirror

	return out, nil
}
