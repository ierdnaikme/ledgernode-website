package main

import (
	"fmt"

	"github.com/ierdnaikme/ledgernode-website/internal/mirrorenv"
	"github.com/ierdnaikme/ledgernode-website/internal/mirrorschema"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/webpair"
)

// selfCheck runs every envelope case through the Go reference reader and fails generation if one
// disagrees with the expectation written next to it. It catches a mistake in vectorgen or in the
// reference at the time of generation. The consumer tests (which do not import this package) are
// the independent check.
func (s *suite) selfCheck() error {
	for _, c := range s.cases {
		pub, ok := specenc.DecodeB64(c.Reader.Pins.PhoneSigningPublicKey, 65)
		if !ok {
			return fmt.Errorf("%s: bad pinned key", c.Name)
		}
		var cached []byte
		if c.Reader.State.CachedEnvelopeCase != "" {
			cached = s.byName[c.Reader.State.CachedEnvelopeCase].raw
		}
		self := mirrorenv.Self{DeviceID: c.Reader.Identity.DeviceID, RecipientKey: s.k.browsers[c.Reader.Identity.BrowserKey].Recipient.ecdhKey()}
		pins := mirrorenv.Pins{InstallationID: c.Reader.Pins.InstallationID, PhoneSigningPublicKey: pub}
		out, err := mirrorschema.OpenEnvelope(c.raw, pins, self, mirrorenv.State{HighestVersion: c.Reader.State.HighestVersion, Cached: cached}, c.Reader.SupportedMinor)
		if c.Expect.OK {
			if err != nil {
				return fmt.Errorf("%s: expected ok, got %w", c.Name, err)
			}
			if out.NoOp != c.Expect.NoOp {
				return fmt.Errorf("%s: no_op = %v", c.Name, out.NoOp)
			}
			if h := c.Expect.Header; h != nil && (out.Header.Version != h.Version || out.Header.SchemaMinor != h.SchemaMinor ||
				out.Header.CreatedAtMs != h.CreatedAtMs || out.Header.ContentLength != h.ContentLength || len(out.Header.Recipients) != len(h.DeviceIDs)) {
				return fmt.Errorf("%s: header %+v", c.Name, out.Header)
			}
			if !out.NoOp && c.Expect.RowCounts != nil {
				if len(out.Mirror.Tables) != len(c.Expect.RowCounts) {
					return fmt.Errorf("%s: %d tables loaded, expected %d", c.Name, len(out.Mirror.Tables), len(c.Expect.RowCounts))
				}
				for table, n := range c.Expect.RowCounts {
					if len(out.Mirror.Tables[table]) != n {
						return fmt.Errorf("%s: %s has %d rows, expected %d", c.Name, table, len(out.Mirror.Tables[table]), n)
					}
				}
			}

			continue
		}
		if got := specenc.CodeOf(err); got != c.Expect.Code {
			return fmt.Errorf("%s: code %q, expected %q: %w", c.Name, got, c.Expect.Code, err)
		}
	}

	return nil
}

// checkPayloads runs every claim and pairing case through the Go parsers.
func checkPayloads(cases []payloadCase) error {
	for _, c := range cases {
		opt := webpair.Options{AllowLoopbackOrigin: c.Options["allow_loopback_origin"] == true}
		var err error
		in := []byte(c.Input)
		switch c.Kind {
		case "claim_qr":
			_, err = webpair.ParseClaimQR(in, opt)
		case "claim_request":
			_, err = webpair.ParseClaimRequest(in)
		case "pair_start_request":
			_, err = webpair.ParsePairStartRequest(in)
		case "pairing_qr":
			_, err = webpair.ParsePairingQR(in, opt)
		case "phone_payload":
			_, err = webpair.ParsePhonePayload(in)
		case "complete_request":
			_, err = webpair.ParseCompleteRequest(in)
		case "status_answer":
			_, err = webpair.ParseStatusAnswer(in)
		default:
			return fmt.Errorf("%s: unknown kind %s", c.Name, c.Kind)
		}
		if c.Expect.OK && err != nil {
			return fmt.Errorf("%s: expected ok, got %w", c.Name, err)
		}
		if !c.Expect.OK && specenc.CodeOf(err) != c.Expect.Code {
			return fmt.Errorf("%s: code %q, expected %q: %w", c.Name, specenc.CodeOf(err), c.Expect.Code, err)
		}
	}

	return nil
}
