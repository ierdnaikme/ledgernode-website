package main

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/ierdnaikme/ledgernode-website/internal/tailnet"
)

// connectorConfiguredPolicy is a policy after ln-connector's tailnet-setup: the phone and admin
// aliases exist, the iPad alias does not.
const connectorConfiguredPolicy = `{
	// existing policy
	"hosts": {
		"ledgernode-phone": "100.64.0.11",
		"ledgernode-phone-v6": "fd7a:115c:a1e0::11",
		"ledgernode-admin": "100.64.0.10",
		"ledgernode-admin-v6": "fd7a:115c:a1e0::10",
	},
	"tagOwners": {"tag:ln-connector": ["autogroup:admin"]},
	"grants": [{
		"src": ["ledgernode-phone", "ledgernode-phone-v6", "ledgernode-admin", "ledgernode-admin-v6"],
		"dst": ["tag:ln-connector"],
		"ip": ["tcp:443"],
	}],
}
`

func TestTailnetSetupReusesConnectorAliasesAndPicksTheIPad(t *testing.T) {
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: setupDevices(),
		key:     "tskey-auth-k-new-one-off",
	}
	installFakeTailnetClient(t, fake)

	var stdout, stderr bytes.Buffer
	// Device 1 (the Mac) is already taken, so the first answer is refused; 3 is the iPad.
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("1\n3\nyes\n"), &stdout, &stderr)
	if err != nil {
		t.Fatalf("error = %v, stderr = %s", err, stderr.String())
	}
	wantCalls := []string{"get-policy", "list-devices", "validate-policy", "set-policy", "create-auth-key"}
	if !reflect.DeepEqual(fake.calls, wantCalls) {
		t.Fatalf("calls = %v", fake.calls)
	}
	if fake.setETag != `"v1"` || !bytes.Equal(fake.validatedPolicy, fake.setPolicy) {
		t.Fatalf("policy round trip: etag=%q", fake.setETag)
	}
	if !bytes.Contains(fake.setPolicy, []byte(`"ledgernode-ipad":"100.64.0.12"`)) ||
		!bytes.Contains(fake.setPolicy, []byte("// existing policy")) {
		t.Fatalf("policy = %s", fake.setPolicy)
	}
	output := stdout.String()
	for _, wanted := range []string{
		"ledgernode-phone already names phone.example.ts.net",
		"ledgernode-admin already names mac.example.ts.net",
		"Tailnet devices:", "Proposed RFC 6902 additions", "tailnet policy updated",
		"TS_AUTHKEY=tskey-auth-k-new-one-off\nTS_EXTRA_ARGS=--advertise-tags=tag:ln-web\n" +
			"LNWEB_PUBLIC_HOST=ln-web.example.ts.net\n",
	} {
		if !strings.Contains(output, wanted) {
			t.Errorf("stdout missing %q:\n%s", wanted, output)
		}
	}
	if !strings.Contains(stderr.String(), "Enter a listed device number that has not already been selected.") {
		t.Errorf("the taken device was not refused:\n%s", stderr.String())
	}
	if strings.Contains(output+stderr.String(), "api-test-secret") {
		t.Fatal("the API access token was printed")
	}
}

