package deploy

import (
	"encoding/json"
	"encoding/xml"
	"os"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

const (
	tailscaleImage = "tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45"
	releaseImage   = "ghcr.io/ierdnaikme/ledgernode-website:v0.3.0@sha256:770df009cee9874a581a7ae03d6f4736ec78fc7183d6695b040ad129eccd7f8f"

	unraidSocketMount = `--mount 'type=volume,source=ln-web-run,target=/run/lnweb,volume-driver=local,volume-opt=type=tmpfs,volume-opt=device=tmpfs,"volume-opt=o=size=1m,mode=0711,uid=65532,gid=65532,noexec,nosuid,nodev"'`
)

var digestPin = regexp.MustCompile(`@sha256:[0-9a-f]{64}`)

func readFile(t testing.TB, path string) string {
	t.Helper()
	content, err := os.ReadFile(path) //nolint:gosec // Fixed repository fixture paths.
	if err != nil {
		t.Fatal(err)
	}

	return string(content)
}

// serve-socket.json goes with a server on a Unix socket, as in every deployment file here, serve.json
// with one on the loopback port, for other setups.
func TestServeConfigProxiesOnlyToLnwebAndForbidsFunnel(t *testing.T) {
	t.Parallel()
	for path, proxy := range map[string]string{
		"tailscale/serve.json":        "http://127.0.0.1:8080",
		"tailscale/serve-socket.json": "unix:/run/lnweb/lnweb.sock",
	} {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			assertServeConfig(t, path, proxy)
		})
	}
}

func assertServeConfig(t *testing.T, path, proxy string) {
	t.Helper()
	var config struct {
		TCP map[string]struct {
			HTTPS bool `json:"HTTPS"`
		} `json:"TCP"`
		Web map[string]struct {
			Handlers map[string]struct {
				Proxy string `json:"Proxy"`
			} `json:"Handlers"`
		} `json:"Web"`
		AllowFunnel map[string]bool `json:"AllowFunnel"`
	}
	if err := json.Unmarshal([]byte(readFile(t, path)), &config); err != nil {
		t.Fatal(err)
	}
	const host = "${TS_CERT_DOMAIN}:443"
	if !config.TCP["443"].HTTPS || len(config.TCP) != 1 || len(config.Web) != 1 ||
		len(config.Web[host].Handlers) != 1 || config.Web[host].Handlers["/"].Proxy != proxy {
		t.Fatalf("Serve must terminate HTTPS 443 and proxy only to %s", proxy)
	}
	if allowed, exists := config.AllowFunnel[host]; !exists || allowed {
		t.Fatal("Serve configuration must explicitly disable Funnel")
	}
	for _, allowed := range config.AllowFunnel {
		if allowed {
			t.Fatal("Serve configuration enables Funnel")
		}
	}
}

func TestComposeHasNoDirectExposureOrElevatedPrivileges(t *testing.T) {
	t.Parallel()
	for _, fixture := range []struct {
		name        string
		path        string
		sourceBuild bool
	}{
		{name: "source", path: "compose.yaml", sourceBuild: true},
		{name: "release", path: "compose.release.yaml"},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			compose := readFile(t, fixture.path)
			assertComposeContract(t, compose)
			if fixture.sourceBuild {
				assertSourceComposeContract(t, compose)
				return
			}
			assertReleaseComposeContract(t, compose)
		})
	}
}

