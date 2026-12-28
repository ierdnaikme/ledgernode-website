package main

// tailnet-setup is the optional hardening step; the default install joins the tailnet untagged.
// It is adapted from ln-connector's command of the same name. It only ever adds to the tailnet
// policy: the tag:ln-web owner, host aliases for the phone, the Mac and the iPad (reusing
// ln-connector's aliases when they exist), one grant to tag:ln-web on TCP 443, and policy tests.
// It then tags an ln-web device already installed untagged, or mints a one-off auth key for
// tag:ln-web, and prints the Compose stack's .env lines (TS_EXTRA_ARGS and LNWEB_PUBLIC_HOST).

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/ierdnaikme/ledgernode-website/internal/tailnet"
	"golang.org/x/term"
)

const defaultTailnetHostname = "ln-web"

var (
	newTailnetClient = func(token string) (tailnet.Client, error) {
		return tailnet.NewClient(token, tailnet.ClientConfig{})
	}
	readTerminalPassword = term.ReadPassword
	isTerminal           = term.IsTerminal
	errSetupCancelled    = errors.New("tailnet setup cancelled; policy was not changed")
)

type setupPrompter struct {
	input  *bufio.Scanner
	output io.Writer
}

func runTailnetSetup(
	ctx context.Context,
	arguments []string,
	stdin io.Reader,
	stdout, stderr io.Writer,
) error {
	flags := flag.NewFlagSet("tailnet-setup", flag.ContinueOnError)
	flags.SetOutput(stderr)
	hostname := flags.String("hostname", defaultTailnetHostname, "Tailscale sidecar hostname")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("tailnet-setup accepts no positional arguments")
	}
	if !validHostname(*hostname) {
		return errors.New("tailnet-setup: --hostname must be a lowercase DNS label")
	}

	accessToken, err := tailnetAccessToken(stdin, stderr)
	if err != nil {
		return err
	}
	client, err := newTailnetClient(accessToken)
	if err != nil {
		return err
	}
	defer func() {
		_, _ = fmt.Fprintln(stderr, "Reminder: revoke the Tailscale API access token in the admin console.")
	}()

	policy, err := client.GetPolicy(ctx)
	if err != nil {
		return err
	}
	inspection, err := tailnet.InspectPolicy(policy.HuJSON)
	if err != nil {
		return err
	}
	devices, err := client.ListDevices(ctx)
	if err != nil {
		return err
	}
	prompter := newSetupPrompter(stdin, stderr)
	selected, err := selectRoleDevices(prompter, stdout, inspection, devices)
	if err != nil {
		return err
	}
	if err := printAccessWarnings(stdout, inspection); err != nil {
		return err
	}

	publicHost, err := publicHostFor(selected, *hostname)
	if err != nil {
		return err
	}

	patch, err := tailnet.BuildPolicyPatch(policy.HuJSON, tailnet.PatchOptions{
		Devices: selected, OtherDevices: unselectedPeers(devices, selected, publicHost),
	})
	if err != nil {
		return err
	}
	policyChanged := !patch.Empty()
	if !policyChanged {
		if _, err := fmt.Fprintln(stdout, "tailnet already configured for ln-web; nothing to change"); err != nil {
			return fmt.Errorf("print setup status: %w", err)
		}
	} else if err := applyPolicyPatch(ctx, client, prompter, stdout, policy, patch); err != nil {
		return err
	}

	return finishTailnetSetup(ctx, client, prompter, stdout, devices, publicHost, policyChanged)
}

