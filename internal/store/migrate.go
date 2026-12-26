package store

import (
	"context"
	"database/sql"
	"fmt"
)

// migrations[i] takes the schema from user_version i to i+1. They are one-way: an older lnweb
// refuses a newer file (ErrFutureSchema). Append to the list; never edit an entry.
var migrations = []string{
	`CREATE TABLE installation (
	  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
	  state TEXT NOT NULL CHECK (state IN ('unclaimed', 'claimed')),
	  installation_id TEXT,
	  setup_token_sha256 BLOB,
	  public_host TEXT,
	  created_at_ms INTEGER NOT NULL,
	  claimed_at_ms INTEGER
	) STRICT;
	CREATE TABLE devices (
	  device_id TEXT PRIMARY KEY,
	  kind TEXT NOT NULL CHECK (kind IN ('phone', 'browser')),
	  label TEXT NOT NULL,
	  signing_public_key BLOB NOT NULL,
	  recipient_public_key BLOB NOT NULL,
	  token_sha256 BLOB NOT NULL UNIQUE,
	  created_at_ms INTEGER NOT NULL,
	  last_seen_at_ms INTEGER,
	  revoked_at_ms INTEGER
	) STRICT;
	CREATE TABLE snapshots (
	  slot TEXT PRIMARY KEY CHECK (slot IN ('latest', 'previous')),
	  version INTEGER NOT NULL,
	  envelope BLOB NOT NULL,
	  stored_at_ms INTEGER NOT NULL
	) STRICT;`,
	// Migration 2 (Phase 2, spec/api.md and the plan's "Server storage"): the inbox. Items are
	// ordered by seq, oldest first. Revoked device rows are kept, so revocation deletes a browser's
	// items explicitly; the cascade covers the deletes of Reset.
	`CREATE TABLE inbox_items (
	  seq INTEGER PRIMARY KEY AUTOINCREMENT,
	  item_id TEXT NOT NULL UNIQUE,
	  browser_device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
	  item BLOB NOT NULL,
	  item_sha256 BLOB NOT NULL,
	  received_at_ms INTEGER NOT NULL
	) STRICT;`,
	// Migration 3 (Phase 3 Part B, spec/api.md "File bodies"): the encrypted file bodies. A body is
	// stored before its item and is keyed by the item ID it names, not by a foreign key to
	// inbox_items. Revocation deletes a browser's bodies explicitly, as it does its items; the cascade
	// covers the deletes of Reset.
	`CREATE TABLE inbox_files (
	  item_id TEXT PRIMARY KEY,
	  browser_device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
	  body BLOB NOT NULL,
	  body_sha256 BLOB NOT NULL,
	  received_at_ms INTEGER NOT NULL
	) STRICT;`,
	// Migration 4: setup-token expiry timestamp and indexes on inbox tables.
	`ALTER TABLE installation ADD COLUMN setup_token_expires_at_ms INTEGER;
	CREATE INDEX idx_inbox_files_browser ON inbox_files(browser_device_id);
	CREATE INDEX idx_inbox_files_received ON inbox_files(received_at_ms);
	CREATE INDEX idx_inbox_items_browser ON inbox_items(browser_device_id);`,
}

// migrate brings the file to the latest schema inside one write transaction, so two processes
// opening an empty directory cannot both create the tables.
func (s *Store) migrate(ctx context.Context) error { return s.migrateWith(ctx, migrations) }

// migrateWith is migrate for a given migration list. A test passes an older list to stand for an
// older lnweb, which must refuse a newer file.
func (s *Store) migrateWith(ctx context.Context, list []string) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		var version int
		if err := conn.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
			return fmt.Errorf("read schema version: %w", err)
		}
		if version > len(list) {
			return fmt.Errorf("%w (version %d, this build knows %d)", ErrFutureSchema, version, len(list))
		}
		for ; version < len(list); version++ {
			if _, err := conn.ExecContext(ctx, list[version]); err != nil {
				return fmt.Errorf("migration %d: %w", version+1, err)
			}
			// PRAGMA takes no bound parameters; the number is ours.
			if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", version+1)); err != nil {
				return fmt.Errorf("set schema version: %w", err)
			}
		}

		return nil
	})
}