func assertComposeContract(t testing.TB, compose string) {
	t.Helper()
	for _, required := range []string{
		"name: ledgernode-web\n",
		tailscaleImage,
		"container_name: ln-web\n",
		"hostname: ln-web\n",
		"TS_EXTRA_ARGS: \"${TS_EXTRA_ARGS:-}\"",
		"TS_USERSPACE: \"true\"",
		"network_mode: service:tailscale",
		"TS_ENABLE_HEALTH_CHECK: \"true\"",
		"TS_LOCAL_ADDR_PORT: \"127.0.0.1:9002\"",
		"condition: service_healthy",
		"restart: true",
		"wget -q -O /dev/null http://127.0.0.1:9002/healthz",
		"lnweb-data:/data",
		"tailscale-state:/var/lib/tailscale",
		"      - --sidecar-health-url\n      - http://127.0.0.1:9002/healthz\n",
		"      test:\n        - CMD\n        - /usr/local/bin/lnweb\n        - healthcheck\n",
		"/tmp:size=16m,mode=1777,noexec,nosuid,nodev",
		"/var/run/tailscale:size=16m,mode=0755,nosuid,nodev",
		"soft: 0",
		"hard: 0",
		"      - serve\n      - --data-dir\n      - /data\n      - --listen\n      - unix:/run/lnweb/lnweb.sock\n      - --public-host\n      - ${LNWEB_PUBLIC_HOST:?",
		"        - healthcheck\n        - --url\n        - unix:/run/lnweb/lnweb.sock\n",
		// In memory, writable by lnweb only, and every other user may do no more than pass through.
		"  lnweb-socket:\n    driver: local\n    driver_opts:\n      type: tmpfs\n      device: tmpfs\n      o: size=1m,mode=0711,uid=65532,gid=65532,noexec,nosuid,nodev\n",
	} {
		if !strings.Contains(compose, required) {
			t.Fatalf("Compose deployment is missing %q", required)
		}
	}
	if got := strings.Count(compose, "      - lnweb-socket:/run/lnweb\n"); got != 2 {
		t.Fatalf("the socket volume is mounted %d times, want 2 (both services)", got)
	}
	// Tailscale passes connections to any port on to loopback, so no lnweb port may be open there.
	if strings.Contains(compose, "8080") {
		t.Fatal("Compose deployment opens lnweb's loopback port to the tailnet")
	}
	// Both services: read-only root, no capabilities, no privilege gain, process/memory/core limits.
	if got := strings.Count(compose, "    read_only: true\n"); got != 2 {
		t.Fatalf("read_only: true appears %d times, want 2 (both services)", got)
	}
	if got := strings.Count(compose, "    cap_drop:\n      - ALL\n"); got != 2 {
		t.Fatalf("cap_drop: ALL appears %d times, want 2", got)
	}
	if got := strings.Count(compose, "      - no-new-privileges:true\n"); got != 2 {
		t.Fatalf("no-new-privileges appears %d times, want 2", got)
	}
	if got := strings.Count(compose, "    pids_limit: 256\n"); got != 2 {
		t.Fatalf("pids_limit appears %d times, want 2", got)
	}
	if got := strings.Count(compose, "      - /tmp:size=16m,mode=1777,noexec,nosuid,nodev\n"); got != 2 {
		t.Fatalf("hardened /tmp tmpfs appears %d times, want 2", got)
	}
	if got := strings.Count(compose, "        soft: 0\n        hard: 0\n"); got != 2 {
		t.Fatalf("core ulimit 0:0 appears %d times, want 2", got)
	}
	memories := regexp.MustCompile(`(?m)^\s*mem_limit:\s*(\S+)\s*$`).FindAllStringSubmatch(compose, -1)
	swaps := regexp.MustCompile(`(?m)^\s*memswap_limit:\s*(\S+)\s*$`).FindAllStringSubmatch(compose, -1)
	if len(memories) != 2 || len(swaps) != 2 {
		t.Fatalf("Compose deployment must set mem_limit and memswap_limit on both services (got %d and %d)", len(memories), len(swaps))
	}
	for index := range memories {
		if memories[index][1] != swaps[index][1] {
			t.Fatalf("service %d mem_limit %s != memswap_limit %s", index, memories[index][1], swaps[index][1])
		}
	}
	for _, line := range strings.Split(compose, "\n") {
		if strings.TrimSpace(line) == "ports:" {
			t.Fatal("Compose deployment must not publish a host port")
		}
	}
	for _, forbidden := range []string{"privileged: true", "NET_ADMIN", "NET_RAW", "TS_FUNNEL", "0.0.0.0", "network_mode: host", "/var/run/docker.sock"} {
		if strings.Contains(compose, forbidden) {
			t.Fatalf("Compose deployment contains forbidden %q", forbidden)
		}
	}
}

