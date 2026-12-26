package tailnet

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"github.com/tailscale/hujson"
)

// WebTag is the optional hardening tag for the ln-web Tailscale sidecar.
const WebTag = "tag:ln-web"

// The host aliases the grant admits. The phone and admin aliases are shared with ln-connector's
// tailnet-setup, which may have created them already; this package reuses them and never changes
// their addresses.
const (
	PhoneHostAlias = "ledgernode-phone"
	AdminHostAlias = "ledgernode-admin"
	IPadHostAlias  = "ledgernode-ipad"
)

// Role is one device the ln-web grant admits, under a pair of host aliases (alias and alias-v6).
type Role struct {
	Alias    string
	Label    string
	Optional bool
}

// Roles lists the devices that reach ln-web: the phone publishes, the Mac and optional iPad browse.
var Roles = []Role{
	{Alias: PhoneHostAlias, Label: "the LedgerNode iPhone"},
	{Alias: AdminHostAlias, Label: "the Mac you browse from"},
	{Alias: IPadHostAlias, Label: "the iPad you browse from", Optional: true},
}

// PolicyInspection is the policy state needed by the interactive setup flow.
type PolicyInspection struct {
	TagOwnerPresent  bool
	Hosts            map[string]string
	WildcardAllowAll bool
}

type policyDocument struct {
	Hosts     map[string]string   `json:"hosts"`
	TagOwners map[string][]string `json:"tagOwners"`
	Grants    []policyGrant       `json:"grants"`
	ACLs      []policyACL         `json:"acls"`
	Tests     []policyTest        `json:"tests"`
}

type policyGrant struct {
	Src []string `json:"src"`
	Dst []string `json:"dst"`
	IP  []string `json:"ip"`
}

type policyACL struct {
	Action string   `json:"action"`
	Src    []string `json:"src"`
	Dst    []string `json:"dst"`
}

type policyTest struct {
	Src    string   `json:"src"`
	Accept []string `json:"accept,omitempty"`
	Deny   []string `json:"deny,omitempty"`
}

// InspectPolicy reads the parts of a HuJSON policy the setup flow decides on.
func InspectPolicy(policy []byte) (PolicyInspection, error) {
	_, document, err := parsePolicy(policy)
	if err != nil {
		return PolicyInspection{}, err
	}

	return PolicyInspection{
		TagOwnerPresent:  mapHasKey(document.TagOwners, WebTag),
		Hosts:            cloneStringMap(document.Hosts),
		WildcardAllowAll: hasWildcardAllowAll(document),
	}, nil
}

// ExistingRoleDevice reports which device an existing alias pair already points at. It returns
// found false when neither alias exists, and ErrStaleAlias when the aliases name no current
// device or two different ones.
func ExistingRoleDevice(hosts map[string]string, alias string, devices []Device) (Device, bool, error) {
	addresses := make([]string, 0, 2)
	for _, name := range []string{alias, alias + "-v6"} {
		if address, present := hosts[name]; present {
			addresses = append(addresses, address)
		}
	}
	if len(addresses) == 0 {
		return Device{}, false, nil
	}
	var match *Device
	for _, address := range addresses {
		index := slices.IndexFunc(devices, func(device Device) bool {
			return slices.Contains(device.Addresses, address)
		})
		if index < 0 || match != nil && !sameDevice(*match, devices[index]) {
			return Device{}, false, ErrStaleAlias
		}
		match = &devices[index]
	}

	return *match, true, nil
}

func isBroadSource(src string) bool {
	if src == "*" {
		return true
	}

	return strings.HasPrefix(src, "autogroup:") && src != "autogroup:self"
}

func hasBroadSource(sources []string) bool {
	for _, src := range sources {
		if isBroadSource(src) {
			return true
		}
	}

	return false
}

