package tailnet

import (
	"bytes"
	"encoding/json"
	"slices"
	"strconv"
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

// The ports of ln-web that matter: Tailscale Serve, SSH, lnweb's own listener and the sidecar's
// health check. In userspace networking a peer reaches the last two on loopback when a rule allows it.
const (
	servePort  = 443
	sshPort    = 22
	lnwebPort  = 8080
	healthPort = 9002
)

var webPorts = []int{sshPort, servePort, lnwebPort, healthPort}

// PolicyInspection is the policy state needed by the interactive setup flow.
type PolicyInspection struct {
	TagOwnerPresent bool
	Hosts           map[string]string
	// OtherSources are the sources, besides the role aliases, that existing rules let reach ln-web.
	OtherSources []string
	// OtherPorts are the ports besides 443 that existing rules open on ln-web, to any source.
	OtherPorts []int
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

	access := inspectWebAccess(document)
	inspection := PolicyInspection{
		TagOwnerPresent: mapHasKey(document.TagOwners, WebTag),
		Hosts:           cloneStringMap(document.Hosts),
		OtherSources:    access.otherSources,
	}
	for _, port := range webPorts {
		if port != servePort && access.openToAny[port] {
			inspection.OtherPorts = append(inspection.OtherPorts, port)
		}
	}

	return inspection, nil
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

// webAccess is what the policy's existing rules open on ln-web.
type webAccess struct {
	// otherSources are the sources that are not role aliases, in policy order and without repeats.
	otherSources []string
	// openToOthers are the webPorts those sources reach, and openToAny the ones any source reaches.
	openToOthers map[int]bool
	openToAny    map[int]bool
}

// inspectWebAccess reads every grant and accepting ACL whose destination is "*" or a tag selector
// that includes WebTag. It does not resolve addresses, host aliases or IP sets to ln-web.
func inspectWebAccess(document policyDocument) webAccess {
	access := webAccess{openToOthers: make(map[int]bool), openToAny: make(map[int]bool)}
	for _, grant := range document.Grants {
		if !slices.ContainsFunc(grant.Dst, includesWeb) {
			continue
		}
		// A grant without "ip" gives application capabilities only, and no network access.
		for _, capability := range grant.IP {
			access.add(grant.Src, capabilityPorts(capability))
		}
	}
	for _, acl := range document.ACLs {
		if acl.Action != "accept" {
			continue
		}
		for _, dst := range acl.Dst {
			// The host may hold colons itself ("tag:ln-web:443"), so the ports follow the last one.
			if colon := strings.LastIndex(dst, ":"); colon >= 0 && includesWeb(dst[:colon]) {
				access.add(acl.Src, listedPorts(dst[colon+1:]))
			}
		}
	}

	return access
}

func (a *webAccess) add(sources []string, ports []int) {
	if len(ports) == 0 {
		return
	}
	for _, source := range sources {
		other := !isRoleAlias(source)
		if other && !slices.Contains(a.otherSources, source) {
			a.otherSources = append(a.otherSources, source)
		}
		for _, port := range ports {
			a.openToAny[port] = true
			if other {
				a.openToOthers[port] = true
			}
		}
	}
}

func includesWeb(destination string) bool {
	return destination == "*" || destination == WebTag || destination == "autogroup:tagged"
}

func isRoleAlias(source string) bool {
	return slices.ContainsFunc(Roles, func(role Role) bool {
		return source == role.Alias || source == role.Alias+"-v6"
	})
}

// capabilityPorts returns the webPorts that one "ip" entry of a grant opens. An entry is "*", a
// port or range, or either of these after a protocol. A policy test without a protocol looks at TCP
// and UDP, so both count here; other protocols do not reach a port.
func capabilityPorts(capability string) []int {
	protocol, ports, found := strings.Cut(capability, ":")
	if !found {
		return listedPorts(capability)
	}
	switch strings.ToLower(protocol) {
	case "tcp", "6", "udp", "17":
		return listedPorts(ports)
	default:
		return nil
	}
}

// listedPorts returns the webPorts in a port list such as "*", "443", "80,443" or "8000-9100". A
// part it cannot read counts as every port, so that an unknown form warns and is not passed over.
func listedPorts(list string) []int {
	open := make([]int, 0, len(webPorts))
	for _, part := range strings.Split(list, ",") {
		first, last, isRange := strings.Cut(strings.TrimSpace(part), "-")
		if !isRange {
			last = first
		}
		low, lowErr := strconv.Atoi(first)
		high, highErr := strconv.Atoi(last)
		if lowErr != nil || highErr != nil {
			return webPorts
		}
		for _, port := range webPorts {
			if low <= port && port <= high && !slices.Contains(open, port) {
				open = append(open, port)
			}
		}
	}

	return open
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
