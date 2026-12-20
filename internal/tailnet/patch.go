package tailnet

import (
	"encoding/json"
	"slices"
	"sort"
	"strings"

	"github.com/tailscale/hujson"
)

// PatchOptions maps each role's alias (PhoneHostAlias, AdminHostAlias, IPadHostAlias) to the
// device it admits.
type PatchOptions struct {
	Devices map[string]Device
	// Wildcard reports that an allow-all rule remains, so a deny test would fail validation.
	Wildcard bool
}

type PatchOperation struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value"`
}

type PolicySection struct {
	Name   string
	HuJSON []byte
}

type PolicyPatch struct {
	Operations []PatchOperation
	Result     []byte
	Sections   []PolicySection
}

func (p PolicyPatch) Empty() bool { return len(p.Operations) == 0 }

// BuildPolicyPatch returns the RFC 6902 additions that admit the selected devices to WebTag on
// TCP 443. Every operation is an "add": existing tags, aliases, grants, ACLs and tests are never
// replaced or removed, and comments and formatting are preserved. A second run on the patched
// policy returns an empty patch.
func BuildPolicyPatch(policy []byte, options PatchOptions) (PolicyPatch, error) {
	value, document, err := parsePolicy(policy)
	if err != nil {
		return PolicyPatch{}, err
	}
	hosts, err := requestedHosts(options.Devices)
	if err != nil {
		return PolicyPatch{}, err
	}

	operations := make([]PatchOperation, 0, 12)
	if !mapHasKey(document.TagOwners, WebTag) {
		operations = addMapEntry(operations, document.TagOwners != nil, "tagOwners", WebTag,
			[]string{"autogroup:admin"})
	}
	hostsPresent := document.Hosts != nil
	for _, alias := range sortedKeys(hosts) {
		address := hosts[alias]
		if existing, present := document.Hosts[alias]; present {
			if existing != address {
				return PolicyPatch{}, ErrAliasConflict
			}
			continue
		}
		operations = addMapEntry(operations, hostsPresent, "hosts", alias, address)
		hostsPresent = true
	}

	sources := grantSources()
	if !grantAllows(document.Grants, sources) {
		grant := policyGrant{Src: sources, Dst: []string{WebTag}, IP: []string{"tcp:443"}}
		operations = appendArrayValue(operations, document.Grants != nil, "grants", grant)
	}
	testsPresent := document.Tests != nil
	for _, test := range missingTests(document.Tests, !options.Wildcard) {
		operations = appendArrayValue(operations, testsPresent, "tests", test)
		testsPresent = true
	}
	if len(operations) == 0 {
		return PolicyPatch{Result: append([]byte(nil), policy...)}, nil
	}

	// Reparse because Clone loses the non-nil empty Extra that represents a trailing comma.
	patched, err := hujson.Parse(value.Pack())
	if err != nil {
		return PolicyPatch{}, ErrInvalidPolicy
	}
	if err := applyPolicyOperations(&patched, operations); err != nil {
		return PolicyPatch{}, ErrInvalidPolicy
	}
	result := patched.Pack()
	sections := resultingSections(&patched, operations)

	return PolicyPatch{Operations: operations, Result: result, Sections: sections}, nil
}

func applyPolicyOperations(policy *hujson.Value, operations []PatchOperation) error {
	// Keep inserted formatting metadata isolated while retaining one RFC 6902 proposal for display.
	for _, operation := range operations {
		encoded, err := json.Marshal([]PatchOperation{operation})
		if err != nil {
			return err
		}
		if err := policy.Patch(encoded); err != nil {
			return err
		}
	}

	return nil
}

func requestedHosts(devices map[string]Device) (map[string]string, error) {
	hosts := make(map[string]string, 2*len(Roles))
	selected := make([]Device, 0, len(Roles))
	for _, role := range Roles {
		device, ok := devices[role.Alias]
		if !ok {
			return nil, ErrInvalidSelection
		}
		for _, other := range selected {
			if sameDevice(device, other) {
				return nil, ErrInvalidSelection
			}
		}
		selected = append(selected, device)
		ipv4, ipv6, err := device.tailnetAddresses()
		if err != nil {
			return nil, err
		}
		hosts[role.Alias] = ipv4
		hosts[role.Alias+"-v6"] = ipv6
	}
	if len(devices) != len(Roles) {
		return nil, ErrInvalidSelection
	}

	return hosts, nil
}

func grantSources() []string {
	sources := make([]string, 0, 2*len(Roles))
	for _, role := range Roles {
		sources = append(sources, role.Alias, role.Alias+"-v6")
	}

	return sources
}

func grantAllows(grants []policyGrant, sources []string) bool {
	for _, grant := range grants {
		if containsAll(grant.Src, sources...) && slices.Contains(grant.Dst, WebTag) &&
			(slices.Contains(grant.IP, "tcp:443") || slices.Contains(grant.IP, "*")) {
			return true
		}
	}

	return false
}

// missingTests returns one new test per role whose acceptance (and, without a wildcard rule, whose
// denial of SSH) is not yet asserted by some existing test. Existing tests are never edited.
func missingTests(tests []policyTest, includeDeny bool) []policyTest {
	const accept = WebTag + ":443"
	const deny = WebTag + ":22"
	missing := make([]policyTest, 0, len(Roles))
	for _, role := range Roles {
		accepted, denied := false, false
		for _, test := range tests {
			if test.Src != role.Alias {
				continue
			}
			accepted = accepted || slices.Contains(test.Accept, accept)
			denied = denied || slices.Contains(test.Deny, deny)
		}
		test := policyTest{Src: role.Alias}
		if !accepted {
			test.Accept = []string{accept}
		}
		if includeDeny && !denied {
			test.Deny = []string{deny}
		}
		if test.Accept != nil || test.Deny != nil {
			missing = append(missing, test)
		}
	}

	return missing
}

func addMapEntry(
	operations []PatchOperation,
	sectionPresent bool,
	section, key string,
	value any,
) []PatchOperation {
	if !sectionPresent {
		return append(operations, PatchOperation{"add", "/" + section, map[string]any{key: value}})
	}

	return append(operations, PatchOperation{"add", "/" + section + "/" + escapeJSONPointer(key), value})
}

func appendArrayValue(
	operations []PatchOperation,
	sectionPresent bool,
	section string,
	value any,
) []PatchOperation {
	path := "/" + section
	if sectionPresent {
		return append(operations, PatchOperation{"add", path + "/-", value})
	}

	return append(operations, PatchOperation{"add", path, []any{value}})
}

func resultingSections(value *hujson.Value, operations []PatchOperation) []PolicySection {
	changed := make(map[string]bool)
	for _, operation := range operations {
		name := strings.Split(strings.TrimPrefix(operation.Path, "/"), "/")[0]
		changed[name] = true
	}
	names := sortedKeys(changed)
	sections := make([]PolicySection, 0, len(names))
	for _, name := range names {
		if section := value.Find("/" + escapeJSONPointer(name)); section != nil {
			sections = append(sections, PolicySection{Name: name, HuJSON: section.Pack()})
		}
	}

	return sections
}

func sortedKeys[T any](values map[string]T) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)

	return keys
}

func escapeJSONPointer(value string) string {
	return strings.ReplaceAll(strings.ReplaceAll(value, "~", "~0"), "/", "~1")
}
