package httpx_test

import (
	"encoding/json"
	"os"
	"slices"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
)

type errorVectors struct {
	Errors []struct {
		Status int             `json:"status"`
		Code   string          `json:"code"`
		Body   json.RawMessage `json:"body"`
		Extra  []string        `json:"extra_members"`
	} `json:"errors"`
	Reasons     []string `json:"invalid_envelope_reasons"`
	ItemReasons []string `json:"invalid_item_reasons"`
}

func loadErrorVectors(t *testing.T) errorVectors {
	t.Helper()
	data, err := os.ReadFile("../../spec/vectors/api-errors-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors errorVectors
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}

	return vectors
}

func TestErrorTableEqualsVectors(t *testing.T) {
	vectors := loadErrorVectors(t)
	if len(vectors.Errors) != len(httpx.ErrorTable) {
		t.Fatalf("vectors list %d codes, table has %d", len(vectors.Errors), len(httpx.ErrorTable))
	}
	for index, want := range vectors.Errors {
		got := httpx.ErrorTable[index]
		if got.Code != want.Code || got.Status != want.Status {
			t.Errorf("row %d: table has %d %s, vectors have %d %s", index, got.Status, got.Code, want.Status, want.Code)
		}
	}
	if !slices.Equal(vectors.ItemReasons, httpx.InvalidItemReasons) {
		t.Errorf("item reasons = %v, want %v", httpx.InvalidItemReasons, vectors.ItemReasons)
	}
	if !slices.Equal(vectors.Reasons, httpx.InvalidEnvelopeReasons) {
		t.Errorf("reasons = %v, want %v", httpx.InvalidEnvelopeReasons, vectors.Reasons)
	}
}

func TestErrorBodiesEqualVectors(t *testing.T) {
	for _, want := range loadErrorVectors(t).Errors {
		var got *httpx.Error
		switch want.Code {
		case httpx.CodeVersionConflict:
			got = httpx.VersionConflict(5)
		case httpx.CodeInvalidEnvelope:
			got = httpx.InvalidEnvelope("signature.invalid")
		case httpx.CodeInvalidItem:
			got = httpx.InvalidItem("signature.invalid")
		default:
			got = httpx.NewError(want.Code)
		}
		// The vector's body is example JSON; ours must be byte-identical in its compact form.
		var compact json.RawMessage
		if err := json.Unmarshal(want.Body, &compact); err != nil {
			t.Fatal(err)
		}
		if string(got.Body()) != string(want.Body) {
			t.Errorf("%s: body %s, want %s", want.Code, got.Body(), want.Body)
		}
		if got.Status() != want.Status || got.Code() != want.Code {
			t.Errorf("%s: %d %s", want.Code, got.Status(), got.Code())
		}
		var members map[string]any
		if err := json.Unmarshal(got.Body(), &members); err != nil {
			t.Fatal(err)
		}
		if len(members) != 1+len(want.Extra) {
			t.Errorf("%s: members %v, extra %v", want.Code, members, want.Extra)
		}
	}
}

func TestClosedErrorSet(t *testing.T) {
	for _, code := range []string{"nope", "", "internal_error", httpx.CodeVersionConflict, httpx.CodeInvalidEnvelope, httpx.CodeInvalidItem} {
		if got := httpx.NewError(code); got.Code() != httpx.CodeInternal {
			t.Errorf("NewError(%q) = %s", code, got.Code())
		}
	}
	if got := httpx.InvalidEnvelope("version.rollback"); got.Code() != httpx.CodeInternal {
		t.Errorf("a reason outside steps 1 to 5 reached the wire: %s", got.Body())
	}
	if got := httpx.InvalidItem("version.rollback"); got.Code() != httpx.CodeInternal {
		t.Errorf("a reason outside steps 1 to 5 reached the wire: %s", got.Body())
	}
	if got := string(httpx.VersionConflict(-3).Body()); got != `{"current_version":0,"error":"version_conflict"}` {
		t.Errorf("negative version: %s", got)
	}
}