// printAccessWarnings names what the existing rules open on ln-web beyond the selected devices on
// 443. The names come from the policy, so they are quoted: a control character must not reach the
// terminal.
func printAccessWarnings(output io.Writer, inspection tailnet.PolicyInspection) error {
	if len(inspection.OtherSources) > 0 {
		sources := make([]string, 0, len(inspection.OtherSources))
		for _, source := range inspection.OtherSources {
			sources = append(sources, strconv.Quote(source))
		}
		if _, err := fmt.Fprintf(output, "Warning: existing rules also let these sources reach ln-web: %s.\n",
			strings.Join(sources, ", ")); err != nil {
			return fmt.Errorf("print access warning: %w", err)
		}
	}
	if len(inspection.OtherPorts) > 0 {
		ports := make([]string, 0, len(inspection.OtherPorts))
		for _, port := range inspection.OtherPorts {
			ports = append(ports, strconv.Itoa(port))
		}
		if _, err := fmt.Fprintf(output, "Warning: existing rules open ports of ln-web besides 443: %s.\n",
			strings.Join(ports, ", ")); err != nil {
			return fmt.Errorf("print access warning: %w", err)
		}
	}
	if len(inspection.OtherSources) > 0 || len(inspection.OtherPorts) > 0 {
		if _, err := fmt.Fprintln(output, "This tool leaves those rules unchanged and leaves out the policy tests "+
			"they would fail. To close the access, narrow the rules in the policy editor and run this tool again."); err != nil {
			return fmt.Errorf("print access warning: %w", err)
		}
	}

	return nil
}

// unselectedPeers returns the tailnet devices that are neither a selected role nor the ln-web host
// itself, for the policy tests that they cannot reach ln-web.
func unselectedPeers(devices []tailnet.Device, selected map[string]tailnet.Device, publicHost string) []tailnet.Device {
	taken := selectedIndexes(devices, selected)
	peers := make([]tailnet.Device, 0, len(devices))
	for index, device := range devices {
		if !taken[index] && !strings.EqualFold(strings.TrimSuffix(device.Name, "."), publicHost) {
			peers = append(peers, device)
		}
	}

	return peers
}

// selectRoleDevices reuses the device an existing alias pair points at and asks for the others.
// Optional roles (such as the iPad) may be skipped.
func selectRoleDevices(
	prompter *setupPrompter,
	output io.Writer,
	inspection tailnet.PolicyInspection,
	devices []tailnet.Device,
) (map[string]tailnet.Device, error) {
	selected := make(map[string]tailnet.Device, len(tailnet.Roles))
	listed := false
	for _, role := range tailnet.Roles {
		device, found, err := tailnet.ExistingRoleDevice(inspection.Hosts, role.Alias, devices)
		if err != nil {
			return nil, fmt.Errorf("%s: %w; fix or remove it in the policy editor", role.Alias, err)
		}
		if found {
			if _, err := fmt.Fprintf(output, "%s already names %s; reusing it for %s.\n",
				role.Alias, device.Name, role.Label); err != nil {
				return nil, fmt.Errorf("print selection: %w", err)
			}
			selected[role.Alias] = device
			continue
		}
		excluded := selectedIndexes(devices, selected)
		if role.Optional && len(devices) <= len(excluded) {
			if _, err := fmt.Fprintf(output, "No remaining device for optional %s (%s); skipping.\n",
				role.Label, role.Alias); err != nil {
				return nil, fmt.Errorf("print selection: %w", err)
			}
			continue
		}
		if !listed {
			if err := printDevices(output, devices); err != nil {
				return nil, err
			}
			listed = true
		}
		prompt := fmt.Sprintf("Select %s (%s)", role.Label, role.Alias)
		if role.Optional {
			prompt += ", or press Enter to skip"
		}
		index, skipped, err := prompter.pickDevice(prompt, devices, excluded, role.Optional)
		if err != nil {
			return nil, err
		}
		if skipped {
			continue
		}
		selected[role.Alias] = devices[index]
	}

	return selected, nil
}

func selectedIndexes(devices []tailnet.Device, selected map[string]tailnet.Device) map[int]bool {
	indexes := make(map[int]bool, len(selected))
	for index, device := range devices {
		for _, chosen := range selected {
			if device.Name == chosen.Name {
				indexes[index] = true
			}
		}
	}

	return indexes
}

