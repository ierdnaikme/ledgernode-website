package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
)

// The inbox caps of spec/api.md (POST /v1/inbox): waiting items per browser and in total.
const (
	MaxItemsPerBrowser = 256
	MaxItemsTotal      = 256
)

// Errors of the inbox queries. M7 maps ErrItemConflict to 409 item_conflict and ErrInboxFull to
// 409 inbox_full.
var (
	ErrItemConflict     = errors.New("store: the item ID is stored with different bytes")
	ErrInboxFull        = errors.New("store: the inbox is full")
	ErrNoItem           = errors.New("store: no such waiting item")
	ErrNotActiveBrowser = errors.New("store: the sender is not an active browser")
)

// NewItem is a verified inbox item to store. The store reads nothing inside Item: the caller has
// run steps 1 to 5 of the item validation (internal/inboxenv).
type NewItem struct {
	ItemID          string
	BrowserDeviceID string
	Item            []byte
}

// PutItem stores an item in one write transaction, so two concurrent posts cannot both pass a cap.
// It follows spec/api.md for the parts the store owns, in this order:
//
//  1. The sender must still be a known browser (ErrUnknownBrowser: a reset) and active
//     (ErrNotActiveBrowser: a revocation in another process).
//  2. The same item ID already stored: identical bytes succeed and return the original
//     received_at_ms, different bytes are ErrItemConflict. The comparison is by SHA-256 and then by
//     the bytes themselves.
//  3. The caps: MaxItemsPerBrowser for the sender and MaxItemsTotal overall (ErrInboxFull).
//
// It returns the time the server first stored the item.
func (s *Store) PutItem(ctx context.Context, item NewItem) (receivedAtMS int64, err error) {
	hash := sha256.Sum256(item.Item)
	err = s.immediate(ctx, func(conn *sql.Conn) error {
		var revoked sql.NullInt64
		err := conn.QueryRowContext(ctx, `SELECT revoked_at_ms FROM devices WHERE device_id = ? AND kind = 'browser'`,
			item.BrowserDeviceID).Scan(&revoked)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return ErrUnknownBrowser
		case err != nil:
			return fmt.Errorf("read sender: %w", err)
		case revoked.Valid:
			return ErrNotActiveBrowser
		}
		var storedHash, stored []byte
		err = conn.QueryRowContext(ctx, `SELECT item_sha256, item, received_at_ms FROM inbox_items WHERE item_id = ?`,
			item.ItemID).Scan(&storedHash, &stored, &receivedAtMS)
		switch {
		case err == nil:
			if !bytes.Equal(storedHash, hash[:]) || !bytes.Equal(stored, item.Item) {
				return ErrItemConflict
			}

			return nil
		case !errors.Is(err, sql.ErrNoRows):
			return fmt.Errorf("read item: %w", err)
		}
		var mine, total int
		if err := conn.QueryRowContext(ctx, `SELECT
			(SELECT COUNT(*) FROM inbox_items WHERE browser_device_id = ?), (SELECT COUNT(*) FROM inbox_items)`,
			item.BrowserDeviceID).Scan(&mine, &total); err != nil {
			return fmt.Errorf("count items: %w", err)
		}
		if mine >= MaxItemsPerBrowser || total >= MaxItemsTotal {
			return ErrInboxFull
		}
		receivedAtMS = s.nowMS()
		if _, err := conn.ExecContext(ctx, `INSERT INTO inbox_items (item_id, browser_device_id, item, item_sha256, received_at_ms)
			VALUES (?, ?, ?, ?, ?)`, item.ItemID, item.BrowserDeviceID, item.Item, hash[:], receivedAtMS); err != nil {
			return fmt.Errorf("store item: %w", err)
		}

		return nil
	})
	if err != nil {
		return 0, err
	}

	return receivedAtMS, nil
}

// ItemInfo is a waiting item without its bytes, as GET /v1/inbox/mine lists it.
type ItemInfo struct {
	ItemID       string
	ReceivedAtMS int64
}

// StoredItem is a waiting item with its bytes, as GET /v1/inbox lists it.
type StoredItem struct {
	ItemInfo
	Item []byte
}

// ItemsFor lists one browser's waiting items, oldest first (by seq). It reads no item bytes.
func (s *Store) ItemsFor(ctx context.Context, browserDeviceID string) ([]ItemInfo, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT item_id, received_at_ms FROM inbox_items
		WHERE browser_device_id = ? ORDER BY seq`, browserDeviceID)
	if err != nil {
		return nil, fmt.Errorf("list items: %w", err)
	}
	defer func() { _ = rows.Close() }()
	items := []ItemInfo{}
	for rows.Next() {
		var info ItemInfo
		if err := rows.Scan(&info.ItemID, &info.ReceivedAtMS); err != nil {
			return nil, fmt.Errorf("list items: %w", err)
		}
		items = append(items, info)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list items: %w", err)
	}

	return items, nil
}

// AllItems lists every waiting item with its bytes, oldest first (by seq). At most
// MaxItemsTotal items of at most 10,336 bytes each: about 2.6 MB.
func (s *Store) AllItems(ctx context.Context) ([]StoredItem, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT item_id, received_at_ms, item FROM inbox_items ORDER BY seq`)
	if err != nil {
		return nil, fmt.Errorf("list items: %w", err)
	}
	defer func() { _ = rows.Close() }()
	items := []StoredItem{}
	for rows.Next() {
		var item StoredItem
		if err := rows.Scan(&item.ItemID, &item.ReceivedAtMS, &item.Item); err != nil {
			return nil, fmt.Errorf("list items: %w", err)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list items: %w", err)
	}

	return items, nil
}

// DeleteOwnItem deletes the browser's own waiting item and the file body this browser stored under
// its ID, in one transaction. It is ErrNoItem when there is no such item from this browser, another
// browser's item included (spec/api.md, DELETE /v1/inbox/{id}); this browser's body without an item
// is deleted all the same.
func (s *Store) DeleteOwnItem(ctx context.Context, browserDeviceID, itemID string) error {
	var deletedItem bool
	err := s.immediate(ctx, func(conn *sql.Conn) error {
		result, err := conn.ExecContext(ctx, `DELETE FROM inbox_items WHERE item_id = ? AND browser_device_id = ?`,
			itemID, browserDeviceID)
		if err != nil {
			return fmt.Errorf("delete item: %w", err)
		}
		n, err := result.RowsAffected()
		if err != nil {
			return fmt.Errorf("delete item: %w", err)
		}
		deletedItem = n > 0
		if _, err := conn.ExecContext(ctx, `DELETE FROM inbox_files WHERE item_id = ? AND browser_device_id = ?`,
			itemID, browserDeviceID); err != nil {
			return fmt.Errorf("delete file body: %w", err)
		}

		return nil
	})
	if err != nil {
		return err
	}
	if !deletedItem {
		return ErrNoItem
	}

	return nil
}

// AckItem deletes a waiting item and its file body in one transaction. An ID that is not stored
// succeeds too, so the phone can acknowledge again after a crash (spec/api.md, POST
// /v1/inbox/{id}/ack).
func (s *Store) AckItem(ctx context.Context, itemID string) error {
	return s.immediate(ctx, func(conn *sql.Conn) error {
		for _, statement := range []string{`DELETE FROM inbox_items WHERE item_id = ?`, `DELETE FROM inbox_files WHERE item_id = ?`} {
			if _, err := conn.ExecContext(ctx, statement, itemID); err != nil {
				return fmt.Errorf("acknowledge item: %w", err)
			}
		}

		return nil
	})
}
