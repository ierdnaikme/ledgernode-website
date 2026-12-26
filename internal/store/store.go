// Package store is lnweb's one SQLite file: the installation, the devices, the snapshot slot, the
// inbox and its file bodies. Pairing sessions are not here; they live in memory.
//
// Re-checks other processes make necessary. `lnweb reset` and `POST /v1/wipe` change this file
// while `serve` holds in-memory state that the store cannot reach. Anything that outlives one
// request must therefore ask the store again before it acts: pairing completion re-checks the
// store (a reset in between removed the phone it would register), and event streams authenticate
// their token again at each ping.
package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite" // registers the "sqlite" driver

	"github.com/ierdnaikme/ledgernode-website/internal/httpx"
	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
)

// FileName is the database file inside the data directory.
const FileName = "lnweb.db"

// lastSeenInterval is how often a device's last_seen_at_ms is written at most.
const lastSeenInterval = time.Minute

// SetupTokenLifetime is how long a minted setup token stays valid before requiring a restart or
// reset to mint a fresh one.
const SetupTokenLifetime = time.Hour

// readPoolSize is the maximum number of concurrent read-only SQLite connections. WAL lets readers
// proceed concurrently without blocking behind a large write transaction.
const readPoolSize = 4

// The installation states.
const (
	StateUnclaimed = "unclaimed"
	StateClaimed   = "claimed"
)

// ErrNoDatabase is returned by OpenExisting when the data directory holds no database.
var ErrNoDatabase = errors.New("store: no database in the data directory")

// ErrFutureSchema is returned when the file was written by a newer lnweb. Migrations are one-way.
var ErrFutureSchema = errors.New("store: the database schema is newer than this lnweb")

// Store is the open database. Writes go through one connection, so writes are serialized in the
// process; WAL and the busy timeout serialize them across processes. Read-only queries use a
// separate read-only pool so concurrent reads do not block behind a large snapshot or file write.
type Store struct {
	db       *sql.DB
	readDB   *sql.DB
	now      func() time.Time
	fileCaps fileCaps

	seenMutex sync.Mutex
	seen      map[string]int64 // device ID to the last last_seen_at_ms written
}

// Installation is the singleton row, without the setup-token hash.
type Installation struct {
	State          string
	InstallationID string // empty while unclaimed
	PublicHost     string // empty until serve has written it
}

// Contents says what a reset would delete.
type Contents struct {
	Devices  int  // phone and browsers, revoked ones included
	Snapshot bool // whether any snapshot is stored
	Items    int  // waiting inbox items
	Files    int  // stored file bodies, with or without their items
	State    string
}

// Open opens the database in dir, creating it, its schema and the installation row when empty.
// dir must exist. A nil now means time.Now.
func Open(ctx context.Context, dir string, now func() time.Time) (*Store, error) {
	return open(ctx, dir, now, true)
}

// OpenExisting is Open for a directory that must already hold a database (used by reset).
func OpenExisting(ctx context.Context, dir string, now func() time.Time) (*Store, error) {
	return open(ctx, dir, now, false)
}

// sqliteDSN is the SQLite URI of file, with the characters that mean something in a URI escaped. The
// path goes in Opaque, not Path: Path would write a relative path as "file://dir/lnweb.db", where
// SQLite reads "dir" as a host and refuses it.
func sqliteDSN(file string, readOnly bool) string {
	query := url.Values{
		"_pragma": {
			"busy_timeout(5000)",
			"foreign_keys(1)",
			"journal_mode(WAL)",
			"secure_delete(1)",
		},
	}
	if readOnly {
		query = url.Values{
			"_pragma": {
				"busy_timeout(5000)",
				"query_only(1)",
			},
			"mode": {"ro"},
		}
	}

	return (&url.URL{Scheme: "file", Opaque: (&url.URL{Path: file}).EscapedPath(), RawQuery: query.Encode()}).String()
}

