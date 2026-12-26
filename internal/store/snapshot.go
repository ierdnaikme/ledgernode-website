package store

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// ErrNoSnapshot is returned by Latest when the slot is empty.
var ErrNoSnapshot = errors.New("store: no snapshot")

// ConflictError is a failed precondition or a version that is not greater than the stored one. It
// carries the stored version (0 when there is none).
type ConflictError struct{ Current int64 }

func (e *ConflictError) Error() string {
	return fmt.Sprintf("store: version conflict (stored %d)", e.Current)
}

// Snapshot is a stored envelope.
type Snapshot struct {
	Version  int64
	Envelope []byte
}

// LatestVersion returns the version in the latest slot, or 0 when there is none. It reads no blob.
func (s *Store) LatestVersion(ctx context.Context) (int64, error) {
	var version int64
	err := s.readDB.QueryRowContext(ctx, `SELECT version FROM snapshots WHERE slot = 'latest'`).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("read snapshot version: %w", err)
	}

	return version, nil
}

// Latest returns the latest slot, or ErrNoSnapshot. The connection is held only for the read.
func (s *Store) Latest(ctx context.Context) (Snapshot, error) {
	var snapshot Snapshot
	err := s.readDB.QueryRowContext(ctx, `SELECT version, envelope FROM snapshots WHERE slot = 'latest'`).
		Scan(&snapshot.Version, &snapshot.Envelope)
	if errors.Is(err, sql.ErrNoRows) {
		return Snapshot{}, ErrNoSnapshot
	}
	if err != nil {
		return Snapshot{}, fmt.Errorf("read snapshot: %w", err)
	}

	return snapshot, nil
}

// Precondition is the request's If-Match or If-None-Match, already parsed.
type Precondition struct {
	// None is If-None-Match: *, which needs an empty slot. Otherwise Version is the If-Match
	// value, which must equal the stored version.
	None    bool
	Version int64
}

// PutInput is a verified envelope to store.
type PutInput struct {
	Envelope     []byte
	Version      int64
	Precondition Precondition
	// InstallationID and SigningKey are the pins the envelope was verified against. The write
	// transaction compares them with the database, because a reset in another process may have
	// replaced the phone since.
	InstallationID string
	SigningKey     []byte
}

// PutSnapshot stores an envelope in one write transaction. Inside it, it re-checks that the
// installation and the phone's signing key are still the pins the envelope was verified against
// (ErrInstallationChanged), then the precondition, then that the version is greater than the stored
// one; either failure is a *ConflictError. It then moves latest to previous (dropping the old
// previous) and stores the envelope as latest.
func (s *Store) PutSnapshot(ctx context.Context, input PutInput) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		var state string
		var installation sql.NullString
		var signing []byte
		err := conn.QueryRowContext(ctx, `SELECT i.state, i.installation_id, d.signing_public_key
			FROM installation i LEFT JOIN devices d ON d.kind = 'phone' WHERE i.singleton = 1`).Scan(&state, &installation, &signing)
		if err != nil {
			return fmt.Errorf("read installation: %w", err)
		}
		if state != StateClaimed || installation.String != input.InstallationID || !bytes.Equal(signing, input.SigningKey) {
			return ErrInstallationChanged
		}
		var current int64
		err = conn.QueryRowContext(ctx, `SELECT version FROM snapshots WHERE slot = 'latest'`).Scan(&current)
		hasLatest := err == nil
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("read snapshot version: %w", err)
		}
		switch {
		case input.Precondition.None && hasLatest,
			!input.Precondition.None && (!hasLatest || input.Precondition.Version != current),
			input.Version <= current:
			return &ConflictError{Current: current}
		}
		if hasLatest {
			if _, err := conn.ExecContext(ctx, `DELETE FROM snapshots WHERE slot = 'previous'`); err != nil {
				return fmt.Errorf("drop previous: %w", err)
			}
			if _, err := conn.ExecContext(ctx, `UPDATE snapshots SET slot = 'previous' WHERE slot = 'latest'`); err != nil {
				return fmt.Errorf("move latest: %w", err)
			}
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO snapshots (slot, version, envelope, stored_at_ms)
			VALUES ('latest', ?, ?, ?)`, input.Version, input.Envelope, s.nowMS()); err != nil {
			return fmt.Errorf("store snapshot: %w", err)
		}

		return nil
	})
}
