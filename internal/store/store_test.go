package store_test

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/internal/store"

	_ "modernc.org/sqlite" // the test opens the file itself
)

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func open(t *testing.T, dir string, c *clock) *store.Store {
	t.Helper()
	s, err := store.Open(t.Context(), dir, c.Now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	return s
}

// raw opens the same file with a second connection for assertions and fixtures.
func raw(t *testing.T, dir string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, store.FileName)+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	return db
}

func addDevice(t *testing.T, db *sql.DB, id, kind string, token byte, revoked bool) [sha256.Size]byte {
	t.Helper()
	hash := sha256.Sum256([]byte{token})
	var revokedAt any
	if revoked {
		revokedAt = int64(5)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO devices (device_id, kind, label, signing_public_key,
		recipient_public_key, token_sha256, created_at_ms, revoked_at_ms) VALUES (?, ?, 'l', x'01', x'02', ?, 1, ?)`,
		id, kind, hash[:], revokedAt); err != nil {
		t.Fatal(err)
	}

	return hash
}

func TestFreshStoreAndReopen(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1_700_000_000_000)}
	s := open(t, dir, c)
	installation, err := s.Installation(t.Context())
	if err != nil || installation.State != store.StateUnclaimed || installation.InstallationID != "" || installation.PublicHost != "" {
		t.Fatalf("fresh installation = %+v, %v", installation, err)
	}
	db := raw(t, dir)
	var created int64
	var version int
	if err := db.QueryRowContext(t.Context(), `SELECT created_at_ms FROM installation`).Scan(&created); err != nil || created != 1_700_000_000_000 {
		t.Fatalf("created_at_ms = %d, %v", created, err)
	}
	if err := db.QueryRowContext(t.Context(), `PRAGMA user_version`).Scan(&version); err != nil || version != 4 {
		t.Fatalf("user_version = %d, %v", version, err)
	}
	var mode string
	if err := db.QueryRowContext(t.Context(), `PRAGMA journal_mode`).Scan(&mode); err != nil || mode != "wal" {
		t.Fatalf("journal_mode = %q, %v", mode, err)
	}
	token, minted, err := s.StartUp(t.Context(), "localhost:9")
	if err != nil || !minted || token == "" {
		t.Fatalf("StartUp = %q %v %v", token, minted, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	// Reopening keeps the data and does not run the migrations again.
	c.now = c.now.Add(time.Hour)
	again := open(t, dir, c)
	installation, err = again.Installation(t.Context())
	if err != nil || installation.PublicHost != "localhost:9" {
		t.Fatalf("reopened installation = %+v, %v", installation, err)
	}
	if ok, err := again.SetupTokenMatches(t.Context(), token); err != nil || !ok {
		t.Fatalf("setup token after reopen: %v %v", ok, err)
	}
	if err := db.QueryRowContext(t.Context(), `SELECT created_at_ms FROM installation`).Scan(&created); err != nil || created != 1_700_000_000_000 {
		t.Fatalf("created_at_ms changed to %d, %v", created, err)
	}
}

func TestOpeningTwiceRunsTheMigrationsOnce(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1)}
	first := open(t, dir, c)
	second := open(t, dir, c) // a second process looks the same: a second connection to the file
	for _, s := range []*store.Store{first, second} {
		if _, err := s.Installation(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	// installation, devices, snapshots, inbox_items, inbox_files and sqlite_sequence (AUTOINCREMENT).
	var tables int
	if err := raw(t, dir).QueryRowContext(t.Context(), `SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table'`).Scan(&tables); err != nil || tables != 6 {
		t.Fatalf("tables = %d, %v", tables, err)
	}
}

func TestFutureSchemaIsRefused(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1)}
	first := open(t, dir, c)
	if _, err := raw(t, dir).ExecContext(t.Context(), `PRAGMA user_version = 99`); err != nil {
		t.Fatal(err)
	}
	_ = first.Close()
	if _, err := store.Open(t.Context(), dir, c.Now); !errors.Is(err, store.ErrFutureSchema) {
		t.Fatalf("err = %v, want ErrFutureSchema", err)
	}
}

func TestOpenExistingNeedsADatabase(t *testing.T) {
	dir := t.TempDir()
	if _, err := store.OpenExisting(t.Context(), dir, nil); !errors.Is(err, store.ErrNoDatabase) {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, store.FileName)); !os.IsNotExist(err) {
		t.Fatalf("OpenExisting created the file: %v", err)
	}
}