func TestTailnetSetupRerunAsksBeforeMinting(t *testing.T) {
	first := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: setupDevices(),
		key:     "tskey-auth-k-first",
	}
	installFakeTailnetClient(t, first)
	var discard bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\n"), &discard, &discard); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		answer    string
		wantCalls []string
		wantKey   bool
	}{
		{"no\n", []string{"get-policy", "list-devices"}, false},
		{"yes\n", []string{"get-policy", "list-devices", "create-auth-key"}, true},
	} {
		again := &fakeTailnetClient{
			policy:  tailnet.PolicyFile{HuJSON: first.setPolicy, ETag: `"v2"`},
			devices: setupDevices(),
			key:     "tskey-auth-k-second",
		}
		installFakeTailnetClient(t, again)
		var stdout, stderr bytes.Buffer
		if err := runTailnetSetup(t.Context(), nil, strings.NewReader(test.answer), &stdout, &stderr); err != nil {
			t.Fatalf("%q: %v", test.answer, err)
		}
		if !reflect.DeepEqual(again.calls, test.wantCalls) {
			t.Fatalf("%q: calls = %v", test.answer, again.calls)
		}
		output := stdout.String()
		if !strings.Contains(output, "nothing to change") ||
			!strings.Contains(output, "LNWEB_PUBLIC_HOST=ln-web.example.ts.net") ||
			strings.Contains(output, "TS_AUTHKEY=") != test.wantKey {
			t.Fatalf("%q: stdout = %s", test.answer, output)
		}
	}
}

func TestTailnetSetupCancelLeavesThePolicy(t *testing.T) {
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: setupDevices(),
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nno\n"), &stdout, &stderr)
	if !errors.Is(err, errSetupCancelled) || !reflect.DeepEqual(fake.calls, []string{"get-policy", "list-devices"}) {
		t.Fatalf("error = %v, calls = %v", err, fake.calls)
	}
}

func TestTailnetSetupReportsAConcurrentEdit(t *testing.T) {
	fake := &fakeTailnetClient{
		policy:       tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"old"`},
		devices:      setupDevices(),
		setPolicyErr: tailnet.ErrETagConflict,
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\n"), &stdout, &stderr)
	if err == nil || !strings.Contains(err.Error(), "re-run") {
		t.Fatalf("error = %v", err)
	}
	if strings.Contains(strings.Join(fake.calls, ","), "create-auth-key") {
		t.Fatal("a key was minted after a failed policy update")
	}
}

func TestTailnetSetupRefusesAStaleAlias(t *testing.T) {
	stale := strings.Replace(connectorConfiguredPolicy, `"100.64.0.10"`, `"100.64.0.77"`, 1)
	stale = strings.Replace(stale, `"fd7a:115c:a1e0::10"`, `"fd7a:115c:a1e0::77"`, 1)
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(stale), ETag: `"v1"`},
		devices: setupDevices(),
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	err := runTailnetSetup(t.Context(), nil, strings.NewReader(""), &stdout, &stderr)
	if !errors.Is(err, tailnet.ErrStaleAlias) || !strings.Contains(err.Error(), "ledgernode-admin") {
		t.Fatalf("error = %v", err)
	}
}

func TestTailnetSetupWarnsAboutWildcardAndExistingHostname(t *testing.T) {
	policy := `{"acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}]}`
	devices := append(setupDevices(), tailnet.Device{Name: "ln-web.example.ts.net", OS: "linux",
		Addresses: []string{"100.64.0.30", "fd7a:115c:a1e0::30"}, Tags: []string{"tag:ln-web"}})
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(policy), ETag: `"v1"`},
		devices: devices,
		key:     "tskey-auth-k-wild",
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	// An ln-web device that already carries the tag is left alone, and the key needs a yes.
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("2\n1\n3\nyes\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	output := stdout.String()
	if !strings.Contains(output, `let these sources reach ln-web: "*".`) ||
		!strings.Contains(output, "ports of ln-web besides 443: 22, 8080, 9002.") ||
		!strings.Contains(output, "ln-web.example.ts.net already carries tag:ln-web") ||
		!strings.Contains(output, "a device named ln-web.example.ts.net already exists") ||
		!strings.Contains(output, "TS_AUTHKEY=tskey-auth-k-wild") {
		t.Fatalf("stdout = %s", output)
	}
	if bytes.Contains(fake.setPolicy, []byte(`"deny"`)) {
		t.Fatalf("deny tests under a wildcard rule: %s", fake.setPolicy)
	}
}

func TestTailnetSetupTagsAnUntaggedInstall(t *testing.T) {
	devices := append(setupDevices(), untaggedWebDevice())
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: devices,
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatalf("error = %v, stderr = %s", err, stderr.String())
	}
	wantCalls := []string{"get-policy", "list-devices", "validate-policy", "set-policy", "set-device-tags", "disable-key-expiry"}
	if !reflect.DeepEqual(fake.calls, wantCalls) {
		t.Fatalf("calls = %v", fake.calls)
	}
	if fake.taggedNodeID != "nWeb1CNTRL" || !reflect.DeepEqual(fake.tags, []string{"tag:ln-web"}) ||
		fake.keyExpiryNodeID != "nWeb1CNTRL" {
		t.Fatalf("tagged %q with %v, keyExpiryNodeID=%q", fake.taggedNodeID, fake.tags, fake.keyExpiryNodeID)
	}
	output := stdout.String()
	for _, wanted := range []string{
		"without tag:ln-web (the default install)", "stops belonging to owner@example.com",
		"ln-web.example.ts.net now carries tag:ln-web", "Disabled key expiry on ln-web.example.ts.net",
		"TS_EXTRA_ARGS=--advertise-tags=tag:ln-web\nLNWEB_PUBLIC_HOST=ln-web.example.ts.net\n",
	} {
		if !strings.Contains(output, wanted) {
			t.Errorf("stdout missing %q:\n%s", wanted, output)
		}
	}
	if strings.Contains(output, "TS_AUTHKEY=") {
		t.Fatalf("a key was printed for a device tagged in place:\n%s", output)
	}
}

func TestTailnetSetupDeclinedTaggingFallsBackToAKey(t *testing.T) {
	devices := append(setupDevices(), untaggedWebDevice())
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: devices,
		key:     "tskey-auth-k-fallback",
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nno\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(fake.calls, ","), "set-device-tags") {
		t.Fatalf("the device was tagged after a no: %v", fake.calls)
	}
	output := stdout.String()
	if !strings.Contains(output, "a device named ln-web.example.ts.net already exists") ||
		!strings.Contains(output, "TS_AUTHKEY=tskey-auth-k-fallback") {
		t.Fatalf("stdout = %s", output)
	}
}

