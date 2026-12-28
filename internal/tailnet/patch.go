package tailnet

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/tailscale/hujson"
)

// PatchOptions maps each selected role's alias (PhoneHostAlias, AdminHostAlias, and optionally
// IPadHostAlias) to the device it admits.
type PatchOptions struct {
	Devices map[string]Device
	// OtherDevices are the tailnet's unselected devices. Each gets a policy test that it cannot reach
	// tag:ln-web on 443, 8080 or 9002, except on a port that an existing rule opens to other sources.
	OtherDevices []Device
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
	hosts, selectedRoles, err := requestedHosts(options.Devices)
	if err != nil {
		return PolicyPatch{}, err
	}
	if err := checkNotDenied(document.Tests, hosts); err != nil {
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

	sources := grantSources(selectedRoles)
	if !grantAllows(document.Grants, sources) {
		grant := policyGrant{Src: sources, Dst: []string{WebTag}, IP: []string{"tcp:443"}}
		operations = appendArrayValue(operations, document.Grants != nil, "grants", grant)
	}
	testsPresent := document.Tests != nil
	for _, test := range missingTests(document, selectedRoles, options.OtherDevices) {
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

func requestedHosts(devices map[string]Device) (map[string]string, []Role, error) {
	hosts := make(map[string]string, 2*len(Roles))
	selected := make([]Device, 0, len(Roles))
	selectedRoles := make([]Role, 0, len(Roles))
	known := make(map[string]bool, len(Roles))
	for _, role := range Roles {
		known[role.Alias] = true
		device, ok := devices[role.Alias]
		if !ok {
			if role.Optional {
				continue
			}

			return nil, nil, ErrInvalidSelection
		}
		for _, other := range selected {
			if sameDevice(device, other) {
				return nil, nil, ErrInvalidSelection
			}
		}
		selected = append(selected, device)
		selectedRoles = append(selectedRoles, role)
		ipv4, ipv6, err := device.tailnetAddresses()
		if err != nil {
			return nil, nil, err
		}
		hosts[role.Alias] = ipv4
		hosts[role.Alias+"-v6"] = ipv6
	}
	for alias := range devices {
		if !known[alias] {
			return nil, nil, ErrInvalidSelection
		}
	}

	return hosts, selectedRoles, nil
}

// checkNotDenied refuses a selected device that an earlier run did not select and therefore covered
// with a deny test. Tailscale would reject the patched policy without naming the test.
func checkNotDenied(tests []policyTest, hosts map[string]string) error {
	for _, alias := range sortedKeys(hosts) {
		for _, test := range tests {
			if test.Src == hosts[alias] && slices.Contains(test.Deny, WebTag+":"+strconv.Itoa(servePort)) {
				return fmt.Errorf("%w: delete the test with the source %s in the policy editor and run this tool again",
					ErrDeniedByTest, test.Src)
			}
		}
	}

	return nil
}

func grantSources(roles []Role) []string {
	sources := make([]string, 0, 2*len(roles))
	for _, role := range roles {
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

// missingTests returns the policy tests that no existing test asserts yet: each selected role is
// accepted on 443 and denied on the other webPorts, and each other device is denied on 443, 8080
// and 9002. Tailscale refuses a policy whose tests fail, so a port that an existing rule opens is
// left out; the setup flow warns about that rule. Existing tests are never edited.
func missingTests(document policyDocument, roles []Role, otherDevices []Device) []policyTest {
	access := inspectWebAccess(document)
	missing := make([]policyTest, 0, len(roles)+len(otherDevices))
	accept := webTargets([]int{servePort}, nil)
	roleDenies := webTargets([]int{sshPort, lnwebPort, healthPort}, access.openToAny)
	for _, role := range roles {
		if test, needed := missingTest(document.Tests, role.Alias, accept, roleDenies); needed {
			missing = append(missing, test)
		}
	}
	otherDenies := webTargets([]int{servePort, lnwebPort, healthPort}, access.openToOthers)
	for _, device := range otherDevices {
		source, ok := device.testSource()
		if !ok {
			continue
		}
		if test, needed := missingTest(document.Tests, source, nil, otherDenies); needed {
			missing = append(missing, test)
		}
	}

	return missing
}

// missingTest returns a test for source with the accept and deny targets that its existing tests do
// not assert, and whether there are any.
func missingTest(tests []policyTest, source string, accept, deny []string) (policyTest, bool) {
	missing := policyTest{Src: source}
	asserted := func(target string, targets func(policyTest) []string) bool {
		return slices.ContainsFunc(tests, func(test policyTest) bool {
			return test.Src == source && slices.Contains(targets(test), target)
		})
	}
	for _, target := range accept {
		if !asserted(target, func(test policyTest) []string { return test.Accept }) {
			missing.Accept = append(missing.Accept, target)
		}
	}
	for _, target := range deny {
		if !asserted(target, func(test policyTest) []string { return test.Deny }) {
			missing.Deny = append(missing.Deny, target)
		}
	}

	return missing, missing.Accept != nil || missing.Deny != nil
}

// webTargets returns the policy-test destinations of WebTag on ports, without the ones in except.
func webTargets(ports []int, except map[int]bool) []string {
	targets := make([]string, 0, len(ports))
	for _, port := range ports {
		if !except[port] {
			targets = append(targets, WebTag+":"+strconv.Itoa(port))
		}
	}

	return targets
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