func TestFilesAreOwnerOnly(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir, &clock{now: time.UnixMilli(1)})
	if _, _, err := s.StartUp(t.Context(), "localhost:1"); err != nil { // a write, so the WAL exists
		t.Fatal(err)
	}
	found := 0
	for _, suffix := range []string{"", "-wal", "-shm"} {
		info, err := os.Stat(filepath.Join(dir, store.FileName+suffix))
		if suffix != "" && os.IsNotExist(err) {
			t.Logf("%s does not exist", suffix)

			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		found++
		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s mode = %v, want 0600", store.FileName+suffix, info.Mode().Perm())
		}
	}
	if found < 3 {
		t.Errorf("only %d of db, wal and shm exist while the store is open", found)
	}
}

func TestLooseExistingFileIsTightened(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, store.FileName)
	if err := os.WriteFile(file, nil, 0o644); err != nil { //nolint:gosec // the test makes a loose file on purpose
		t.Fatal(err)
	}
	if err := os.Chmod(file, 0o644); err != nil { //nolint:gosec // loose on purpose
		t.Fatal(err)
	}
	open(t, dir, &clock{now: time.UnixMilli(1)})
	if info, _ := os.Stat(file); info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v", info.Mode().Perm())
	}
}

func TestStartUpMintsAFreshTokenEachTime(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1)}
	s := open(t, dir, c)
	first, minted, err := s.StartUp(t.Context(), "localhost:1")
	if err != nil || !minted {
		t.Fatal(err)
	}
	if _, ok := specenc.DecodeB64(first, 32); !ok {
		t.Fatalf("token %q is not 43 characters of base64url", first)
	}
	_ = s.Close()
	restarted := open(t, dir, c)
	second, minted, err := restarted.StartUp(t.Context(), "localhost:2")
	if err != nil || !minted || second == first {
		t.Fatalf("second token %q (minted %v, %v)", second, minted, err)
	}
	if ok, _ := restarted.SetupTokenMatches(t.Context(), first); ok {
		t.Error("the old setup token still matches after a restart")
	}
	if ok, _ := restarted.SetupTokenMatches(t.Context(), second); !ok {
		t.Error("the new setup token does not match")
	}
	for _, bad := range []string{"", "short", first + "A", "AAAA"} {
		if ok, err := restarted.SetupTokenMatches(t.Context(), bad); ok || err != nil {
			t.Errorf("token %q matched (%v)", bad, err)
		}
	}
	// The database holds only the hash.
	var stored []byte
	if err := raw(t, dir).QueryRowContext(t.Context(), `SELECT setup_token_sha256 FROM installation`).Scan(&stored); err != nil || len(stored) != 32 {
		t.Fatalf("stored hash = %x, %v", stored, err)
	}
	if info, _ := restarted.Installation(t.Context()); info.PublicHost != "localhost:2" {
		t.Errorf("public host = %q", info.PublicHost)
	}
}

func TestStartUpKeepsAClaimedInstallation(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir, &clock{now: time.UnixMilli(1)})
	if _, err := raw(t, dir).ExecContext(t.Context(),
		`UPDATE installation SET state = 'claimed', installation_id = 'abc', setup_token_sha256 = NULL`); err != nil {
		t.Fatal(err)
	}
	token, minted, err := s.StartUp(t.Context(), "localhost:3")
	if err != nil || minted || token != "" {
		t.Fatalf("StartUp on a claimed installation = %q %v %v", token, minted, err)
	}
	info, _ := s.Installation(t.Context())
	if info.State != store.StateClaimed || info.InstallationID != "abc" || info.PublicHost != "localhost:3" {
		t.Fatalf("installation = %+v", info)
	}
	if ok, err := s.SetupTokenMatches(t.Context(), "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"); ok || err != nil {
		t.Fatalf("a claimed installation matched a setup token: %v %v", ok, err)
	}
}

func TestResetDeletesEverythingAndMintsAToken(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir, &clock{now: time.UnixMilli(1)})
	old, _, _ := s.StartUp(t.Context(), "localhost:4")
	db := raw(t, dir)
	addDevice(t, db, "d1", "phone", 1, false)
	addDevice(t, db, "d2", "browser", 2, false)
	addDevice(t, db, "d3", "browser", 3, true)
	if _, err := db.ExecContext(t.Context(), `INSERT INTO snapshots VALUES ('latest', 3, x'00', 1), ('previous', 2, x'00', 1);
		UPDATE installation SET state = 'claimed', installation_id = 'abc', claimed_at_ms = 9`); err != nil {
		t.Fatal(err)
	}
	contents, err := s.Contents(t.Context())
	if err != nil || contents.Devices != 3 || !contents.Snapshot || contents.State != store.StateClaimed {
		t.Fatalf("contents = %+v, %v", contents, err)
	}
	deleted, token, err := s.Reset(t.Context())
	if err != nil || deleted.Devices != 3 || !deleted.Snapshot || token == "" || token == old {
		t.Fatalf("Reset = %+v %q %v", deleted, token, err)
	}
	contents, _ = s.Contents(t.Context())
	if contents.Devices != 0 || contents.Snapshot || contents.State != store.StateUnclaimed {
		t.Fatalf("after reset: %+v", contents)
	}
	info, _ := s.Installation(t.Context())
	if info.InstallationID != "" || info.PublicHost != "localhost:4" {
		t.Fatalf("installation after reset = %+v", info)
	}
	if ok, _ := s.SetupTokenMatches(t.Context(), token); !ok {
		t.Error("new token does not match")
	}
	if ok, _ := s.SetupTokenMatches(t.Context(), old); ok {
		t.Error("old token matches")
	}
	var claimedAt sql.NullInt64
	if err := db.QueryRowContext(t.Context(), `SELECT claimed_at_ms FROM installation`).Scan(&claimedAt); err != nil || claimedAt.Valid {
		t.Errorf("claimed_at_ms = %v, %v", claimedAt, err)
	}
	// Every old token now answers unknown_device.
	if _, err := s.Authenticate(t.Context(), sha256.Sum256([]byte{2})); !errors.Is(err, httpx.ErrUnknownToken) {
		t.Errorf("after reset: %v", err)
	}
}

