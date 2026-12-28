package tailnet

import (
	"bytes"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/tailscale/hujson"
)

// connectorPolicyFixture is a policy after ln-connector's tailnet-setup ran: its tag, its two
// aliases, its grant and its test, plus unrelated sections with comments.
const connectorPolicyFixture = `{
	// This unrelated section must remain byte-for-byte stable.
	"groups": {
		"group:operators": [
			"operator@example.com", // keep this comment
		],
	},
	"hosts": {
		"ledgernode-phone": "100.64.0.11", // the connector's phone
		"ledgernode-phone-v6": "fd7a:115c:a1e0::11",
		"ledgernode-admin": "100.64.0.10",
		"ledgernode-admin-v6": "fd7a:115c:a1e0::10",
		"nas": "100.64.0.99",
	},
	"tagOwners": {
		"tag:ln-connector": ["autogroup:admin"],
		"tag:other": ["group:operators"],
	},
	"grants": [
		// The connector's grant.
		{
			"src": ["ledgernode-phone", "ledgernode-phone-v6", "ledgernode-admin", "ledgernode-admin-v6"],
			"dst": ["tag:ln-connector"],
			"ip": ["tcp:443"],
		},
		{"src": ["group:operators"], "dst": ["tag:other"], "ip": ["*"]},
	],
	"tests": [
		{"src": "ledgernode-admin", "accept": ["tag:ln-connector:443"], "deny": ["tag:ln-connector:22"]},
	],
}
`

var (
	testPhone = Device{Name: "phone.example.ts.net", OS: "iOS", User: "owner@example.com",
		Addresses: []string{"100.64.0.11", "fd7a:115c:a1e0::11"}}
	testMac = Device{Name: "mac.example.ts.net", OS: "macOS", User: "owner@example.com",
		Addresses: []string{"100.64.0.10", "fd7a:115c:a1e0::10"}}
	testIPad = Device{Name: "ipad.example.ts.net", OS: "iOS", User: "owner@example.com",
		Addresses: []string{"100.64.0.12", "fd7a:115c:a1e0::12"}}
	testNAS = Device{Name: "nas.example.ts.net", OS: "linux", User: "owner@example.com",
		Addresses: []string{"100.64.0.55", "fd7a:115c:a1e0::55"}}
)

func testPatchOptions() PatchOptions {
	return PatchOptions{Devices: map[string]Device{
		PhoneHostAlias: testPhone, AdminHostAlias: testMac, IPadHostAlias: testIPad,
	}}
}

