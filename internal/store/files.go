package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// The file body limits of spec/api.md (PUT /v1/inbox/{id}/file): the stored bodies of one browser
// and of all browsers, in bytes and in row count, and how long a body without a waiting item is kept.
const (
	MaxFileBytesPerBrowser = 64 << 20
	MaxFileBytesTotal      = 128 << 20
	MaxFilesPerBrowser     = 256
	MaxFilesTotal          = 256
	FileOrphanAge          = 24 * time.Hour
)

// Errors of the file body queries.
var (
	ErrNoFile = errors.New("store: no file body for a waiting item")
	// ErrUnknownBrowser is a sender whose device row is gone: a reset since the token was checked.
	ErrUnknownBrowser = errors.New("store: the sender is not a known browser")
)

// NewFile is a file body to store. The store reads nothing inside Body: the caller has checked its
// magic and its length.
type NewFile struct {
	ItemID          string
	BrowserDeviceID string
	Body            []byte
}

// fileCaps are the byte and row-count caps PutFile applies. They default to the constants above; a
// test in this package lowers them so that it does not have to write 128 MiB or 256 bodies.
type fileCaps struct {
	perBrowser, total       int64
	maxPerBrowser, maxTotal int
}

var defaultFileCaps = fileCaps{
	perBrowser:    MaxFileBytesPerBrowser,
	total:         MaxFileBytesTotal,
	maxPerBrowser: MaxFilesPerBrowser,
	maxTotal:      MaxFilesTotal,
}

// PutFile stores a file body in one write transaction, following spec/api.md for the parts the
// store owns, in this order:
//
//  1. The sender must still be a browser (ErrUnknownBrowser: a reset) and active
//     (ErrNotActiveBrowser: a revocation in another process).
//  2. Bodies that have had no waiting item for more than FileOrphanAge are deleted, so they do not
//     count against the caps.
//  3. A body with the same item ID: identical bytes from this browser succeed and return the first
//     received_at_ms; different bytes or another browser's body are ErrItemConflict. Another
//     browser's waiting item with that ID is ErrItemConflict too.
//  4. The caps, with the new body counted (ErrInboxFull).
//
// It returns the time the server first stored the body.
func (s *Store) PutFile(ctx context.Context, file NewFile) (receivedAtMS int64, err error) {
	hash := sha256.Sum256(file.Body)
	caps := s.fileCaps
	err = s.immediate(ctx, func(conn *sql.Conn) error {
		var revoked sql.NullInt64
		err := conn.QueryRowContext(ctx, `SELECT revoked_at_ms FROM devices WHERE device_id = ? AND kind = 'browser'`,
			file.BrowserDeviceID).Scan(&revoked)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return ErrUnknownBrowser
		case err != nil:
			return fmt.Errorf("read sender: %w", err)
		case revoked.Valid:
			return ErrNotActiveBrowser
		}
		if _, err := sweepFiles(ctx, conn, s.nowMS()); err != nil {
			return err
		}
		var owner string
		var storedHash, stored []byte
		err = conn.QueryRowContext(ctx, `SELECT browser_device_id, body_sha256, body, received_at_ms FROM inbox_files
			WHERE item_id = ?`, file.ItemID).Scan(&owner, &storedHash, &stored, &receivedAtMS)
		switch {
		case err == nil:
			if owner != file.BrowserDeviceID || !bytes.Equal(storedHash, hash[:]) || !bytes.Equal(stored, file.Body) {
				return ErrItemConflict
			}

			return nil
		case !errors.Is(err, sql.ErrNoRows):
			return fmt.Errorf("read file: %w", err)
		}
		var foreignItems int
		if err := conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM inbox_items WHERE item_id = ? AND browser_device_id <> ?`,
			file.ItemID, file.BrowserDeviceID).Scan(&foreignItems); err != nil {
			return fmt.Errorf("read items: %w", err)
		}
		if foreignItems > 0 {
			return ErrItemConflict
		}
		var mine, total int64
		var mineCount, totalCount int
		if err := conn.QueryRowContext(ctx, `SELECT
			(SELECT COALESCE(SUM(length(body)), 0) FROM inbox_files WHERE browser_device_id = ?),
			(SELECT COALESCE(SUM(length(body)), 0) FROM inbox_files),
			(SELECT COUNT(*) FROM inbox_files WHERE browser_device_id = ?),
			(SELECT COUNT(*) FROM inbox_files)`, file.BrowserDeviceID, file.BrowserDeviceID).
			Scan(&mine, &total, &mineCount, &totalCount); err != nil {
			return fmt.Errorf("sum files: %w", err)
		}
		size := int64(len(file.Body))
		if mine+size > caps.perBrowser || total+size > caps.total ||
			mineCount >= caps.maxPerBrowser || totalCount >= caps.maxTotal {
			return ErrInboxFull
		}
		receivedAtMS = s.nowMS()
		if _, err := conn.ExecContext(ctx, `INSERT INTO inbox_files (item_id, browser_device_id, body, body_sha256, received_at_ms)
			VALUES (?, ?, ?, ?, ?)`, file.ItemID, file.BrowserDeviceID, file.Body, hash[:], receivedAtMS); err != nil {
			return fmt.Errorf("store file: %w", err)
		}

		return nil
	})
	if err != nil {
		return 0, err
	}

	return receivedAtMS, nil
}

// File returns the body stored for itemID when an item with that ID is waiting and the browser that
// sent the item stored the body (spec/api.md, GET /v1/inbox/{id}/file). Anything else is ErrNoFile:
// no such item, no body, or a body from another browser.
func (s *Store) File(ctx context.Context, itemID string) ([]byte, error) {
	var body []byte
	err := s.readDB.QueryRowContext(ctx, `SELECT f.body FROM inbox_files f
		JOIN inbox_items i ON i.item_id = f.item_id AND i.browser_device_id = f.browser_device_id
		WHERE f.item_id = ?`, itemID).Scan(&body)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return nil, ErrNoFile
	case err != nil:
		return nil, fmt.Errorf("read file: %w", err)
	}

	return body, nil
}

// SweepFiles deletes every body for which no waiting item with its ID exists and which was stored
// more than FileOrphanAge ago. The server has no scheduler, so serve calls it at start and PutFile
// before it checks the caps. It returns how many bodies it deleted.
func (s *Store) SweepFiles(ctx context.Context) (int64, error) {
	var deleted int64
	err := s.immediate(ctx, func(conn *sql.Conn) error {
		var err error
		deleted, err = sweepFiles(ctx, conn, s.nowMS())

		return err
	})

	return deleted, err
}

func sweepFiles(ctx context.Context, conn *sql.Conn, nowMS int64) (int64, error) {
	result, err := conn.ExecContext(ctx, `DELETE FROM inbox_files WHERE received_at_ms < ?
		AND NOT EXISTS (SELECT 1 FROM inbox_items i WHERE i.item_id = inbox_files.item_id)`, nowMS-FileOrphanAge.Milliseconds())
	if err != nil {
		return 0, fmt.Errorf("sweep files: %w", err)
	}
	n, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("sweep files: %w", err)
	}

	return n, nil
}