func assertSourceComposeContract(t testing.TB, compose string) {
	t.Helper()
	for _, required := range []string{
		"build:",
		"context: ..",
		"dockerfile: Dockerfile",
		"image: ln-web:local",
		"pull_policy: never",
		"./tailscale:/config:ro",
		"TS_SERVE_CONFIG: /config/serve-socket.json\n",
	} {
		if !strings.Contains(compose, required) {
			t.Fatalf("source Compose deployment is missing %q", required)
		}
	}
	if strings.Contains(compose, "ghcr.io/") {
		t.Fatal("source Compose deployment must build lnweb locally")
	}
}

func assertReleaseComposeContract(t testing.TB, compose string) {
	t.Helper()
	// The image is the signed release, pinned by digest (never a bare tag). A new release
	// updates releaseImage and both deployment files together.
	if !digestPin.MatchString(releaseImage) {
		t.Fatalf("release image %q is not pinned by a real digest", releaseImage)
	}
	if !strings.Contains(compose, releaseImage) {
		t.Fatalf("release Compose deployment is missing the digest-pinned image %q", releaseImage)
	}
	for _, line := range strings.Split(compose, "\n") {
		if strings.TrimSpace(line) == "build:" {
			t.Fatal("release Compose deployment must not contain a build section")
		}
	}
	for _, forbidden := range []string{
		"pull_policy: never", "pull_policy: always", "./tailscale:/config:ro", ":latest",
	} {
		if strings.Contains(compose, forbidden) {
			t.Fatalf("release Compose deployment contains %q", forbidden)
		}
	}
	for _, required := range []string{
		"x-serve-config: &serve-config |",
		"LN_TAILSCALE_SERVE_CONFIG: *serve-config",
		"printf '%s\\n' \"$${LN_TAILSCALE_SERVE_CONFIG}\" > \"$${TS_SERVE_CONFIG}\"",
		"exec /usr/local/bin/containerboot",
		"/config:size=1m,mode=0700,noexec,nosuid,nodev",
		"pull_policy: missing",
		"TS_SERVE_CONFIG: /config/serve.json\n",
	} {
		if !strings.Contains(compose, required) {
			t.Fatalf("release Compose deployment is missing %q", required)
		}
	}

	var inline any
	if err := json.Unmarshal([]byte(strings.ReplaceAll(extractInlineServeConfig(t, compose), "$$", "$")), &inline); err != nil {
		t.Fatalf("inline release Serve config is not valid JSON: %v", err)
	}
	var authoritative any
	if err := json.Unmarshal([]byte(readFile(t, "tailscale/serve-socket.json")), &authoritative); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(inline, authoritative) {
		t.Fatal("inline release Serve config differs from tailscale/serve-socket.json")
	}
}

func extractInlineServeConfig(t testing.TB, compose string) string {
	t.Helper()
	lines := strings.Split(compose, "\n")
	start := -1
	for index, line := range lines {
		if strings.TrimSpace(line) == "x-serve-config: &serve-config |" {
			start = index
			break
		}
	}
	if start < 0 {
		t.Fatal("release Compose deployment is missing the inline Serve config block")
	}
	indent := -1
	var content []string
	for _, line := range lines[start+1:] {
		if strings.TrimSpace(line) == "" {
			content = append(content, "")
			continue
		}
		lineIndent := len(line) - len(strings.TrimLeft(line, " "))
		if indent < 0 {
			indent = lineIndent
		}
		if lineIndent < indent {
			break
		}
		content = append(content, line[indent:])
	}

	return strings.Join(content, "\n")
}

type unraidTemplate struct {
	Name        string         `xml:"Name"`
	Repository  string         `xml:"Repository"`
	Network     string         `xml:"Network"`
	Privileged  bool           `xml:"Privileged"`
	ExtraParams string         `xml:"ExtraParams"`
	PostArgs    string         `xml:"PostArgs"`
	Overview    string         `xml:"Overview"`
	Configs     []unraidConfig `xml:"Config"`
}