func TestTailnetSetupDeclinedTaggingAndKeyLeavesDeviceUnchanged(t *testing.T) {
	devices := append(setupDevices(), untaggedWebDevice())
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: devices,
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nno\nno\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	wantCalls := []string{"get-policy", "list-devices", "validate-policy", "set-policy"}
	if !reflect.DeepEqual(fake.calls, wantCalls) {
		t.Fatalf("calls = %v", fake.calls)
	}
	output := stdout.String()
	if !strings.Contains(output, "Left ln-web.example.ts.net unchanged; no auth key created.") {
		t.Fatalf("stdout = %s", output)
	}
	if strings.Contains(output, "TS_EXTRA_ARGS=") || strings.Contains(output, "TS_AUTHKEY=") {
		t.Fatalf("unexpected .env lines when device was left unchanged:\n%s", output)
	}
}

func TestTailnetSetupAddsWebTagToDeviceWithOtherTags(t *testing.T) {
	device := untaggedWebDevice()
	device.User = ""
	device.Tags = []string{"tag:other"}
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: append(setupDevices(), device),
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(fake.tags, []string{"tag:other", "tag:ln-web"}) {
		t.Fatalf("tags = %v", fake.tags)
	}
	output := stdout.String()
	if strings.Contains(output, "default install") || !strings.Contains(output, "with tag:other (without tag:ln-web)") {
		t.Fatalf("stdout = %s", output)
	}
}