func applyPolicyPatch(
	ctx context.Context,
	client tailnet.Client,
	prompter *setupPrompter,
	output io.Writer,
	policy tailnet.PolicyFile,
	patch tailnet.PolicyPatch,
) error {
	if err := printPolicyProposal(output, patch); err != nil {
		return err
	}
	confirmed, err := prompter.confirm("Apply this policy change? Type yes")
	if err != nil {
		return err
	}
	if !confirmed {
		return errSetupCancelled
	}
	if err := client.ValidatePolicy(ctx, patch.Result); err != nil {
		return err
	}
	if err := client.SetPolicy(ctx, patch.Result, policy.ETag); err != nil {
		if errors.Is(err, tailnet.ErrETagConflict) {
			return errors.New("policy changed in the console while this tool ran; re-run")
		}

		return err
	}
	if _, err := fmt.Fprintln(output, "tailnet policy updated"); err != nil {
		return fmt.Errorf("print setup status: %w", err)
	}

	return nil
}

// finishTailnetSetup brings the ln-web device under tag:ln-web and prints the .env lines. A
// device already installed without tag:ln-web is tagged in place through the API (and its key
// expiry disabled), which needs no new key; otherwise it mints a one-off key, asking first when
// the policy was already in place or a device of that name exists, so a re-run does not mint keys
// by accident.
func finishTailnetSetup(
	ctx context.Context,
	client tailnet.Client,
	prompter *setupPrompter,
	output io.Writer,
	devices []tailnet.Device,
	publicHost string,
	policyChanged bool,
) error {
	existing, found := deviceNamed(devices, publicHost)
	alreadyTagged := found && existing.HasTag(tailnet.WebTag)
	mint := policyChanged && !found
	switch {
	case alreadyTagged:
		if _, err := fmt.Fprintf(output, "%s already carries %s.\n", publicHost, tailnet.WebTag); err != nil {
			return fmt.Errorf("print device status: %w", err)
		}
	case found:
		tagged, err := tagExistingDevice(ctx, client, prompter, output, existing, publicHost)
		if err != nil || tagged {
			if err == nil {
				err = printEnvLines(output, "", publicHost)
			}

			return err
		}
	}
	if !mint {
		var err error
		mint, err = prompter.confirm("Create a new one-off auth key for " + tailnet.WebTag + "? Type yes")
		if err != nil {
			return err
		}
	}
	if found && !alreadyTagged && !mint {
		if _, err := fmt.Fprintf(output, "Left %s unchanged; no auth key created.\n", publicHost); err != nil {
			return fmt.Errorf("print device status: %w", err)
		}

		return nil
	}
	key := ""
	if mint {
		if found {
			if _, err := fmt.Fprintf(output, "Note: a device named %s already exists. A new sidecar would get "+
				"another name (and LNWEB_PUBLIC_HOST would be wrong): remove the old device on the "+
				"Machines page first, unless it is this deployment.\n", publicHost); err != nil {
				return fmt.Errorf("print hostname note: %w", err)
			}
		}
		var err error
		if key, err = client.CreateAuthKey(ctx); err != nil {
			return err
		}
	}

	return printEnvLines(output, key, publicHost)
}

// tagExistingDevice offers to tag a device that does not yet carry tag:ln-web, then disables its
// key expiry. Tagging keeps its name, address and state; Tailscale drops its user owner.
func tagExistingDevice(
	ctx context.Context,
	client tailnet.Client,
	prompter *setupPrompter,
	output io.Writer,
	device tailnet.Device,
	publicHost string,
) (bool, error) {
	if len(device.Tags) == 0 {
		if _, err := fmt.Fprintf(output, "%s is in the tailnet without %s (the default install). Tagging it "+
			"keeps its name and address and needs no new key; it stops belonging to %s and its key "+
			"expiry will be disabled.\n", publicHost, tailnet.WebTag, ownerLabel(device)); err != nil {
			return false, fmt.Errorf("print device status: %w", err)
		}
	} else {
		if _, err := fmt.Fprintf(output, "%s is in the tailnet with %s (without %s). Adding %s keeps its "+
			"name, address and existing tags, needs no new key, and disables its key expiry.\n",
			publicHost, strings.Join(device.Tags, ", "), tailnet.WebTag, tailnet.WebTag); err != nil {
			return false, fmt.Errorf("print device status: %w", err)
		}
	}
	confirmed, err := prompter.confirm("Tag " + publicHost + " with " + tailnet.WebTag + " now? Type yes")
	if err != nil || !confirmed {
		return false, err
	}
	if device.NodeID == "" {
		return false, errors.New("the Tailscale API did not return the device's ID; add " + tailnet.WebTag +
			" on the Machines page (Edit ACL tags) instead")
	}
	tags := append(append([]string(nil), device.Tags...), tailnet.WebTag)
	if err := client.SetDeviceTags(ctx, device.NodeID, tags); err != nil {
		return false, err
	}
	if _, err := fmt.Fprintf(output, "%s now carries %s.\n", publicHost, tailnet.WebTag); err != nil {
		return false, fmt.Errorf("print device status: %w", err)
	}
	if err := client.DisableKeyExpiry(ctx, device.NodeID); err != nil {
		return false, fmt.Errorf("%s now carries %s, but disabling key expiry failed (%w); disable key "+
			"expiry on the Machines page", publicHost, tailnet.WebTag, err)
	}
	if _, err := fmt.Fprintf(output, "Disabled key expiry on %s.\n", publicHost); err != nil {
		return false, fmt.Errorf("print device status: %w", err)
	}

	return true, nil
}