func TestAuthenticate(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1_000_000)}
	s := open(t, dir, c)
	db := raw(t, dir)
	phone := addDevice(t, db, "phone-1", "phone", 1, false)
	browser := addDevice(t, db, "browser-1", "browser", 2, false)
	revoked := addDevice(t, db, "browser-2", "browser", 3, true)

	principal, err := s.Authenticate(t.Context(), phone)
	if err != nil || principal.Kind != httpx.KindPhone || principal.DeviceID != "phone-1" {
		t.Fatalf("phone = %+v, %v", principal, err)
	}
	principal, err = s.Authenticate(t.Context(), browser)
	if err != nil || principal.Kind != httpx.KindBrowser || principal.DeviceID != "browser-1" {
		t.Fatalf("browser = %+v, %v", principal, err)
	}
	if _, err := s.Authenticate(t.Context(), revoked); !errors.Is(err, httpx.ErrDeviceRevoked) {
		t.Errorf("revoked: %v", err)
	}
	if _, err := s.Authenticate(t.Context(), sha256.Sum256([]byte("nobody"))); !errors.Is(err, httpx.ErrUnknownToken) {
		t.Errorf("unknown: %v", err)
	}
	// Revoked rows are not touched.
	var seen sql.NullInt64
	if err := db.QueryRowContext(t.Context(), `SELECT last_seen_at_ms FROM devices WHERE device_id = 'browser-2'`).Scan(&seen); err != nil || seen.Valid {
		t.Errorf("revoked last_seen_at_ms = %v, %v", seen, err)
	}
}

func TestLastSeenIsWrittenAtMostOncePerMinute(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1_000_000)}
	s := open(t, dir, c)
	db := raw(t, dir)
	hash := addDevice(t, db, "d", "phone", 1, false)
	lastSeen := func() int64 {
		var value sql.NullInt64
		if err := db.QueryRowContext(t.Context(), `SELECT last_seen_at_ms FROM devices`).Scan(&value); err != nil {
			t.Fatal(err)
		}

		return value.Int64
	}
	authenticate := func() {
		t.Helper()
		if _, err := s.Authenticate(t.Context(), hash); err != nil {
			t.Fatal(err)
		}
	}
	authenticate()
	if got := lastSeen(); got != 1_000_000 {
		t.Fatalf("first request: %d", got)
	}
	c.now = c.now.Add(59 * time.Second)
	authenticate()
	if got := lastSeen(); got != 1_000_000 {
		t.Fatalf("within the minute the row changed to %d", got)
	}
	c.now = c.now.Add(time.Second)
	authenticate()
	if got := lastSeen(); got != 1_060_000 {
		t.Fatalf("after a minute: %d", got)
	}
}

