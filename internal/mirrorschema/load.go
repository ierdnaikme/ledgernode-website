package mirrorschema

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"

	_ "modernc.org/sqlite" // the SQLite engine that checks the reference DDL's rules

	"github.com/ierdnaikme/ledgernode-website/internal/specenc"
	"github.com/ierdnaikme/ledgernode-website/spec"
)

func constraint(table string, row int, err error) error {
	return &specenc.Error{Code: CodeConstraint, Table: table, Row: row, Detail: err.Error()}
}

// Load puts the rows into a fresh in-memory SQLite database built from the reference DDL, with
// foreign keys on, and reports the first violation as mirror.constraint with the table and the
// zero-based row index. It follows Phase 0's algorithm: one transaction, deferred foreign keys,
// then PRAGMA foreign_key_check before COMMIT. The database is discarded; Load only proves the
// rows satisfy the DDL's CHECK, UNIQUE, NOT NULL, type and foreign key rules.
func Load(c *Content) error {
	ddl, err := spec.ReferenceDDL()
	if err != nil {
		return err
	}
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	ctx := context.Background()
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, "PRAGMA foreign_keys = ON"); err != nil {
		return err
	}
	var order []string
	for _, t := range ddl {
		if _, ok := c.Tables[t.Table]; !ok {
			continue
		}
		if _, err := db.ExecContext(ctx, t.SQL); err != nil {
			return fmt.Errorf("mirrorschema: reference DDL for %s: %w", t.Table, err)
		}
		order = append(order, t.Table)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, "PRAGMA defer_foreign_keys = ON"); err != nil {
		return err
	}
	for _, name := range order {
		if err := insertRows(ctx, tx, name, c.Tables[name]); err != nil {
			return err
		}
	}
	if err := foreignKeyCheck(ctx, tx, order); err != nil {
		return err
	}

	return tx.Commit()
}

func insertRows(ctx context.Context, tx *sql.Tx, name string, rows [][]any) error {
	t, _ := TableByName(name)
	marks := strings.TrimSuffix(strings.Repeat("?,", len(t.Columns)), ",")
	stmt, err := tx.PrepareContext(ctx, "INSERT INTO "+name+" VALUES ("+marks+")") //nolint:gosec // the table name comes from the frozen schema
	if err != nil {
		return err
	}
	defer func() { _ = stmt.Close() }()
	for i, row := range rows {
		if _, err := stmt.ExecContext(ctx, row...); err != nil {
			return constraint(name, i, err)
		}
	}

	return nil
}

// foreignKeyCheck turns the first violation, in table order and then rowid order, into an error.
// Tables are filled in order into empty tables, so rowid n is row n-1.
func foreignKeyCheck(ctx context.Context, tx *sql.Tx, order []string) error {
	rs, err := tx.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return err
	}
	defer func() { _ = rs.Close() }()
	type violation struct {
		rank  int
		rowid int64
		table string
	}
	var found []violation
	for rs.Next() {
		var table, parent string
		var rowid sql.NullInt64
		var fkid int64
		if err := rs.Scan(&table, &rowid, &parent, &fkid); err != nil {
			return err
		}
		rank := 0
		for i, n := range order {
			if n == table {
				rank = i
			}
		}
		found = append(found, violation{rank, rowid.Int64, table})
	}
	if err := rs.Err(); err != nil {
		return err
	}
	if len(found) == 0 {
		return nil
	}
	sort.Slice(found, func(i, j int) bool {
		if found[i].rank != found[j].rank {
			return found[i].rank < found[j].rank
		}

		return found[i].rowid < found[j].rowid
	})
	v := found[0]

	return constraint(v.table, int(v.rowid-1), errors.New("foreign key violation"))
}
