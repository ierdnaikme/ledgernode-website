package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"

	_ "modernc.org/sqlite" // the tests edit the database file directly
)

func TestDataDirIsRequiredAndChecked(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name      string
		arguments []string
		want      string
	}{
		{"serve without", []string{"serve"}, "--data-dir is required"},
		{"serve missing", []string{"serve", "--data-dir", filepath.Join(dir, "nope")}, "no such file"},
		{"serve file", []string{"serve", "--data-dir", file}, "not a directory"},
		{"reset without", []string{"reset", "--yes"}, "--data-dir is required"},
		{"reset file", []string{"reset", "--data-dir", file, "--yes"}, "not a directory"},
		{"reset empty directory", []string{"reset", "--data-dir", dir, "--yes"}, "no database"},
	} {
		t.Run(test.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(t.Context(), test.arguments, &stdout, &stderr)
			if code != 1 || !strings.Contains(stderr.String(), test.want) || stdout.Len() != 0 {
				t.Fatalf("code %d, stdout %q, stderr %q", code, stdout.String(), stderr.String())
			}
		})
	}
	if _, err := os.Stat(filepath.Join(dir, store.FileName)); !os.IsNotExist(err) {
		t.Errorf("reset created a database: %v", err)
	}
}

// markClaimed makes the installation look claimed, with a phone, a browser, a snapshot and two
// waiting inbox items.
func markClaimed(t *testing.T, dir string, phoneRaw []byte) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, store.FileName)+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	hash := sha256.Sum256(phoneRaw)
	other := sha256.Sum256([]byte("other"))
	for _, statement := range []struct {
		query string
		args  []any
	}{
		{`UPDATE installation SET state = 'claimed', installation_id = 'abc', claimed_at_ms = 5`, nil},
		{`INSERT INTO devices VALUES ('p', 'phone', 'l', x'01', x'02', ?, 1, NULL, NULL)`, []any{hash[:]}},
		{`INSERT INTO devices VALUES ('b', 'browser', 'l', x'01', x'02', ?, 1, NULL, NULL)`, []any{other[:]}},
		{`INSERT INTO snapshots VALUES ('latest', 1, x'00', 1)`, nil},
		{`INSERT INTO inbox_items (item_id, browser_device_id, item, item_sha256, received_at_ms) VALUES
			('00000000-0000-4000-8000-000000000001', 'b', x'01', x'01', 1), ('00000000-0000-4000-8000-000000000002', 'b', x'02', x'02', 2)`, nil},
		{`INSERT INTO inbox_files (item_id, browser_device_id, body, body_sha256, received_at_ms) VALUES
			('00000000-0000-4000-8000-000000000001', 'b', x'03', x'03', 3)`, nil},
	} {
		if _, err := db.ExecContext(t.Context(), statement.query, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
}

func statusState(t *testing.T, address string) string {
	t.Helper()
	status, _, body := get(t, address, "/v1/status", "")
	var parsed struct{ State string }
	if status != http.StatusOK || json.Unmarshal([]byte(body), &parsed) != nil {
		t.Fatalf("GET /v1/status = %d %q", status, body)
	}

	return parsed.State
}

func tokenFrom(t *testing.T, line string) string {
	t.Helper()
	_, token, found := strings.Cut(line, "/#setup=")
	token = strings.TrimSpace(token)
	if _, ok := specenc.DecodeB64(token, 32); !found || !ok {
		t.Fatalf("no setup token in %q", line)
	}

	return token
}

func TestResetFromASecondProcessWhileServeHoldsTheFile(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "lnweb")
	if output, err := exec.CommandContext(t.Context(), "go", "build", "-o", binary, ".").CombinedOutput(); err != nil { //nolint:gosec // test runs the binary it just built
		t.Fatalf("build: %v\n%s", err, output)
	}
	dir := t.TempDir()
	serve := exec.CommandContext(t.Context(), binary, "serve", "--data-dir", dir, "--listen", "127.0.0.1:0") //nolint:gosec // test runs the binary it just built
	pipe, err := serve.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := serve.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = serve.Process.Kill(); _ = serve.Wait() })
	lines := make(chan string, 8)
	go func() {
		scanner := bufio.NewScanner(pipe)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		close(lines)
	}()
	next := func() string {
		select {
		case line := <-lines:
			return line
		case <-time.After(10 * time.Second):
			t.Fatal("serve printed nothing")

			return ""
		}
	}
	address := strings.TrimPrefix(next(), "listening on ")
	oldToken := tokenFrom(t, next())
	if statusState(t, address) != "unclaimed" {
		t.Fatal("a fresh installation is not unclaimed")
	}
	markClaimed(t, dir, []byte("phone-token"))
	if statusState(t, address) != "claimed" {
		t.Fatal("status did not follow the database")
	}

	// Without --yes: refuse, say what would go, change nothing.
	refusal := exec.CommandContext(t.Context(), binary, "reset", "--data-dir", dir) //nolint:gosec // test runs the binary it just built
	var refusalErr bytes.Buffer
	refusal.Stderr = &refusalErr
	if err := refusal.Run(); err == nil {
		t.Fatal("reset without --yes succeeded")
	}
	for _, want := range []string{"--yes", "2 device(s)", "snapshot", "2 waiting inbox item(s)", "1 file(s)", "claimed", "unclaimed"} {
		if !strings.Contains(refusalErr.String(), want) {
			t.Errorf("refusal %q lacks %q", refusalErr.String(), want)
		}
	}
	if statusState(t, address) != "claimed" {
		t.Fatal("a refused reset changed the installation")
	}

	reset := exec.CommandContext(t.Context(), binary, "reset", "--data-dir", dir, "--yes") //nolint:gosec // test runs the binary it just built
	output, err := reset.Output()
	if err != nil {
		t.Fatalf("reset --yes: %v", err)
	}
	var setupLine string
	for line := range strings.SplitSeq(string(output), "\n") {
		if strings.HasPrefix(line, "setup address: ") {
			setupLine = line
		}
	}
	if !strings.Contains(string(output), ", 2 inbox item(s) and 1 file(s)") {
		t.Errorf("reset output %q does not count the inbox items and files", output)
	}
	newToken := tokenFrom(t, setupLine)
	_, port, _ := strings.Cut(address, ":")
	if !strings.HasPrefix(setupLine, "setup address: http://localhost:"+port+"/#setup=") {
		t.Errorf("setup line %q does not use the serve port %s", setupLine, port)
	}
	if statusState(t, address) != "unclaimed" {
		t.Fatal("status after reset is not unclaimed")
	}
	check, err := store.OpenExisting(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = check.Close() }()
	if ok, _ := check.SetupTokenMatches(t.Context(), oldToken); ok {
		t.Error("the setup token printed at start still works after reset")
	}
	if ok, _ := check.SetupTokenMatches(t.Context(), newToken); !ok {
		t.Error("the token reset printed does not work")
	}
	if contents, _ := check.Contents(t.Context()); contents.Devices != 0 || contents.Snapshot || contents.Items != 0 {
		t.Errorf("contents after reset: %+v", contents)
	}
}