func TestBuildPolicyPatchOnlyAddsBesideTheConnector(t *testing.T) {
	t.Parallel()
	original := []byte(connectorPolicyFixture)
	patch, err := BuildPolicyPatch(original, testPatchOptions())
	if err != nil {
		t.Fatal(err)
	}
	for _, operation := range patch.Operations {
		if operation.Op != "add" {
			t.Fatalf("operation %+v is not an add", operation)
		}
	}
	if !bytes.Equal(policySection(t, patch.Result, "groups"), policySection(t, original, "groups")) {
		t.Fatalf("groups changed:\n%s", patch.Result)
	}
	for _, comment := range []string{
		"// This unrelated section", "// keep this comment", "// the connector's phone",
		"// The connector's grant.",
	} {
		if !bytes.Contains(patch.Result, []byte(comment)) {
			t.Fatalf("comment %q lost:\n%s", comment, patch.Result)
		}
	}

	before, after := standardPolicy(t, original), standardPolicy(t, patch.Result)
	for alias, address := range before.Hosts {
		if after.Hosts[alias] != address {
			t.Fatalf("host %s changed to %q", alias, after.Hosts[alias])
		}
	}
	if after.Hosts[IPadHostAlias] != "100.64.0.12" || after.Hosts[IPadHostAlias+"-v6"] != "fd7a:115c:a1e0::12" ||
		len(after.Hosts) != len(before.Hosts)+2 {
		t.Fatalf("hosts = %#v", after.Hosts)
	}
	for tag, owners := range before.TagOwners {
		if !reflect.DeepEqual(after.TagOwners[tag], owners) {
			t.Fatalf("tag owner %s changed", tag)
		}
	}
	if !reflect.DeepEqual(after.TagOwners[WebTag], []string{"autogroup:admin"}) {
		t.Fatalf("tag owners = %#v", after.TagOwners)
	}
	if !reflect.DeepEqual(after.Grants[:len(before.Grants)], before.Grants) ||
		len(after.Grants) != len(before.Grants)+1 {
		t.Fatalf("existing grants changed: %#v", after.Grants)
	}
	wantGrant := policyGrant{Src: []string{
		"ledgernode-phone", "ledgernode-phone-v6", "ledgernode-admin", "ledgernode-admin-v6",
		"ledgernode-ipad", "ledgernode-ipad-v6",
	}, Dst: []string{WebTag}, IP: []string{"tcp:443"}}
	if !reflect.DeepEqual(after.Grants[len(after.Grants)-1], wantGrant) {
		t.Fatalf("new grant = %#v", after.Grants[len(after.Grants)-1])
	}
	if !reflect.DeepEqual(after.Tests[:len(before.Tests)], before.Tests) ||
		len(after.Tests) != len(before.Tests)+len(Roles) {
		t.Fatalf("tests = %#v", after.Tests)
	}
	for index, role := range Roles {
		test := after.Tests[len(before.Tests)+index]
		want := policyTest{
			Src:    role.Alias,
			Accept: []string{WebTag + ":443"},
			Deny:   []string{WebTag + ":22", WebTag + ":8080", WebTag + ":9002"},
		}
		if !reflect.DeepEqual(test, want) {
			t.Fatalf("test for %s = %#v", role.Alias, test)
		}
	}
	if names := namesOfSections(patch.Sections); !reflect.DeepEqual(
		names, []string{"grants", "hosts", "tagOwners", "tests"},
	) {
		t.Fatalf("resulting sections = %v", names)
	}

	again, err := BuildPolicyPatch(patch.Result, testPatchOptions())
	if err != nil {
		t.Fatal(err)
	}
	if !again.Empty() || !bytes.Equal(again.Result, patch.Result) {
		t.Fatalf("second build was not an exact no-op: %+v", again.Operations)
	}
}

func TestBuildPolicyPatchCreatesMissingSections(t *testing.T) {
	t.Parallel()
	patch, err := BuildPolicyPatch([]byte("{\n\t// empty policy\n}\n"), testPatchOptions())
	if err != nil {
		t.Fatal(err)
	}
	document := standardPolicy(t, patch.Result)
	if len(document.Hosts) != 6 || len(document.Grants) != 1 || len(document.Tests) != len(Roles) ||
		!reflect.DeepEqual(document.TagOwners, map[string][]string{WebTag: {"autogroup:admin"}}) {
		t.Fatalf("document = %#v", document)
	}
	if again, err := BuildPolicyPatch(patch.Result, testPatchOptions()); err != nil || !again.Empty() {
		t.Fatalf("second build: %v %+v", err, again.Operations)
	}
}

func TestBuildPolicyPatchUnderWildcardAddsNoDenyTest(t *testing.T) {
	t.Parallel()
	const policy = `{"acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}]}`
	options := testPatchOptions()
	options.OtherDevices = []Device{testNAS}
	patch, err := BuildPolicyPatch([]byte(policy), options)
	if err != nil {
		t.Fatal(err)
	}
	document := standardPolicy(t, patch.Result)
	for _, test := range document.Tests {
		if len(test.Deny) != 0 {
			t.Fatalf("deny test under a wildcard rule: %#v", test)
		}
	}
	if !reflect.DeepEqual(document.ACLs, []policyACL{{Action: "accept", Src: []string{"*"}, Dst: []string{"*:*"}}}) {
		t.Fatalf("wildcard rule changed: %#v", document.ACLs)
	}
}

func TestBuildPolicyPatchRefusesToMoveAnExistingAlias(t *testing.T) {
	t.Parallel()
	options := testPatchOptions()
	options.Devices[AdminHostAlias] = Device{Name: "other.example.ts.net", OS: "macOS",
		Addresses: []string{"100.64.0.20", "fd7a:115c:a1e0::20"}}
	if _, err := BuildPolicyPatch([]byte(connectorPolicyFixture), options); !errors.Is(err, ErrAliasConflict) {
		t.Fatalf("error = %v", err)
	}
}