func TestTailnetSetupReportsKeyExpiryFailureAfterTagging(t *testing.T) {
	fake := &fakeTailnetClient{
		policy:              tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices:             append(setupDevices(), untaggedWebDevice()),
		disableKeyExpiryErr: tailnet.ErrAuthorization,
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nyes\n"), &stdout, &stderr)
	if !errors.Is(err, tailnet.ErrAuthorization) || !strings.Contains(err.Error(), "Machines page") {
		t.Fatalf("error = %v", err)
	}
}

func TestTailnetSetupNeedsTheNodeIDToTag(t *testing.T) {
	device := untaggedWebDevice()
	device.NodeID = ""
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: append(setupDevices(), device),
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\nyes\n"), &stdout, &stderr)
	if err == nil || !strings.Contains(err.Error(), "Edit ACL tags") {
		t.Fatalf("error = %v", err)
	}
	if strings.Contains(strings.Join(fake.calls, ","), "set-device-tags") {
		t.Fatalf("calls = %v", fake.calls)
	}
}

func TestPublicHostFor(t *testing.T) {
	t.Parallel()
	selected := map[string]tailnet.Device{"a": {Name: "Mac.Example.ts.net."}, "b": {Name: "ipad.example.ts.net"}}
	if host, err := publicHostFor(selected, "ln-web"); err != nil || host != "ln-web.example.ts.net" {
		t.Fatalf("host = %q, %v", host, err)
	}
	selected["c"] = tailnet.Device{Name: "phone.other.ts.net"}
	if _, err := publicHostFor(selected, "ln-web"); err == nil {
		t.Fatal("disagreeing domains were accepted")
	}
	if _, err := publicHostFor(map[string]tailnet.Device{"a": {Name: "mac"}}, "ln-web"); err == nil {
		t.Fatal("a name without a tailnet domain was accepted")
	}
}

func TestTailnetSetupRejectsBadFlags(t *testing.T) {
	t.Setenv("TS_API_ACCESS_TOKEN", "")
	var stdout, stderr bytes.Buffer
	for _, arguments := range [][]string{{"--hostname", "LN_WEB"}, {"extra"}} {
		if err := runTailnetSetup(t.Context(), arguments, strings.NewReader(""), &stdout, &stderr); err == nil {
			t.Errorf("%v accepted", arguments)
		}
	}
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader(""), &stdout, &stderr); err == nil ||
		!strings.Contains(err.Error(), "TS_API_ACCESS_TOKEN") {
		t.Fatalf("missing token error = %v", err)
	}
}

func TestTailnetSetupDocumentsScopedTokenAndPromptPreference(t *testing.T) {
	for _, want := range []string{"hidden prompt", "shortest expiry", "OAuth", "tag:ln-web"} {
		if !strings.Contains(usage, want) {
			t.Errorf("usage missing %q", want)
		}
	}
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: setupDevices(),
		key:     "tskey-auth-k-doc",
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nno\n"), &stdout, &stderr); !errors.Is(err, errSetupCancelled) {
		t.Fatalf("error = %v", err)
	}
	if !strings.Contains(stderr.String(), "prefer the hidden prompt") {
		t.Errorf("stderr missing prompt-preference note: %s", stderr.String())
	}
	if strings.Contains(stdout.String()+stderr.String(), "api-test-secret") {
		t.Fatal("token leaked in output")
	}
}

// A rule for a named group or person is as much a way in as an allow-all rule. The warning names the
// source, also when the policy needs no change, and quotes it so that it cannot steer the terminal.
func TestTailnetSetupWarnsAboutANamedSource(t *testing.T) {
	policy := strings.Replace(connectorConfiguredPolicy, `"grants": [`, `"grants": [
		{"src": ["group:family", "friend\u001b[2J@example.com"], "dst": ["tag:ln-web"], "ip": ["tcp:443"]}, `, 1)
	first := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(policy), ETag: `"v1"`},
		devices: append(setupDevices(), otherPeers()...),
		key:     "tskey-auth-k-named",
	}
	installFakeTailnetClient(t, first)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatalf("error = %v, stderr = %s", err, stderr.String())
	}
	const warning = `Warning: existing rules also let these sources reach ln-web: "group:family", "friend\x1b[2J@example.com".`
	if !strings.Contains(stdout.String(), warning) || strings.Contains(stdout.String(), "\x1b") ||
		strings.Contains(stdout.String(), "besides 443") {
		t.Fatalf("stdout = %s", stdout.String())
	}
	// The rule opens 443 only, so the tests for the other ports stay.
	if bytes.Contains(first.setPolicy, []byte(`"deny":["tag:ln-web:443"`)) ||
		!bytes.Contains(first.setPolicy, []byte(`{"src":"100.64.0.55","deny":["tag:ln-web:8080","tag:ln-web:9002"]}`)) {
		t.Fatalf("policy = %s", first.setPolicy)
	}

	again := &fakeTailnetClient{
		policy: tailnet.PolicyFile{HuJSON: first.setPolicy, ETag: `"v2"`}, devices: first.devices,
	}
	installFakeTailnetClient(t, again)
	stdout.Reset()
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("no\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout.String(), warning) || !strings.Contains(stdout.String(), "nothing to change") {
		t.Fatalf("stdout of the second run = %s", stdout.String())
	}
}