func TestRestartInvalidatesThePreviousSetupToken(t *testing.T) {
	dir := t.TempDir()
	tokens := make([]string, 2)
	for index := range tokens {
		ctx, cancel := context.WithCancel(t.Context())
		stdout, stderr := &syncBuffer{}, &syncBuffer{}
		done := make(chan int, 1)
		go func() {
			done <- run(ctx, []string{"serve", "--data-dir", dir, "--listen", "127.0.0.1:0"}, stdout, stderr)
		}()
		deadline := time.Now().Add(5 * time.Second)
		for !strings.Contains(stdout.String(), "#setup=") && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		tokens[index] = tokenFrom(t, strings.Split(stdout.String(), "\n")[1])
		cancel()
		<-done
	}
	if tokens[0] == tokens[1] {
		t.Fatal("a restart reused the setup token")
	}
	check, err := store.OpenExisting(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = check.Close() }()
	if ok, _ := check.SetupTokenMatches(t.Context(), tokens[0]); ok {
		t.Error("the first token survived a restart")
	}
	if ok, _ := check.SetupTokenMatches(t.Context(), tokens[1]); !ok {
		t.Error("the second token does not work")
	}
}

func TestNoLogLineHoldsATokenExceptTheSetupAddress(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--data-dir", dir, "--listen", "127.0.0.1:0"}, stdout, stderr)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for strings.Count(stdout.String(), "\n") < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("serve did not start: %s", stderr.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	lines := strings.Split(stdout.String(), "\n")
	address := strings.TrimPrefix(lines[0], "listening on ")
	setupToken := tokenFrom(t, lines[1])
	phoneRaw := make([]byte, 32)
	phoneRaw[0] = 9
	markClaimed(t, dir, phoneRaw)

	// Secrets the test knows: tokens, their hashes in hex and in base64url.
	phoneToken := specenc.EncodeB64(phoneRaw)
	secrets := []string{setupToken, phoneToken}
	for _, text := range []string{setupToken, phoneToken} {
		raw, _ := specenc.DecodeB64(text, 32)
		hash := sha256.Sum256(raw)
		secrets = append(secrets, hex.EncodeToString(hash[:]), specenc.EncodeB64(hash[:]))
	}
	for _, header := range []string{"Bearer " + phoneToken, "Bearer " + setupToken, "Bearer junk", ""} {
		request, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+address+"/v1/status", nil)
		if header != "" {
			request.Header.Set("Authorization", header)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
	}
	get(t, address, "/v1/nope/"+setupToken, "")
	cancel()
	<-done

	logs := stderr.String()
	if !strings.Contains(logs, "route=") {
		t.Fatalf("no request was logged: %q", logs)
	}
	for _, secret := range secrets {
		if strings.Contains(logs, secret) {
			t.Errorf("stderr holds %q", secret)
		}
		want := 0
		if secret == setupToken {
			want = 1 // the setup address line, and only that line
		}
		if got := strings.Count(stdout.String(), secret); got != want {
			t.Errorf("stdout holds %q %d times, want %d", secret, got, want)
		}
	}
}