func open(ctx context.Context, dir string, now func() time.Time, create bool) (*Store, error) {
	if now == nil {
		now = time.Now
	}
	file := filepath.Join(dir, FileName)
	if err := prepareFile(file, create); err != nil {
		return nil, err
	}
	// SQLite gives the -wal and -shm files the mode of the main file, so creating the main file
	// 0600 first is enough; a test checks all three. Pragmas in the DSN apply to every connection.
	db, err := sql.Open("sqlite", sqliteDSN(file, false))
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(1)
	store := &Store{db: db, now: now, fileCaps: defaultFileCaps, seen: map[string]int64{}}
	if err := store.migrate(ctx); err != nil {
		_ = db.Close()

		return nil, err
	}
	if err := store.ensureInstallation(ctx); err != nil {
		_ = db.Close()

		return nil, err
	}
	readDB, err := sql.Open("sqlite", sqliteDSN(file, true))
	if err != nil {
		_ = db.Close()

		return nil, fmt.Errorf("open read pool: %w", err)
	}
	readDB.SetMaxOpenConns(readPoolSize)
	store.readDB = readDB

	return store, nil
}

// prepareFile creates the database file with mode 0600 before SQLite sees it, rejects symlinks and
// non-regular files, and tightens looser existing main, WAL, and SHM files.
func prepareFile(file string, create bool) error {
	info, err := os.Lstat(file)
	switch {
	case err == nil:
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", file)
		}
		if info.Mode().Perm()&0o077 != 0 {
			if err := os.Chmod(file, 0o600); err != nil {
				return fmt.Errorf("restrict %s: %w", file, err)
			}
		}
	case !errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("stat database: %w", err)
	case !create:
		return fmt.Errorf("%w: %s", ErrNoDatabase, file)
	default:
		handle, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600) //nolint:gosec // path is the data dir plus a constant
		if err != nil && !errors.Is(err, os.ErrExist) {
			return fmt.Errorf("create database: %w", err)
		}
		if handle != nil {
			if err := handle.Close(); err != nil {
				return fmt.Errorf("create database: %w", err)
			}
		}
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		side := file + suffix
		sideInfo, sideErr := os.Lstat(side)
		if errors.Is(sideErr, os.ErrNotExist) {
			continue
		}
		if sideErr != nil {
			return fmt.Errorf("stat database %s: %w", suffix, sideErr)
		}
		if !sideInfo.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", side)
		}
		if sideInfo.Mode().Perm()&0o077 != 0 {
			if err := os.Chmod(side, 0o600); err != nil {
				return fmt.Errorf("restrict %s: %w", side, err)
			}
		}
	}

	return nil
}

// Close closes both database pools.
func (s *Store) Close() error {
	var readErr error
	if s.readDB != nil {
		readErr = s.readDB.Close()
	}

	return errors.Join(readErr, s.db.Close())
}

func (s *Store) nowMS() int64 { return s.now().UnixMilli() }

// immediate runs fn in a BEGIN IMMEDIATE transaction on the single connection, so it takes the
// write lock first and waits on the busy timeout instead of failing on a lock upgrade.
func (s *Store) immediate(ctx context.Context, fn func(conn *sql.Conn) error) (err error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("database connection: %w", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer func() {
		if err != nil {
			_, _ = conn.ExecContext(context.WithoutCancel(ctx), "ROLLBACK")
		}
	}()
	if err = fn(conn); err != nil {
		return err
	}
	if _, err = conn.ExecContext(ctx, "COMMIT"); err != nil {
		return fmt.Errorf("commit: %w", err)
	}

	return nil
}

func (s *Store) ensureInstallation(ctx context.Context) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		_, err := conn.ExecContext(ctx,
			`INSERT OR IGNORE INTO installation (singleton, state, created_at_ms) VALUES (1, 'unclaimed', ?)`, s.nowMS())

		return err
	})
}

// Installation reads the singleton row.
func (s *Store) Installation(ctx context.Context) (Installation, error) {
	var installation Installation
	var id, host sql.NullString
	err := s.readDB.QueryRowContext(ctx,
		`SELECT state, installation_id, public_host FROM installation WHERE singleton = 1`).
		Scan(&installation.State, &id, &host)
	if err != nil {
		return Installation{}, fmt.Errorf("read installation: %w", err)
	}
	installation.InstallationID, installation.PublicHost = id.String, host.String

	return installation, nil
}

// newSetupToken makes 32 random bytes and returns the token text and its SHA-256.
func newSetupToken() (string, []byte, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("random setup token: %w", err)
	}
	hash := sha256.Sum256(raw)

	return specenc.EncodeB64(raw), hash[:], nil
}