func TestTailnetSetupSkipsOptionalIPadAndDeniesOtherPeers(t *testing.T) {
	web := untaggedWebDevice()
	fake := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: append(append(setupDevices()[:2], otherPeers()...), web), // no iPad
		key:     "tskey-auth-k-two-devices",
	}
	installFakeTailnetClient(t, fake)
	var stdout, stderr bytes.Buffer
	// Empty line skips the optional iPad; the first "yes" confirms the policy patch, the second the tag.
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("\nyes\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatalf("error = %v, stderr = %s", err, stderr.String())
	}
	if bytes.Contains(fake.setPolicy, []byte(`ledgernode-ipad`)) {
		t.Fatalf("skipped iPad still appeared in policy:\n%s", fake.setPolicy)
	}
	for _, source := range []string{"100.64.0.55", "100.64.0.56"} {
		want := `{"src":"` + source + `","deny":["tag:ln-web:443","tag:ln-web:8080","tag:ln-web:9002"]}`
		if !bytes.Contains(fake.setPolicy, []byte(want)) {
			t.Errorf("policy missing %s:\n%s", want, fake.setPolicy)
		}
	}
	if bytes.Contains(fake.setPolicy, []byte(web.Addresses[0])) {
		t.Errorf("ln-web got a test against itself:\n%s", fake.setPolicy)
	}
	if strings.Contains(stdout.String(), "Warning:") {
		t.Errorf("a warning without a reason:\n%s", stdout.String())
	}
}