func deviceNamed(devices []tailnet.Device, name string) (tailnet.Device, bool) {
	for _, device := range devices {
		if strings.EqualFold(strings.TrimSuffix(device.Name, "."), name) {
			return device, true
		}
	}

	return tailnet.Device{}, false
}

func ownerLabel(device tailnet.Device) string {
	if device.User == "" {
		return "its owner"
	}

	return device.User
}

// printEnvLines prints the .env lines for the hardened stack. TS_EXTRA_ARGS makes the sidecar ask
// for the tag whenever it logs in again (a new key after its state is lost); a running node keeps
// the tag it has.
func printEnvLines(output io.Writer, key, publicHost string) error {
	lines := make([]string, 0, 3)
	note := ""
	if key != "" {
		lines = append(lines, "TS_AUTHKEY="+key)
		note = " (the key is single use, valid for one hour, and printed only once)"
	}
	lines = append(lines, "TS_EXTRA_ARGS=--advertise-tags="+tailnet.WebTag, "LNWEB_PUBLIC_HOST="+publicHost)
	if _, err := fmt.Fprintf(output,
		"\nPut these lines in the ledgernode-web stack's .env%s:\n\n%s\n\n", note,
		strings.Join(lines, "\n")); err != nil {
		return fmt.Errorf("print env lines: %w", err)
	}

	return nil
}

// publicHostFor derives the sidecar's MagicDNS name from the tailnet DNS name of the selected
// devices (shared-in devices from other tailnets can carry a different one).
func publicHostFor(selected map[string]tailnet.Device, hostname string) (string, error) {
	domain := ""
	for _, device := range selected {
		_, rest, ok := strings.Cut(strings.ToLower(strings.TrimSuffix(device.Name, ".")), ".")
		if !ok || !strings.HasSuffix(rest, ".ts.net") {
			continue
		}
		if domain != "" && rest != domain {
			return "", errors.New("the selected devices disagree on the tailnet DNS name")
		}
		domain = rest
	}
	if domain == "" {
		return "", errors.New("no selected device has a .ts.net name; is MagicDNS enabled?")
	}

	return hostname + "." + domain, nil
}

func tailnetAccessToken(stdin io.Reader, stderr io.Writer) (string, error) {
	if token := os.Getenv("TS_API_ACCESS_TOKEN"); token != "" {
		_, _ = fmt.Fprintln(stderr, "Note: prefer the hidden prompt over TS_API_ACCESS_TOKEN so the token stays out of shell history.")

		return token, nil
	}
	terminal, ok := stdin.(*os.File)
	if !ok {
		return "", errors.New("TS_API_ACCESS_TOKEN is unset and standard input is not a terminal")
	}
	// x/term accepts int even though os.File exposes uintptr. File descriptors on supported Unix
	// platforms are bounded signed integers.
	terminalFD := int(terminal.Fd()) //nolint:gosec // See invariant above.
	if !isTerminal(terminalFD) {
		return "", errors.New("TS_API_ACCESS_TOKEN is unset and standard input is not a terminal")
	}
	_, _ = fmt.Fprintln(stderr, "Use a token with the shortest expiry (or a scoped OAuth client limited to policy, devices (read, and write to tag an existing ln-web device) and tag:ln-web auth keys; lnweb requires the tskey-api- prefix) and revoke it afterwards.")
	if _, err := io.WriteString(stderr, "Tailscale API access token: "); err != nil {
		return "", fmt.Errorf("print token prompt: %w", err)
	}
	secret, err := readTerminalPassword(terminalFD)
	_, _ = fmt.Fprintln(stderr)
	defer clear(secret)
	if err != nil {
		return "", errors.New("read Tailscale API access token from terminal")
	}
	if len(secret) == 0 {
		return "", errors.New("tailscale API access token is required")
	}

	return string(secret), nil
}