type unraidConfig struct {
	Target   string `xml:"Target,attr"`
	Type     string `xml:"Type,attr"`
	Mode     string `xml:"Mode,attr"`
	Default  string `xml:"Default,attr"`
	Required string `xml:"Required,attr"`
	Value    string `xml:",chardata"`
}

func readUnraidTemplate(t testing.TB, path string) unraidTemplate {
	t.Helper()
	var template unraidTemplate
	if err := xml.Unmarshal([]byte(readFile(t, path)), &template); err != nil {
		t.Fatalf("%s: %v", path, err)
	}

	return template
}

func TestUnraidTemplatesPreserveTheSidecarBoundary(t *testing.T) {
	t.Parallel()
	tailscale := readUnraidTemplate(t, "unraid/ln-web-tailscale.xml")
	web := readUnraidTemplate(t, "unraid/ln-web.xml")
	if tailscale.Repository != tailscaleImage || tailscale.Network != "bridge" {
		t.Fatalf("unexpected Tailscale template image/network: %q %q", tailscale.Repository, tailscale.Network)
	}
	if web.Repository != releaseImage {
		t.Fatalf("unexpected ln-web template image: %q", web.Repository)
	}
	if web.Network != "container:ln-web-tailscale" {
		t.Fatalf("unexpected ln-web template network: %q", web.Network)
	}
	if !strings.Contains(web.PostArgs, "--listen unix:/run/lnweb/lnweb.sock") || !strings.Contains(web.PostArgs, "--public-host ") {
		t.Fatalf("ln-web template arguments lack the socket or --public-host: %q", web.PostArgs)
	}
	// The same in-memory volume in both containers: whichever starts first creates it.
	for _, template := range []unraidTemplate{tailscale, web} {
		if !strings.Contains(template.ExtraParams, unraidSocketMount) {
			t.Fatalf("%s does not mount the socket volume: %q", template.Name, template.ExtraParams)
		}
	}
	servesSocket := false
	for _, config := range tailscale.Configs {
		servesSocket = servesSocket || (config.Target == "TS_SERVE_CONFIG" && config.Default == "/config/serve-socket.json" && config.Value == config.Default)
	}
	if !servesSocket {
		t.Fatal("Tailscale template does not use serve-socket.json")
	}
	if !strings.Contains(web.PostArgs, "--sidecar-health-url http://127.0.0.1:9002/healthz") {
		t.Fatalf("ln-web template arguments lack the sidecar watchdog: %q", web.PostArgs)
	}
	for _, template := range []unraidTemplate{tailscale, web} {
		if !strings.Contains(template.Overview, "Appdata Backup") {
			t.Fatalf("%s overview does not say to exclude both containers from Appdata Backup", template.Name)
		}
	}
	if !strings.Contains(web.ExtraParams, "--ulimit core=0:0") || strings.Contains(web.ExtraParams, "--health-cmd") {
		t.Fatalf("ln-web template must disable core dumps and keep the image health probe: %q", web.ExtraParams)
	}
	for _, required := range []string{"--ulimit core=0:0", "--memory=256m", "--memory-swap=256m"} {
		if !strings.Contains(tailscale.ExtraParams, required) {
			t.Fatalf("tailscale template is missing %s: %q", required, tailscale.ExtraParams)
		}
	}
	// The sidecar joins untagged by default; tag:ln-web is the optional hardening that
	// lnweb tailnet-setup prepares (the tailnet refuses a tag the policy does not own).
	foundExtraArgs := false
	for _, config := range tailscale.Configs {
		if config.Target == "TS_EXTRA_ARGS" {
			foundExtraArgs = true
			if config.Default != "" || config.Value != "" || config.Required != "false" {
				t.Fatalf("TS_EXTRA_ARGS must be optional and empty by default: %+v", config)
			}
		}
	}
	if !foundExtraArgs {
		t.Fatal("Tailscale template has no TS_EXTRA_ARGS field for the optional tag")
	}
	foundData := false
	for _, config := range web.Configs {
		foundData = foundData || (config.Target == "/data" && config.Type == "Path" && config.Mode == "rw")
	}
	if !foundData {
		t.Fatal("ln-web template has no read-write /data path")
	}
	for _, template := range []unraidTemplate{tailscale, web} {
		if template.Privileged {
			t.Fatalf("%s is privileged", template.Name)
		}
		for _, required := range []string{"--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256"} {
			if !strings.Contains(template.ExtraParams, required) {
				t.Fatalf("%s is missing %s", template.Name, required)
			}
		}
		for _, config := range template.Configs {
			if config.Type == "Port" {
				t.Fatalf("%s publishes port %s", template.Name, config.Target)
			}
		}
	}
	if strings.Contains(web.Repository, ":latest") || !strings.Contains(web.Repository, "@sha256:") {
		t.Fatal("ln-web Unraid template must use a digest and never latest")
	}
}

