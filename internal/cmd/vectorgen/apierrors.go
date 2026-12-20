package main

// apiErrorTable is the one table of API error codes and statuses. spec/api.md section 3 and its
// Constants table list the same codes; a test checks that the document and this table agree.
var apiErrorTable = []struct {
	Status int
	Code   string
}{
	{400, "bad_request"},
	{401, "unauthorized"}, {401, "unknown_device"}, {401, "device_revoked"}, {401, "bad_setup_token"},
	{403, "forbidden"}, {403, "forbidden_origin"},
	{404, "not_found"}, {404, "pairing_expired"}, {404, "no_snapshot"},
	{405, "method_not_allowed"},
	{409, "already_claimed"}, {409, "not_claimed"}, {409, "too_many_devices"}, {409, "pairing_state"},
	{409, "inbox_full"}, {409, "item_conflict"},
	{412, "version_conflict"},
	{413, "payload_too_large"},
	{415, "unsupported_media_type"},
	{421, "misdirected"},
	{422, "invalid_payload"}, {422, "invalid_envelope"}, {422, "invalid_item"},
	{428, "precondition_required"},
	{429, "rate_limited"},
	{500, "internal"},
}

// invalidEnvelopeReasons are the envelope codes a PUT can report in "reason": the server runs
// steps 1 to 5.
var invalidEnvelopeReasons = []string{
	"envelope.malformed", "header.malformed", "header.not_canonical", "header.unsupported",
	"header.wrong_installation", "header.wrong_phone_key", "signature.invalid",
}

// invalidItemReasons are the item codes a POST can report in "reason": the server runs steps 1 to 5
// (spec/inbox.md, section 1.4).
var invalidItemReasons = []string{
	"item.malformed", "header.malformed", "header.not_canonical", "header.unsupported",
	"header.wrong_installation", "header.wrong_phone_key", "header.unknown_browser", "signature.invalid",
}

func buildAPIErrors() any {
	type entry struct {
		Status int            `json:"status"`
		Code   string         `json:"code"`
		Body   map[string]any `json:"body"`
		Extra  []string       `json:"extra_members,omitempty"`
	}
	var errors []entry
	for _, e := range apiErrorTable {
		item := entry{Status: e.Status, Code: e.Code, Body: map[string]any{"error": e.Code}}
		switch e.Code {
		case "version_conflict":
			item.Body["current_version"] = 5
			item.Extra = []string{"current_version"}
		case "invalid_envelope", "invalid_item":
			item.Body["reason"] = "signature.invalid"
			item.Extra = []string{"reason"}
		}
		errors = append(errors, item)
	}

	return map[string]any{
		"description":              "Every API error code with its status (spec/api.md, section 3). body is an example of the exact body: {\"error\": code} and nothing else, except version_conflict, which adds current_version (an integer, 0 when there is no snapshot), and invalid_envelope and invalid_item, which add reason (one of invalid_envelope_reasons for invalid_envelope; the eight item codes of spec/api.md for invalid_item).",
		"errors":                   errors,
		"invalid_envelope_reasons": invalidEnvelopeReasons,
		"invalid_item_reasons":     invalidItemReasons,
	}
}