func newSetupPrompter(input io.Reader, output io.Writer) *setupPrompter {
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 128), 4096)

	return &setupPrompter{input: scanner, output: output}
}

func (p *setupPrompter) line(prompt string) (string, error) {
	if _, err := fmt.Fprintf(p.output, "%s: ", prompt); err != nil {
		return "", fmt.Errorf("print setup prompt: %w", err)
	}
	if !p.input.Scan() {
		if err := p.input.Err(); err != nil {
			return "", fmt.Errorf("read setup response: %w", err)
		}

		return "", errors.New("setup input ended before a response was received")
	}

	return strings.TrimSpace(p.input.Text()), nil
}

func (p *setupPrompter) confirm(prompt string) (bool, error) {
	response, err := p.line(prompt)

	return response == "yes", err
}

func (p *setupPrompter) pickDevice(prompt string, devices []tailnet.Device, excluded map[int]bool, optional bool) (int, bool, error) {
	if len(devices) <= len(excluded) {
		return 0, false, errors.New("no unselected Tailscale device is available")
	}
	for {
		response, err := p.line(prompt)
		if err != nil {
			return 0, false, err
		}
		if optional && (response == "" || strings.EqualFold(response, "skip")) {
			return 0, true, nil
		}
		selection, err := strconv.Atoi(response)
		if err == nil && selection >= 1 && selection <= len(devices) && !excluded[selection-1] {
			return selection - 1, false, nil
		}
		if _, err := fmt.Fprintln(p.output, "Enter a listed device number that has not already been selected."); err != nil {
			return 0, false, fmt.Errorf("print selection guidance: %w", err)
		}
	}
}

func printDevices(output io.Writer, devices []tailnet.Device) error {
	if _, err := fmt.Fprintln(output, "Tailnet devices:"); err != nil {
		return fmt.Errorf("print devices: %w", err)
	}
	for index, device := range devices {
		user := device.User
		if user == "" {
			user = "-"
		}
		if _, err := fmt.Fprintf(output, "%d) %s | OS: %s | user: %s | addresses: %s\n",
			index+1, device.Name, device.OS, user, strings.Join(device.Addresses, ", ")); err != nil {
			return fmt.Errorf("print devices: %w", err)
		}
	}

	return nil
}

func printPolicyProposal(output io.Writer, patch tailnet.PolicyPatch) error {
	operations, err := json.MarshalIndent(patch.Operations, "", "  ")
	if err != nil {
		return errors.New("render policy patch operations")
	}
	if _, err := fmt.Fprintf(output, "Proposed RFC 6902 additions (nothing existing is changed):\n%s\n"+
		"Resulting sections:\n", operations); err != nil {
		return fmt.Errorf("print policy proposal: %w", err)
	}
	for _, section := range patch.Sections {
		if _, err := fmt.Fprintf(output, "[%s]\n%s\n", section.Name, section.HuJSON); err != nil {
			return fmt.Errorf("print policy proposal: %w", err)
		}
	}

	return nil
}

func validHostname(value string) bool {
	if value == "" || len(value) > 63 || value[0] == '-' || value[len(value)-1] == '-' {
		return false
	}
	for _, character := range value {
		if (character < 'a' || character > 'z') && (character < '0' || character > '9') && character != '-' {
			return false
		}
	}

	return true
}