func TestDockerBuildContextExcludesOperatorSecretsAndDevelopmentCode(t *testing.T) {
	t.Parallel()
	ignored := strings.Split(readFile(t, "../.dockerignore"), "\n")
	for _, pattern := range []string{"**/.env", "**/.env.*", "deploy", "data", "**/*.pem", "**/*.key", "spec", "internal/cmd", "internal/phonesim", "web/dist", "web/testdist"} {
		found := false
		for _, line := range ignored {
			found = found || strings.TrimSpace(line) == pattern
		}
		if !found {
			t.Fatalf(".dockerignore is missing %q", pattern)
		}
	}
}

func TestDockerfileIsPinnedAndShipsOnlyProductionCode(t *testing.T) {
	t.Parallel()
	dockerfile := readFile(t, "../Dockerfile")
	for _, required := range []string{
		"# syntax=docker/dockerfile:1.7@sha256:",
		"FROM --platform=$BUILDPLATFORM golang:1.27.5@sha256:",
		"FROM gcr.io/distroless/static-debian13:nonroot@sha256:",
		"go run ./cmd/webbuild",
		"CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH",
		"USER 65532:65532",
		// Without --url, so the probe fits a server on the socket and one on the loopback port.
		`CMD ["/usr/local/bin/lnweb", "healthcheck"]`,
		`ENTRYPOINT ["/usr/local/bin/lnweb"]`,
		"org.opencontainers.image.source=",
	} {
		if !strings.Contains(dockerfile, required) {
			t.Fatalf("Dockerfile is missing %q", required)
		}
	}
	for _, line := range strings.Split(dockerfile, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "FROM ") && !digestPin.MatchString(trimmed) {
			t.Fatalf("Dockerfile base image is not pinned by digest: %s", trimmed)
		}
		if strings.HasPrefix(trimmed, "COPY ") {
			for _, forbidden := range []string{"internal/cmd", "internal/phonesim", "spec/", "COPY . "} {
				if strings.Contains(trimmed, forbidden) {
					t.Fatalf("Dockerfile copies development code: %s", trimmed)
				}
			}
		}
	}
	if strings.Contains(dockerfile, "CGO_ENABLED=1") {
		t.Fatal("lnweb is pure Go; the Dockerfile must not enable cgo")
	}
}

func TestWorkflowActionsArePinnedToCommitSHAs(t *testing.T) {
	t.Parallel()
	actionReference := regexp.MustCompile(`^\s*(?:-\s+)?uses:\s+[^\s@]+@[0-9a-f]{40}(?:\s+#.*)?$`)
	for _, workflow := range []string{"../.github/workflows/ci.yml", "../.github/workflows/release.yml"} {
		for number, line := range strings.Split(readFile(t, workflow), "\n") {
			if strings.Contains(line, "uses:") && !actionReference.MatchString(line) {
				t.Fatalf("%s:%d action is not pinned to a full commit SHA: %s", workflow, number+1, line)
			}
		}
	}
	release := readFile(t, "../.github/workflows/release.yml")
	for _, required := range []string{
		`- "v*"`,
		"IMAGE: ghcr.io/ierdnaikme/ledgernode-website",
		"platforms: linux/amd64,linux/arm64",
		"provenance: mode=max",
		"id-token: write",
		`cosign sign --yes "${IMAGE}@${DIGEST}"`,
	} {
		if !strings.Contains(release, required) {
			t.Fatalf("release workflow is missing %q", required)
		}
	}
}