func TestBuildPolicyPatchRejectsBadSelections(t *testing.T) {
	t.Parallel()
	duplicate := testPatchOptions()
	duplicate.Devices[IPadHostAlias] = testMac
	missing := testPatchOptions()
	delete(missing.Devices, AdminHostAlias)
	unknown := testPatchOptions()
	unknown.Devices["extra"] = Device{Name: "extra.example.ts.net", OS: "linux", Addresses: []string{"100.64.0.99", "fd7a:115c:a1e0::99"}}
	noIPv6 := testPatchOptions()
	noIPv6.Devices[IPadHostAlias] = Device{Name: "ipad.example.ts.net", OS: "iOS", Addresses: []string{"100.64.0.12"}}
	for name, options := range map[string]PatchOptions{
		"duplicate": duplicate, "missing required": missing, "unknown role": unknown, "no IPv6": noIPv6,
	} {
		if _, err := BuildPolicyPatch([]byte(`{}`), options); !errors.Is(err, ErrInvalidSelection) {
			t.Errorf("%s: error = %v", name, err)
		}
	}
}

func TestBuildPolicyPatchAllowsOptionalIPadAndDeniesEveryOtherDevice(t *testing.T) {
	t.Parallel()
	onlyIPv6 := Device{Name: "tv.example.ts.net", OS: "tvOS", Addresses: []string{"fd7a:115c:a1e0::56"}}
	options := PatchOptions{
		Devices:      map[string]Device{PhoneHostAlias: testPhone, AdminHostAlias: testMac},
		OtherDevices: []Device{testNAS, onlyIPv6},
	}
	patch, err := BuildPolicyPatch([]byte(`{}`), options)
	if err != nil {
		t.Fatal(err)
	}
	document := standardPolicy(t, patch.Result)
	if len(document.Hosts) != 4 {
		t.Fatalf("hosts = %#v, want 4 (phone + admin only)", document.Hosts)
	}
	if len(document.Grants) != 1 || len(document.Grants[0].Src) != 4 {
		t.Fatalf("grants = %#v", document.Grants)
	}
	if len(document.Tests) != 4 {
		t.Fatalf("tests = %#v, want 2 role tests + 2 other-device deny tests", document.Tests)
	}
	for index, source := range []string{"100.64.0.55", "fd7a:115c:a1e0::56"} {
		want := policyTest{Src: source, Deny: []string{WebTag + ":443", WebTag + ":8080", WebTag + ":9002"}}
		if got := document.Tests[2+index]; !reflect.DeepEqual(got, want) {
			t.Fatalf("other device test = %#v, want %#v", got, want)
		}
	}
	if again, err := BuildPolicyPatch(patch.Result, options); err != nil || !again.Empty() {
		t.Fatalf("second build not empty: %v %+v", err, again.Operations)
	}

	// A device that joined later gets its own test, and the existing ones stay as they are.
	options.OtherDevices = append(options.OtherDevices, testIPad)
	later, err := BuildPolicyPatch(patch.Result, options)
	if err != nil || len(later.Operations) != 1 || later.Operations[0].Path != "/tests/-" {
		t.Fatalf("patch for a later device: %v %+v", err, later.Operations)
	}
}

// Tailscale refuses a policy whose tests fail, so a test must leave out the ports that an existing
// rule opens to its source, and keep the others.
func TestBuildPolicyPatchLeavesOutOnlyTheTestsAnExistingRuleFails(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		policy            string
		roleDeny, nasDeny []string
	}{
		"group on 443": {
			`{"grants": [{"src": ["group:family"], "dst": ["tag:ln-web"], "ip": ["tcp:443"]}]}`,
			[]string{"22", "8080", "9002"}, []string{"8080", "9002"},
		},
		"group on a range": {
			`{"grants": [{"src": ["group:family"], "dst": ["*"], "ip": ["8000-9000"]}]}`,
			[]string{"22", "9002"}, []string{"443", "9002"},
		},
		"own Mac on every port": {
			`{"grants": [{"src": ["ledgernode-admin"], "dst": ["tag:ln-web"], "ip": ["*"]}]}`,
			nil, []string{"443", "8080", "9002"},
		},
		"ping only": {
			`{"grants": [{"src": ["*"], "dst": ["*"], "ip": ["icmp:*"]}]}`,
			[]string{"22", "8080", "9002"}, []string{"443", "8080", "9002"},
		},
	} {
		options := testPatchOptions()
		options.OtherDevices = []Device{testNAS}
		patch, err := BuildPolicyPatch([]byte(test.policy), options)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		denied := make(map[string][]string)
		for _, added := range standardPolicy(t, patch.Result).Tests {
			for _, target := range added.Deny {
				denied[added.Src] = append(denied[added.Src], strings.TrimPrefix(target, WebTag+":"))
			}
		}
		for _, role := range Roles {
			if !reflect.DeepEqual(denied[role.Alias], test.roleDeny) {
				t.Errorf("%s: %s denied on %v, want %v", name, role.Alias, denied[role.Alias], test.roleDeny)
			}
		}
		if !reflect.DeepEqual(denied["100.64.0.55"], test.nasDeny) {
			t.Errorf("%s: other device denied on %v, want %v", name, denied["100.64.0.55"], test.nasDeny)
		}
	}
}