func TestWipePrintsANewSetupAddress(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	done := make(chan int, 1)
	go func() {
		done <- run(ctx, []string{"serve", "--data-dir", dir, "--listen", "127.0.0.1:0"}, stdout, stderr)
	}()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(5 * time.Second)
	for strings.Count(stdout.String(), "\n") < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("serve did not start: %s", stderr.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	lines := strings.Split(stdout.String(), "\n")
	address := strings.TrimPrefix(lines[0], "listening on ")
	setupToken := tokenFrom(t, lines[1])

	key := "BJNOC86ik4WIxn1n8nvPmX4BaWiC1i2TxQ75U3VwErlabBjhMxKkgstE7EfE6yl7fJshP7u_6o3NirTy0hsyYbk"
	body := `{"phone_inbox_public_key":"` + key + `","phone_signing_public_key":"` + key + `","protocol":"ln-web-claim","setup_token":"` + setupToken + `","v":1}`
	request, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://"+address+"/v1/claim", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	var claimed struct {
		Token string `json:"token"`
	}
	data, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if response.StatusCode != 200 || json.Unmarshal(data, &claimed) != nil {
		t.Fatalf("claim = %d %s", response.StatusCode, data)
	}
	if statusState(t, address) != "claimed" {
		t.Fatal("not claimed")
	}
	wipe, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, "http://"+address+"/v1/wipe", nil)
	wipe.Header.Set("Authorization", "Bearer "+claimed.Token)
	response, err = http.DefaultClient.Do(wipe)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	if response.StatusCode != 204 || statusState(t, address) != "unclaimed" {
		t.Fatalf("wipe = %d", response.StatusCode)
	}
	lines = strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 3 || !strings.HasPrefix(lines[2], "setup address: http://localhost:") {
		t.Fatalf("stdout after wipe: %q", stdout.String())
	}
	_, port, _ := strings.Cut(address, ":")
	if newToken := tokenFrom(t, lines[2]); newToken == setupToken || !strings.Contains(lines[2], "localhost:"+port+"/") {
		t.Errorf("wipe line %q", lines[2])
	}
	if strings.Contains(stderr.String(), claimed.Token) || strings.Contains(stderr.String(), tokenFrom(t, lines[2])) {
		t.Error("a token reached stderr")
	}
}