func TestPutSnapshotRechecksThePinsAndTheVersion(t *testing.T) {
	dir := t.TempDir()
	s := open(t, dir, &clock{now: time.UnixMilli(1)})
	token, _, err := s.StartUp(t.Context(), "localhost:1")
	if err != nil {
		t.Fatal(err)
	}
	key := append([]byte{4}, make([]byte, 64)...)
	claimed, err := s.Claim(t.Context(), store.ClaimInput{SetupToken: token, SigningKey: key, InboxKey: key})
	if err != nil {
		t.Fatal(err)
	}
	put := func(installation string, signing []byte, version int64, precondition store.Precondition) error {
		return s.PutSnapshot(t.Context(), store.PutInput{
			Envelope: []byte("e"), Version: version, Precondition: precondition,
			InstallationID: installation, SigningKey: signing,
		})
	}
	// Pins that are not the claim (a reset and a new claim happened since verification).
	if err := put("other", key, 1, store.Precondition{None: true}); !errors.Is(err, store.ErrInstallationChanged) {
		t.Fatalf("wrong installation: %v", err)
	}
	if err := put(claimed.InstallationID, append([]byte{4}, make([]byte, 63)...), 1, store.Precondition{None: true}); !errors.Is(err, store.ErrInstallationChanged) {
		t.Fatalf("wrong key: %v", err)
	}
	if err := put(claimed.InstallationID, key, 1, store.Precondition{None: true}); err != nil {
		t.Fatal(err)
	}
	var conflict *store.ConflictError
	for name, call := range map[string]func() error{
		"none on a filled slot": func() error { return put(claimed.InstallationID, key, 2, store.Precondition{None: true}) },
		"stale match":           func() error { return put(claimed.InstallationID, key, 2, store.Precondition{Version: 5}) },
		"equal version":         func() error { return put(claimed.InstallationID, key, 1, store.Precondition{Version: 1}) },
	} {
		if err := call(); !errors.As(err, &conflict) || conflict.Current != 1 {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, _, err := s.Reset(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := put(claimed.InstallationID, key, 2, store.Precondition{Version: 1}); !errors.Is(err, store.ErrInstallationChanged) {
		t.Fatalf("after reset: %v", err)
	}
	if version, err := s.LatestVersion(t.Context()); err != nil || version != 0 {
		t.Fatalf("version after reset = %d, %v", version, err)
	}
	if _, err := s.Latest(t.Context()); !errors.Is(err, store.ErrNoSnapshot) {
		t.Fatalf("Latest after reset: %v", err)
	}
}

func TestSetupTokenExpiresAfterLifetime(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.UnixMilli(1_000_000)}
	s := open(t, dir, c)
	token, minted, err := s.StartUp(t.Context(), "localhost:1")
	if err != nil || !minted {
		t.Fatal(err)
	}
	c.now = c.now.Add(store.SetupTokenLifetime)
	if ok, err := s.SetupTokenMatches(t.Context(), token); err != nil || !ok {
		t.Fatalf("at exact lifetime boundary: ok=%v err=%v", ok, err)
	}
	c.now = c.now.Add(time.Millisecond)
	if ok, err := s.SetupTokenMatches(t.Context(), token); err != nil || ok {
		t.Fatalf("after lifetime: ok=%v err=%v", ok, err)
	}
	key := append([]byte{4}, make([]byte, 64)...)
	if _, err := s.Claim(t.Context(), store.ClaimInput{SetupToken: token, SigningKey: key, InboxKey: key}); !errors.Is(err, store.ErrBadSetupToken) {
		t.Fatalf("Claim after expiry = %v, want ErrBadSetupToken", err)
	}
	// Reset mints a fresh unexpired token.
	_, fresh, err := s.Reset(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Claim(t.Context(), store.ClaimInput{SetupToken: fresh, SigningKey: key, InboxKey: key}); err != nil {
		t.Fatalf("Claim with fresh reset token = %v", err)
	}
}

func TestOpenRejectsSymlinkAndEscapesSpecialPathChars(t *testing.T) {
	// A symlink at the database path is refused.
	dir := t.TempDir()
	target := filepath.Join(dir, "real.db")
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, store.FileName)); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(t.Context(), dir, nil); err == nil {
		t.Fatal("Open followed a symlink database file")
	}

	// Special URI characters (? and #) in the data directory path work cleanly.
	specialDir := filepath.Join(t.TempDir(), "data?mode=memory#frag")
	if err := os.MkdirAll(specialDir, 0o700); err != nil {
		t.Fatal(err)
	}
	s := open(t, specialDir, &clock{now: time.UnixMilli(1)})
	if _, _, err := s.StartUp(t.Context(), "localhost:1"); err != nil {
		t.Fatalf("StartUp in special path: %v", err)
	}
	if _, err := os.Stat(filepath.Join(specialDir, store.FileName)); err != nil {
		t.Fatalf("database not created at literal special path: %v", err)
	}
}

// A relative data directory is what CONTRIBUTING.md starts the local server with.
func TestOpenAcceptsARelativeDirectory(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, dir := range []string{".devdata", filepath.Join("nested", "data?mode=memory#frag"), "."} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		s := open(t, dir, &clock{now: time.UnixMilli(1)})
		if _, _, err := s.StartUp(t.Context(), "localhost:1"); err != nil {
			t.Fatalf("StartUp in %q: %v", dir, err)
		}
		// Contents reads through the read-only pool.
		if _, err := s.Contents(t.Context()); err != nil {
			t.Fatalf("Contents in %q: %v", dir, err)
		}
		if info, err := os.Stat(filepath.Join(dir, store.FileName)); err != nil || info.Size() == 0 {
			t.Fatalf("no database in %q: %v", dir, err)
		}
	}
}