func TestExistingRoleDevice(t *testing.T) {
	t.Parallel()
	devices := []Device{testPhone, testMac, testIPad}
	hosts := standardPolicy(t, []byte(connectorPolicyFixture)).Hosts

	device, found, err := ExistingRoleDevice(hosts, AdminHostAlias, devices)
	if err != nil || !found || device.Name != testMac.Name {
		t.Fatalf("admin = %+v, %t, %v", device, found, err)
	}
	if _, found, err := ExistingRoleDevice(hosts, IPadHostAlias, devices); err != nil || found {
		t.Fatalf("iPad found = %t, %v", found, err)
	}
	onlyV4 := map[string]string{PhoneHostAlias: "100.64.0.11"}
	if device, found, err := ExistingRoleDevice(onlyV4, PhoneHostAlias, devices); err != nil || !found ||
		device.Name != testPhone.Name {
		t.Fatalf("phone from IPv4 only = %+v, %t, %v", device, found, err)
	}
	stale := map[string]string{PhoneHostAlias: "100.64.0.50"}
	if _, _, err := ExistingRoleDevice(stale, PhoneHostAlias, devices); !errors.Is(err, ErrStaleAlias) {
		t.Fatalf("stale alias error = %v", err)
	}
	split := map[string]string{PhoneHostAlias: "100.64.0.11", PhoneHostAlias + "-v6": "fd7a:115c:a1e0::10"}
	if _, _, err := ExistingRoleDevice(split, PhoneHostAlias, devices); !errors.Is(err, ErrStaleAlias) {
		t.Fatalf("split alias error = %v", err)
	}
}

func TestInspectPolicy(t *testing.T) {
	t.Parallel()
	inspection, err := InspectPolicy([]byte(connectorPolicyFixture))
	if err != nil || inspection.TagOwnerPresent || inspection.OtherSources != nil || inspection.OtherPorts != nil ||
		inspection.Hosts[AdminHostAlias] != "100.64.0.10" {
		t.Fatalf("inspection = %+v, %v", inspection, err)
	}
	// Provider text rejects C1 and bidirectional controls.
	for _, bad := range []string{"bad\u0085name", "bad\u202ename", "bad\u2066name"} {
		d := Device{Name: bad, OS: "linux", Addresses: []string{"100.64.0.1"}}
		if err := d.validate(); !errors.Is(err, ErrMalformedResponse) {
			t.Errorf("validate(%q) = %v, want ErrMalformedResponse", bad, err)
		}
	}
	for _, policy := range []string{
		`[]`, `{"hosts":[]}`, `{"grants":null}`, `{not-json}`,
		`{"hosts":{},"hosts":{}}`, `{"hosts":{"duplicate":"100.64.0.1","duplicate":"100.64.0.2"}}`,
	} {
		if _, err := InspectPolicy([]byte(policy)); !errors.Is(err, ErrInvalidPolicy) {
			t.Errorf("InspectPolicy(%q) error = %v", policy, err)
		}
	}
}