// StartUp records the public host serve prints and, when the installation is unclaimed, replaces
// the setup token with a fresh one, so a restart invalidates the old address (P7). It returns the
// token and true when it minted one. A claimed installation returns "", false.
func (s *Store) StartUp(ctx context.Context, publicHost string) (token string, minted bool, err error) {
	err = s.immediate(ctx, func(conn *sql.Conn) error {
		var state string
		if err := conn.QueryRowContext(ctx, `SELECT state FROM installation WHERE singleton = 1`).Scan(&state); err != nil {
			return fmt.Errorf("read installation: %w", err)
		}
		if state != StateUnclaimed {
			_, err := conn.ExecContext(ctx, `UPDATE installation SET public_host = ? WHERE singleton = 1`, publicHost)

			return err
		}
		text, hash, err := newSetupToken()
		if err != nil {
			return err
		}
		expiresAt := s.nowMS() + SetupTokenLifetime.Milliseconds()
		if _, err := conn.ExecContext(ctx,
			`UPDATE installation SET setup_token_sha256 = ?, setup_token_expires_at_ms = ?, public_host = ? WHERE singleton = 1`,
			hash, expiresAt, publicHost); err != nil {
			return err
		}
		token, minted = text, true

		return nil
	})

	return token, minted, err
}

// SetupTokenMatches reports whether token is the current, unexpired setup token. It compares the
// SHA-256 of the token's 32 bytes with the stored hash in constant time.
func (s *Store) SetupTokenMatches(ctx context.Context, token string) (bool, error) {
	var stored []byte
	var expiresAt sql.NullInt64
	err := s.readDB.QueryRowContext(ctx,
		`SELECT setup_token_sha256, setup_token_expires_at_ms FROM installation WHERE singleton = 1`).
		Scan(&stored, &expiresAt)
	if err != nil {
		return false, fmt.Errorf("read setup token: %w", err)
	}
	raw, ok := specenc.DecodeB64(token, 32)
	if !ok || len(stored) != sha256.Size {
		return false, nil
	}
	if expiresAt.Valid && s.nowMS() > expiresAt.Int64 {
		return false, nil
	}
	hash := sha256.Sum256(raw)

	return subtle.ConstantTimeCompare(hash[:], stored) == 1, nil
}

// Contents reports what Reset would delete.
func (s *Store) Contents(ctx context.Context) (Contents, error) {
	var contents Contents
	var snapshots int
	err := s.readDB.QueryRowContext(ctx, `SELECT
		(SELECT state FROM installation WHERE singleton = 1),
		(SELECT COUNT(*) FROM devices),
		(SELECT COUNT(*) FROM snapshots),
		(SELECT COUNT(*) FROM inbox_items),
		(SELECT COUNT(*) FROM inbox_files)`).Scan(&contents.State, &contents.Devices, &snapshots, &contents.Items, &contents.Files)
	if err != nil {
		return Contents{}, fmt.Errorf("read contents: %w", err)
	}
	contents.Snapshot = snapshots > 0

	return contents, nil
}