func aclTargetsWeb(dst string) bool {
	if dst == "*:*" || strings.HasPrefix(dst, WebTag+":") {
		return true
	}
	if port, ok := strings.CutPrefix(dst, "*:"); ok {
		return port == "*" || port == "443" || port == "22" || port == "8080" || port == "9002"
	}

	return false
}

func hasWildcardAllowAll(document policyDocument) bool {
	for _, grant := range document.Grants {
		targetsWeb := slices.Contains(grant.Dst, "*") || slices.Contains(grant.Dst, WebTag)
		if !targetsWeb {
			continue
		}
		if hasBroadSource(grant.Src) {
			return true
		}
		// Any grant to tag:ln-web that permits all ports breaks port-isolation tests.
		if slices.Contains(grant.Dst, WebTag) && slices.Contains(grant.IP, "*") {
			return true
		}
	}
	for _, acl := range document.ACLs {
		if acl.Action != "accept" {
			continue
		}
		targetsWeb := false
		for _, dst := range acl.Dst {
			if aclTargetsWeb(dst) {
				targetsWeb = true
				break
			}
		}
		if !targetsWeb {
			continue
		}
		if hasBroadSource(acl.Src) || slices.Contains(acl.Dst, WebTag+":*") || slices.Contains(acl.Dst, "*:*") {
			return true
		}
	}

	return false
}

func parsePolicy(policy []byte) (hujson.Value, policyDocument, error) {
	// Parsed HuJSON nodes alias their input. Own the buffer so inspection transforms and caller
	// mutations cannot affect the exact syntax tree later used by the patch builder.
	value, err := hujson.Parse(append([]byte(nil), policy...))
	if err != nil || value.Value.Kind() != '{' || hasDuplicateObjectNames(&value) {
		return hujson.Value{}, policyDocument{}, ErrInvalidPolicy
	}
	standard := value.Clone()
	standard.Standardize()

	var topLevel map[string]json.RawMessage
	if err := json.Unmarshal(standard.Pack(), &topLevel); err != nil {
		return hujson.Value{}, policyDocument{}, ErrInvalidPolicy
	}
	var document policyDocument
	if err := unmarshalOptionalSection(topLevel, "hosts", &document.Hosts); err != nil ||
		unmarshalOptionalSection(topLevel, "tagOwners", &document.TagOwners) != nil ||
		unmarshalOptionalSection(topLevel, "grants", &document.Grants) != nil ||
		unmarshalOptionalSection(topLevel, "acls", &document.ACLs) != nil ||
		unmarshalOptionalSection(topLevel, "tests", &document.Tests) != nil {
		return hujson.Value{}, policyDocument{}, ErrInvalidPolicy
	}
	for _, owners := range document.TagOwners {
		if owners == nil {
			return hujson.Value{}, policyDocument{}, ErrInvalidPolicy
		}
	}

	return value, document, nil
}

func hasDuplicateObjectNames(value *hujson.Value) bool {
	for node := range value.All() {
		object, ok := node.Value.(*hujson.Object)
		if !ok {
			continue
		}
		seen := make(map[string]bool, len(object.Members))
		for _, member := range object.Members {
			name := member.Name.Value.(hujson.Literal).String()
			if seen[name] {
				return true
			}
			seen[name] = true
		}
	}

	return false
}

func unmarshalOptionalSection(topLevel map[string]json.RawMessage, name string, target any) error {
	raw, present := topLevel[name]
	if !present {
		return nil
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return ErrInvalidPolicy
	}

	return json.Unmarshal(raw, target)
}

func containsAll(values []string, wanted ...string) bool {
	for _, item := range wanted {
		if !slices.Contains(values, item) {
			return false
		}
	}

	return true
}

func mapHasKey[T any](values map[string]T, key string) bool {
	_, ok := values[key]

	return ok
}

func cloneStringMap(values map[string]string) map[string]string {
	cloned := make(map[string]string, len(values))
	for key, value := range values {
		cloned[key] = value
	}

	return cloned
}
