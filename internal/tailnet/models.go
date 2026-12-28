package tailnet

import (
	"net/netip"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maximumDevices          = 10_000
	maximumDeviceAddresses  = 16
	maximumDeviceTags       = 64
	maximumDeviceNameLength = 253
	maximumUserLength       = 320
	maximumOSLength         = 64
	maximumTagLength        = 128
	maximumNodeIDLength     = 64
)

type PolicyFile struct {
	HuJSON []byte
	ETag   string
}

type Device struct {
	NodeID    string   `json:"nodeId"`
	Name      string   `json:"name"`
	OS        string   `json:"os"`
	User      string   `json:"user"`
	Addresses []string `json:"addresses"`
	Tags      []string `json:"tags"`
}

func (d Device) validate() error {
	if !validProviderText(d.Name, maximumDeviceNameLength, false) ||
		!validProviderText(d.OS, maximumOSLength, false) ||
		!validProviderText(d.User, maximumUserLength, true) ||
		len(d.Addresses) == 0 || len(d.Addresses) > maximumDeviceAddresses ||
		len(d.Tags) > maximumDeviceTags || !validProviderText(d.NodeID, maximumNodeIDLength, true) {
		return ErrMalformedResponse
	}
	for _, address := range d.Addresses {
		if _, err := netip.ParseAddr(address); err != nil {
			return ErrMalformedResponse
		}
	}
	for _, tag := range d.Tags {
		if !validProviderText(tag, maximumTagLength, false) || !strings.HasPrefix(tag, "tag:") {
			return ErrMalformedResponse
		}
	}
	return nil
}

func (d Device) tailnetAddresses() (string, string, error) {
	if err := d.validate(); err != nil {
		return "", "", ErrInvalidSelection
	}
	var ipv4, ipv6 string
	for _, text := range d.Addresses {
		address, err := netip.ParseAddr(text)
		if err != nil {
			return "", "", ErrInvalidSelection
		}
		if address.Is4() && ipv4 == "" {
			ipv4 = address.String()
		}
		if address.Is6() && ipv6 == "" {
			ipv6 = address.String()
		}
	}
	if ipv4 == "" || ipv6 == "" {
		return "", "", ErrInvalidSelection
	}
	return ipv4, ipv6, nil
}

// testSource returns the address that names the device as the source of a policy test: its IPv4
// address, or its first address when it has none.
func (d Device) testSource() (string, bool) {
	if d.validate() != nil {
		return "", false
	}
	for _, text := range d.Addresses {
		if address, err := netip.ParseAddr(text); err == nil && address.Is4() {
			return address.String(), true
		}
	}

	return d.Addresses[0], true
}

// HasTag reports whether the device carries tag.
func (d Device) HasTag(tag string) bool {
	return slices.Contains(d.Tags, tag)
}

// validNodeID accepts the API's stable node IDs, which are ASCII letters and digits; the ID is
// placed in a URL path, so nothing else is allowed.
func validNodeID(value string) bool {
	if value == "" || len(value) > maximumNodeIDLength {
		return false
	}
	for _, character := range value {
		if (character < 'a' || character > 'z') && (character < 'A' || character > 'Z') &&
			(character < '0' || character > '9') {
			return false
		}
	}
	return true
}

func sameDevice(left, right Device) bool {
	for _, address := range left.Addresses {
		if slices.Contains(right.Addresses, address) {
			return true
		}
	}
	return false
}

func validProviderText(value string, maximum int, allowEmpty bool) bool {
	if (!allowEmpty && value == "") || len(value) > maximum || !utf8.ValidString(value) {
		return false
	}
	for _, character := range value {
		if character < 0x20 || character == 0x7f || (character >= 0x80 && character <= 0x9f) {
			return false
		}
		// Reject Unicode bidirectional and isolate formatting controls that can spoof terminal output.
		if character == 0x061c || character == 0x200e || character == 0x200f ||
			(character >= 0x202a && character <= 0x202e) ||
			(character >= 0x2066 && character <= 0x2069) {
			return false
		}
	}
	return true
}

type createAuthKeyRequest struct {
	Capabilities  authKeyCapabilities `json:"capabilities"`
	ExpirySeconds int                 `json:"expirySeconds"`
	Description   string              `json:"description"`
}

type authKeyCapabilities struct {
	Devices authKeyDevices `json:"devices"`
}

type authKeyDevices struct {
	Create authKeyCreate `json:"create"`
}

type setDeviceTagsRequest struct {
	Tags []string `json:"tags"`
}

type setDeviceKeyRequest struct {
	KeyExpiryDisabled bool `json:"keyExpiryDisabled"`
}

type authKeyCreate struct {
	Reusable      bool     `json:"reusable"`
	Ephemeral     bool     `json:"ephemeral"`
	Preauthorized bool     `json:"preauthorized"`
	Tags          []string `json:"tags"`
}