// Reset deletes every file body, inbox item, device and snapshot, sets the installation back to unclaimed and
// mints a new setup token (P8). It returns what it deleted and the new token. The public host is kept.
// Pairing sessions and event streams in a running serve are out of its reach; see the package
// comment.
func (s *Store) Reset(ctx context.Context) (deleted Contents, token string, err error) {
	err = s.immediate(ctx, func(conn *sql.Conn) error {
		if err := conn.QueryRowContext(ctx, `SELECT
			(SELECT state FROM installation WHERE singleton = 1),
			(SELECT COUNT(*) FROM devices), (SELECT COUNT(*) > 0 FROM snapshots), (SELECT COUNT(*) FROM inbox_items),
			(SELECT COUNT(*) FROM inbox_files)`).
			Scan(&deleted.State, &deleted.Devices, &deleted.Snapshot, &deleted.Items, &deleted.Files); err != nil {
			return fmt.Errorf("read contents: %w", err)
		}
		for _, statement := range []string{`DELETE FROM inbox_files`, `DELETE FROM inbox_items`, `DELETE FROM devices`, `DELETE FROM snapshots`} {
			if _, err := conn.ExecContext(ctx, statement); err != nil {
				return fmt.Errorf("reset: %w", err)
			}
		}
		text, hash, err := newSetupToken()
		if err != nil {
			return err
		}
		expiresAt := s.nowMS() + SetupTokenLifetime.Milliseconds()
		if _, err := conn.ExecContext(ctx, `UPDATE installation SET state = 'unclaimed', installation_id = NULL,
			setup_token_sha256 = ?, setup_token_expires_at_ms = ?, claimed_at_ms = NULL WHERE singleton = 1`,
			hash, expiresAt); err != nil {
			return fmt.Errorf("reset: %w", err)
		}
		token = text

		return nil
	})
	if err == nil {
		s.seenMutex.Lock()
		clear(s.seen)
		s.seenMutex.Unlock()
		// Best-effort compaction and WAL truncation so wiped ciphertext does not linger in free
		// pages or the WAL. secure_delete=1 already zeroed deleted pages inside the transaction.
		_, _ = s.db.ExecContext(ctx, `VACUUM`)
		_, _ = s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`)
	}

	return deleted, token, err
}

// Authenticate implements httpx.Authenticator for the phone and the active or revoked browsers. It
// looks the token hash up through the unique index, so there is no byte-by-byte comparison of the
// token to time. A revoked row answers httpx.ErrDeviceRevoked. It writes last_seen_at_ms at most
// once a minute per device, throttled in memory.
func (s *Store) Authenticate(ctx context.Context, tokenSHA256 [sha256.Size]byte) (httpx.Principal, error) {
	var deviceID, kind string
	var revoked sql.NullInt64
	err := s.readDB.QueryRowContext(ctx,
		`SELECT device_id, kind, revoked_at_ms FROM devices WHERE token_sha256 = ?`, tokenSHA256[:]).
		Scan(&deviceID, &kind, &revoked)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return httpx.Principal{}, httpx.ErrUnknownToken
	case err != nil:
		return httpx.Principal{}, fmt.Errorf("look up token: %w", err)
	case revoked.Valid:
		return httpx.Principal{}, httpx.ErrDeviceRevoked
	}
	principal := httpx.Principal{DeviceID: deviceID, Kind: httpx.KindBrowser}
	if kind == "phone" {
		principal.Kind = httpx.KindPhone
	}
	s.touch(ctx, deviceID)

	return principal, nil
}

// touch writes last_seen_at_ms unless this process wrote it less than a minute ago. A failed
// write is ignored: it is bookkeeping, and the request is authenticated either way.
func (s *Store) touch(ctx context.Context, deviceID string) {
	now := s.nowMS()
	s.seenMutex.Lock()
	last, known := s.seen[deviceID]
	due := !known || now-last >= lastSeenInterval.Milliseconds() || now < last
	if due {
		s.seen[deviceID] = now
	}
	s.seenMutex.Unlock()
	if !due {
		return
	}
	// A device row that was deleted by a reset matches nothing, which is harmless. Bound the
	// detached write so a contended write lock cannot hold the request handler for long.
	touchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 500*time.Millisecond)
	defer cancel()
	_, _ = s.db.ExecContext(touchCtx,
		`UPDATE devices SET last_seen_at_ms = ? WHERE device_id = ?`, now, deviceID)
}

// Claim errors. ErrAlreadyClaimed is checked before ErrBadSetupToken (decided item 9).
var (
	ErrAlreadyClaimed = errors.New("store: the installation is already claimed")
	ErrBadSetupToken  = errors.New("store: wrong setup token")
)

// phoneLabel is the fixed label of the phone's devices row; the spec gives the phone none and the
// column is NOT NULL.
const phoneLabel = "iPhone"

// ClaimInput is a validated claim request: the phone's two public keys as raw bytes and the setup
// token text.
type ClaimInput struct {
	SetupToken string
	SigningKey []byte
	InboxKey   []byte
}

// ClaimResult is what the phone receives.
type ClaimResult struct {
	InstallationID string
	PhoneDeviceID  string
	Token          string
}

// Claim performs the claim in one write transaction, so two concurrent claims with the valid
// token cannot both succeed: it checks that the installation is unclaimed
// (ErrAlreadyClaimed), then the setup token in constant time (ErrBadSetupToken), then mints the
// IDs and the bearer token, inserts the phone's device row, and marks the installation claimed
// with the setup-token hash cleared. Only the SHA-256 of the bearer token is stored.
func (s *Store) Claim(ctx context.Context, input ClaimInput) (result ClaimResult, err error) {
	err = s.immediate(ctx, func(conn *sql.Conn) error {
		var state string
		var stored []byte
		var expiresAt sql.NullInt64
		if err := conn.QueryRowContext(ctx,
			`SELECT state, setup_token_sha256, setup_token_expires_at_ms FROM installation WHERE singleton = 1`).
			Scan(&state, &stored, &expiresAt); err != nil {
			return fmt.Errorf("read installation: %w", err)
		}
		if state != StateUnclaimed {
			return ErrAlreadyClaimed
		}
		now := s.nowMS()
		raw, ok := specenc.DecodeB64(input.SetupToken, 32)
		hash := sha256.Sum256(raw)
		if !ok || len(stored) != sha256.Size ||
			(expiresAt.Valid && now > expiresAt.Int64) ||
			subtle.ConstantTimeCompare(hash[:], stored) != 1 {
			return ErrBadSetupToken
		}
		installationID, err := specenc.NewUUID()
		if err != nil {
			return err
		}
		deviceID, err := specenc.NewUUID()
		if err != nil {
			return err
		}
		tokenRaw := make([]byte, 32)
		if _, err := rand.Read(tokenRaw); err != nil {
			return fmt.Errorf("random token: %w", err)
		}
		tokenHash := sha256.Sum256(tokenRaw)
		if _, err := conn.ExecContext(ctx, `INSERT INTO devices (device_id, kind, label, signing_public_key,
			recipient_public_key, token_sha256, created_at_ms) VALUES (?, 'phone', ?, ?, ?, ?, ?)`,
			deviceID, phoneLabel, input.SigningKey, input.InboxKey, tokenHash[:], now); err != nil {
			return fmt.Errorf("insert phone: %w", err)
		}
		if _, err := conn.ExecContext(ctx, `UPDATE installation SET state = 'claimed', installation_id = ?,
			setup_token_sha256 = NULL, setup_token_expires_at_ms = NULL, claimed_at_ms = ? WHERE singleton = 1`,
			installationID, now); err != nil {
			return fmt.Errorf("mark claimed: %w", err)
		}
		result = ClaimResult{InstallationID: installationID, PhoneDeviceID: deviceID, Token: specenc.EncodeB64(tokenRaw)}

		return nil
	})

	return result, err
}

// MaxBrowsers is the limit on active browsers.
const MaxBrowsers = 16

// Errors of the pairing queries.
var (
	ErrNotClaimed          = errors.New("store: the installation is not claimed")
	ErrInstallationChanged = errors.New("store: the installation is not the one the session started on")
	ErrTooManyBrowsers     = errors.New("store: too many active browsers")
)

// PairingInfo is what a pairing start needs: whether the installation is claimed, its ID, and the
// number of active (not revoked) browsers.
type PairingInfo struct {
	Claimed        bool
	InstallationID string
	ActiveBrowsers int
}

// PairingInfo reads the state a pairing start checks.
func (s *Store) PairingInfo(ctx context.Context) (PairingInfo, error) {
	var info PairingInfo
	var state string
	var id sql.NullString
	err := s.readDB.QueryRowContext(ctx, `SELECT state, installation_id,
		(SELECT COUNT(*) FROM devices WHERE kind = 'browser' AND revoked_at_ms IS NULL)
		FROM installation WHERE singleton = 1`).Scan(&state, &id, &info.ActiveBrowsers)
	if err != nil {
		return PairingInfo{}, fmt.Errorf("read pairing info: %w", err)
	}
	info.Claimed, info.InstallationID = state == StateClaimed, id.String

	return info, nil
}

// Phone is the claimed phone: the installation ID, its device ID and its two public keys as raw
// bytes.
type Phone struct {
	InstallationID string
	DeviceID       string
	SigningKey     []byte
	InboxKey       []byte
}

// Phone returns the claimed phone, or ErrNotClaimed.
func (s *Store) Phone(ctx context.Context) (Phone, error) {
	var phone Phone
	var id sql.NullString
	err := s.readDB.QueryRowContext(ctx, `SELECT i.installation_id, d.device_id, d.signing_public_key, d.recipient_public_key
		FROM installation i JOIN devices d ON d.kind = 'phone' WHERE i.singleton = 1 AND i.state = 'claimed'`).
		Scan(&id, &phone.DeviceID, &phone.SigningKey, &phone.InboxKey)
	if errors.Is(err, sql.ErrNoRows) {
		return Phone{}, ErrNotClaimed
	}
	if err != nil {
		return Phone{}, fmt.Errorf("read phone: %w", err)
	}
	phone.InstallationID = id.String

	return phone, nil
}

// NewBrowser is a browser row to insert when a pairing completes.
type NewBrowser struct {
	// InstallationID is the installation the pairing session started on.
	InstallationID string
	DeviceID       string
	Label          string
	SigningKey     []byte
	RecipientKey   []byte
	TokenSHA256    [sha256.Size]byte
}

// AddBrowser inserts an active browser in one write transaction after re-checking that the
// installation is still claimed and is still the one the session started on
// (ErrNotClaimed, ErrInstallationChanged: a reset may have happened in another process), and that
// fewer than MaxBrowsers browsers are active (ErrTooManyBrowsers).
func (s *Store) AddBrowser(ctx context.Context, browser NewBrowser) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		var state string
		var id sql.NullString
		var active int
		if err := conn.QueryRowContext(ctx, `SELECT state, installation_id,
			(SELECT COUNT(*) FROM devices WHERE kind = 'browser' AND revoked_at_ms IS NULL)
			FROM installation WHERE singleton = 1`).Scan(&state, &id, &active); err != nil {
			return fmt.Errorf("read installation: %w", err)
		}
		switch {
		case state != StateClaimed:
			return ErrNotClaimed
		case id.String != browser.InstallationID:
			return ErrInstallationChanged
		case active >= MaxBrowsers:
			return ErrTooManyBrowsers
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO devices (device_id, kind, label, signing_public_key,
			recipient_public_key, token_sha256, created_at_ms) VALUES (?, 'browser', ?, ?, ?, ?, ?)`,
			browser.DeviceID, browser.Label, browser.SigningKey, browser.RecipientKey, browser.TokenSHA256[:], s.nowMS()); err != nil {
			return fmt.Errorf("insert browser: %w", err)
		}

		return nil
	})
}