func TestInspectPolicyFindsWhoElseReachesLnWeb(t *testing.T) {
	t.Parallel()
	everyPort := []int{22, 8080, 9002}
	for _, test := range []struct {
		policy  string
		sources []string
		ports   []int
	}{
		// Everyone.
		{`{"grants": [{"src": ["*"], "dst": ["*"], "ip": ["*"]}]}`, []string{"*"}, everyPort},
		{`{"grants": [{"src": ["autogroup:member"], "dst": ["*"], "ip": ["*"]}]}`, []string{"autogroup:member"}, everyPort},
		{`{"grants": [{"src": ["autogroup:member"], "dst": ["tag:ln-web"], "ip": ["tcp:443"]}]}`, []string{"autogroup:member"}, nil},
		{`{"acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}]}`, []string{"*"}, everyPort},
		{`{"acls": [{"action": "accept", "src": ["autogroup:member"], "dst": ["*:443"]}]}`, []string{"autogroup:member"}, nil},
		// A named group, person, tag or device.
		{`{"grants": [{"src": ["group:family"], "dst": ["*"], "ip": ["*"]}]}`, []string{"group:family"}, everyPort},
		{`{"grants": [{"src": ["group:family"], "dst": ["tag:ln-web"], "ip": ["443"]}]}`, []string{"group:family"}, nil},
		{`{"grants": [{"src": ["friend@example.com"], "dst": ["autogroup:tagged"], "ip": ["tcp:80-443"]}]}`, []string{"friend@example.com"}, nil},
		{`{"grants": [{"src": ["tag:server", "nas"], "dst": ["tag:ln-web"], "ip": ["tcp:8080"]}]}`, []string{"tag:server", "nas"}, []int{8080}},
		{`{"acls": [{"action": "accept", "src": ["group:family"], "dst": ["tag:ln-web:80,443"]}]}`, []string{"group:family"}, nil},
		{`{"acls": [{"action": "accept", "src": ["100.64.0.55"], "dst": ["tag:ln-web:8000-9100"]}]}`, []string{"100.64.0.55"}, []int{8080, 9002}},
		// An extra source beside the role aliases, and one that two rules repeat.
		{`{"grants": [{"src": ["ledgernode-phone", "ledgernode-phone-v6", "nas"], "dst": ["tag:ln-web"], "ip": ["tcp:443"]},
			{"src": ["nas"], "dst": ["*"], "ip": ["tcp:22"]}]}`, []string{"nas"}, []int{22}},
		// The role devices themselves, on more than 443.
		{`{"grants": [{"src": ["ledgernode-admin"], "dst": ["tag:ln-web"], "ip": ["*"]}]}`, nil, everyPort},
		// A port form it cannot read counts as open.
		{`{"grants": [{"src": ["nas"], "dst": ["tag:ln-web"], "ip": ["tcp:https"]}]}`, []string{"nas"}, everyPort},
		// Rules that do not reach ln-web's ports.
		{`{"grants": [{"src": ["group:family"], "dst": ["tag:other"], "ip": ["*"]}]}`, nil, nil},
		{`{"grants": [{"src": ["group:family"], "dst": ["*"], "ip": ["tcp:53", "icmp:*"]}]}`, nil, nil},
		{`{"grants": [{"src": ["group:family"], "dst": ["*"], "app": {"example.com/cap/demo": [{}]}}]}`, nil, nil},
		{`{"acls": [{"action": "accept", "src": ["group:family"], "dst": ["tag:ln-web-other:443", "autogroup:self:*"]}]}`, nil, nil},
	} {
		inspection, err := InspectPolicy([]byte(test.policy))
		if err != nil || !reflect.DeepEqual(inspection.OtherSources, test.sources) ||
			!reflect.DeepEqual(inspection.OtherPorts, test.ports) {
			t.Errorf("%s:\nsources = %v, ports = %v, %v; want %v, %v",
				test.policy, inspection.OtherSources, inspection.OtherPorts, err, test.sources, test.ports)
		}
	}
}

func policySection(t *testing.T, policy []byte, name string) []byte {
	t.Helper()
	value, err := hujson.Parse(append([]byte(nil), policy...))
	if err != nil {
		t.Fatal(err)
	}
	section := value.Find("/" + name)
	if section == nil {
		t.Fatalf("section %s missing", name)
	}

	return section.Pack()
}

func standardPolicy(t *testing.T, policy []byte) policyDocument {
	t.Helper()
	standard, err := hujson.Standardize(append([]byte(nil), policy...))
	if err != nil {
		t.Fatal(err)
	}
	var document policyDocument
	if err := json.Unmarshal(standard, &document); err != nil {
		t.Fatal(err)
	}

	return document
}

func namesOfSections(sections []PolicySection) []string {
	names := make([]string, 0, len(sections))
	for _, section := range sections {
		names = append(names, section.Name)
	}

	return names
}