// The first run skips the iPad, which then counts as a device to keep out. Selecting it later must
// name the test in the way, before anything is written.
func TestTailnetSetupNamesTheTestThatKeepsALaterDeviceOut(t *testing.T) {
	first := &fakeTailnetClient{
		policy:  tailnet.PolicyFile{HuJSON: []byte(connectorConfiguredPolicy), ETag: `"v1"`},
		devices: setupDevices(),
		key:     "tskey-auth-k-skipped",
	}
	installFakeTailnetClient(t, first)
	var stdout, stderr bytes.Buffer
	if err := runTailnetSetup(t.Context(), nil, strings.NewReader("\nyes\n"), &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	again := &fakeTailnetClient{
		policy: tailnet.PolicyFile{HuJSON: first.setPolicy, ETag: `"v2"`}, devices: setupDevices(),
	}
	installFakeTailnetClient(t, again)
	err := runTailnetSetup(t.Context(), nil, strings.NewReader("3\nyes\n"), &stdout, &stderr)
	if !errors.Is(err, tailnet.ErrDeniedByTest) || !strings.Contains(err.Error(), "the source 100.64.0.12 ") {
		t.Fatalf("error = %v", err)
	}
	if !reflect.DeepEqual(again.calls, []string{"get-policy", "list-devices"}) {
		t.Fatalf("calls = %v", again.calls)
	}
}

type fakeTailnetClient struct {
	policy              tailnet.PolicyFile
	devices             []tailnet.Device
	key                 string
	setPolicyErr        error
	disableKeyExpiryErr error
	calls               []string
	validatedPolicy     []byte
	setPolicy           []byte
	setETag             string
	taggedNodeID        string
	tags                []string
	keyExpiryNodeID     string
}

func (f *fakeTailnetClient) GetPolicy(context.Context) (tailnet.PolicyFile, error) {
	f.calls = append(f.calls, "get-policy")

	return f.policy, nil
}

func (f *fakeTailnetClient) ValidatePolicy(_ context.Context, policy []byte) error {
	f.calls = append(f.calls, "validate-policy")
	f.validatedPolicy = append([]byte(nil), policy...)

	return nil
}

func (f *fakeTailnetClient) SetPolicy(_ context.Context, policy []byte, etag string) error {
	f.calls = append(f.calls, "set-policy")
	f.setPolicy = append([]byte(nil), policy...)
	f.setETag = etag

	return f.setPolicyErr
}

func (f *fakeTailnetClient) ListDevices(context.Context) ([]tailnet.Device, error) {
	f.calls = append(f.calls, "list-devices")

	return append([]tailnet.Device(nil), f.devices...), nil
}

func (f *fakeTailnetClient) CreateAuthKey(context.Context) (string, error) {
	f.calls = append(f.calls, "create-auth-key")
	if f.key == "" {
		return "", errors.New("unexpected auth-key creation")
	}

	return f.key, nil
}

func (f *fakeTailnetClient) SetDeviceTags(_ context.Context, nodeID string, tags []string) error {
	f.calls = append(f.calls, "set-device-tags")
	f.taggedNodeID = nodeID
	f.tags = append([]string(nil), tags...)

	return nil
}

func (f *fakeTailnetClient) DisableKeyExpiry(_ context.Context, nodeID string) error {
	f.calls = append(f.calls, "disable-key-expiry")
	f.keyExpiryNodeID = nodeID

	return f.disableKeyExpiryErr
}

func installFakeTailnetClient(t *testing.T, fake *fakeTailnetClient) {
	t.Helper()
	t.Setenv("TS_API_ACCESS_TOKEN", "api-test-secret")
	previous := newTailnetClient
	newTailnetClient = func(token string) (tailnet.Client, error) {
		if token != "api-test-secret" {
			t.Errorf("token = %q", token)
		}

		return fake, nil
	}
	t.Cleanup(func() { newTailnetClient = previous })
}

func setupDevices() []tailnet.Device {
	return []tailnet.Device{
		{Name: "mac.example.ts.net", OS: "macOS", User: "owner@example.com",
			Addresses: []string{"100.64.0.10", "fd7a:115c:a1e0::10"}},
		{Name: "phone.example.ts.net", OS: "iOS", User: "owner@example.com",
			Addresses: []string{"100.64.0.11", "fd7a:115c:a1e0::11"}},
		{Name: "ipad.example.ts.net", OS: "iOS", User: "owner@example.com",
			Addresses: []string{"100.64.0.12", "fd7a:115c:a1e0::12"}},
	}
}

// otherPeers are tailnet devices that take no part in the setup.
func otherPeers() []tailnet.Device {
	return []tailnet.Device{
		{Name: "nas.example.ts.net", OS: "linux", User: "owner@example.com",
			Addresses: []string{"100.64.0.55", "fd7a:115c:a1e0::55"}},
		{Name: "laptop.example.ts.net", OS: "windows", User: "friend@example.com",
			Addresses: []string{"100.64.0.56", "fd7a:115c:a1e0::56"}},
	}
}

// untaggedWebDevice is an ln-web sidecar from the default install: owned by its user, no tag.
func untaggedWebDevice() tailnet.Device {
	return tailnet.Device{NodeID: "nWeb1CNTRL", Name: "ln-web.example.ts.net", OS: "linux",
		User: "owner@example.com", Addresses: []string{"100.64.0.30", "fd7a:115c:a1e0::30"}}
}