// Errors of the device queries.
var (
	ErrNoDevice = errors.New("store: no such device")
	ErrIsPhone  = errors.New("store: the device is the phone")
)

// Device is a browser row as the device list shows it. A nil LastSeenMS or RevokedMS is null.
type Device struct {
	ID           string
	Label        string
	RecipientKey []byte
	SigningKey   []byte
	CreatedMS    int64
	LastSeenMS   *int64
	RevokedMS    *int64
}

// Devices lists the browsers, active and revoked, in creation order. The phone is not listed.
func (s *Store) Devices(ctx context.Context) ([]Device, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT device_id, label, recipient_public_key, signing_public_key,
		created_at_ms, last_seen_at_ms, revoked_at_ms FROM devices WHERE kind = 'browser' ORDER BY created_at_ms, rowid`)
	if err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}
	defer func() { _ = rows.Close() }()
	devices := []Device{}
	for rows.Next() {
		var device Device
		var lastSeen, revoked sql.NullInt64
		if err := rows.Scan(&device.ID, &device.Label, &device.RecipientKey, &device.SigningKey,
			&device.CreatedMS, &lastSeen, &revoked); err != nil {
			return nil, fmt.Errorf("list devices: %w", err)
		}
		if lastSeen.Valid {
			device.LastSeenMS = &lastSeen.Int64
		}
		if revoked.Valid {
			device.RevokedMS = &revoked.Int64
		}
		devices = append(devices, device)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}

	return devices, nil
}

// RevokeBrowser sets revoked_at_ms and keeps the row, so the token answers device_revoked. Revoking
// a revoked browser changes nothing and succeeds. An unknown ID is ErrNoDevice and the phone's ID
// is ErrIsPhone.
func (s *Store) RevokeBrowser(ctx context.Context, deviceID string) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		var kind string
		err := conn.QueryRowContext(ctx, `SELECT kind FROM devices WHERE device_id = ?`, deviceID).Scan(&kind)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNoDevice
		}
		if err != nil {
			return fmt.Errorf("read device: %w", err)
		}
		if kind != "browser" {
			return ErrIsPhone
		}
		if _, err := conn.ExecContext(ctx, `UPDATE devices SET revoked_at_ms = ? WHERE device_id = ? AND revoked_at_ms IS NULL`,
			s.nowMS(), deviceID); err != nil {
			return fmt.Errorf("revoke: %w", err)
		}
		// The device row stays, so the cascade does not fire: delete the waiting items and the
		// file bodies here, in the same transaction (spec/api.md, section 4).
		if _, err := conn.ExecContext(ctx, `DELETE FROM inbox_items WHERE browser_device_id = ?`, deviceID); err != nil {
			return fmt.Errorf("revoke: delete inbox items: %w", err)
		}
		if _, err := conn.ExecContext(ctx, `DELETE FROM inbox_files WHERE browser_device_id = ?`, deviceID); err != nil {
			return fmt.Errorf("revoke: delete file bodies: %w", err)
		}

		return nil
	})
}
