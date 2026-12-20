package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite" // the tests edit the database file directly
)

func openRaw(t *testing.T, dir string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, FileName)+"?_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })

	return db
}

func userVersion(t *testing.T, db *sql.DB) int {
	t.Helper()
	var version int
	if err := db.QueryRowContext(t.Context(), `PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}

	return version
}

// A database written by v0.1.0 (migration 1 only) migrates to the inbox schema and keeps every row.
func TestMigratingAPhase1DatabaseKeepsEveryRow(t *testing.T) {
	dir := t.TempDir()
	db := openRaw(t, dir)
	for _, statement := range []string{
		migrations[0], `PRAGMA user_version = 1`,
		`INSERT INTO installation VALUES (1, 'claimed', 'abc', NULL, 'host.example', 10, 20)`,
		`INSERT INTO devices VALUES ('p', 'phone', 'iPhone', x'01', x'02', x'0a', 1, NULL, NULL)`,
		`INSERT INTO devices VALUES ('b', 'browser', 'Safari on Mac', x'03', x'04', x'0b', 2, 7, NULL)`,
		`INSERT INTO devices VALUES ('r', 'browser', 'Chrome on iPad', x'05', x'06', x'0c', 3, NULL, 9)`,
		`INSERT INTO snapshots VALUES ('latest', 4, x'aabb', 11), ('previous', 3, x'cc', 12)`,
	} {
		if _, err := db.ExecContext(t.Context(), statement); err != nil {
			t.Fatal(err)
		}
	}
	if userVersion(t, db) != 1 {
		t.Fatal("the fixture is not at version 1")
	}
	s, err := Open(t.Context(), dir, func() time.Time { return time.UnixMilli(5) })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if v := userVersion(t, db); v != len(migrations) || v != 3 {
		t.Errorf("user_version = %d", v)
	}
	counts := map[string]int{"installation": 1, "devices": 3, "snapshots": 2, "inbox_items": 0, "inbox_files": 0}
	for table, want := range counts {
		var got int
		if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM `+table).Scan(&got); err != nil || got != want {
			t.Errorf("%s has %d rows, %v; want %d", table, got, err, want)
		}
	}
	installation, err := s.Installation(t.Context())
	if err != nil || installation.State != StateClaimed || installation.InstallationID != "abc" || installation.PublicHost != "host.example" {
		t.Errorf("installation = %+v, %v", installation, err)
	}
	var revoked int64
	if err := db.QueryRowContext(t.Context(), `SELECT revoked_at_ms FROM devices WHERE device_id = 'r'`).Scan(&revoked); err != nil || revoked != 9 {
		t.Errorf("revoked row: %d, %v", revoked, err)
	}
}

func TestRunningTheMigrationsTwiceChangesNothing(t *testing.T) {
	dir := t.TempDir()
	first, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = first.Close() }()
	db := openRaw(t, dir)
	schema := func() string {
		var out string
		rows, err := db.QueryContext(t.Context(), `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name`)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var text string
			if err := rows.Scan(&text); err != nil {
				t.Fatal(err)
			}
			out += text + "\n"
		}

		return out
	}
	before := schema()
	if err := first.migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	second, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = second.Close() }()
	if schema() != before || userVersion(t, db) != len(migrations) {
		t.Error("the migrations ran again")
	}
}

// v0.1.0 knows one migration. Its migration list must refuse the database this build writes, which
// is the reason going back from v0.2.0 needs `lnweb reset`.
func TestVersion010RefusesTheNewDatabase(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if err := s.migrateWith(t.Context(), migrations[:1]); !errors.Is(err, ErrFutureSchema) {
		t.Fatalf("v0.1.0's migration list: %v, want ErrFutureSchema", err)
	}
	if err := s.migrateWith(t.Context(), migrations); err != nil {
		t.Errorf("this build's list: %v", err)
	}
}

// A database written by v0.2.0 or v0.3.0 (migrations 1 and 2) migrates to the file schema and keeps
// every row, its waiting items included.
func TestMigratingAPhase2DatabaseKeepsEveryRow(t *testing.T) {
	dir := t.TempDir()
	db := openRaw(t, dir)
	for _, statement := range []string{
		migrations[0], migrations[1], `PRAGMA user_version = 2`,
		`INSERT INTO installation VALUES (1, 'claimed', 'abc', NULL, 'host.example', 10, 20)`,
		`INSERT INTO devices VALUES ('p', 'phone', 'iPhone', x'01', x'02', x'0a', 1, NULL, NULL)`,
		`INSERT INTO devices VALUES ('b', 'browser', 'Safari on Mac', x'03', x'04', x'0b', 2, 7, NULL)`,
		`INSERT INTO snapshots VALUES ('latest', 4, x'aabb', 11)`,
		`INSERT INTO inbox_items (item_id, browser_device_id, item, item_sha256, received_at_ms) VALUES
		  ('00000000-0000-4000-8000-000000000001', 'b', x'0102', x'aa', 30),
		  ('00000000-0000-4000-8000-000000000002', 'b', x'0304', x'bb', 31)`,
	} {
		if _, err := db.ExecContext(t.Context(), statement); err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(t.Context(), dir, func() time.Time { return time.UnixMilli(5) })
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if v := userVersion(t, db); v != 3 {
		t.Errorf("user_version = %d", v)
	}
	for table, want := range map[string]int{"installation": 1, "devices": 2, "snapshots": 1, "inbox_items": 2, "inbox_files": 0} {
		var got int
		if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM `+table).Scan(&got); err != nil || got != want {
			t.Errorf("%s has %d rows, %v; want %d", table, got, err, want)
		}
	}
	items, err := s.ItemsFor(t.Context(), "b")
	if err != nil || len(items) != 2 || items[0].ReceivedAtMS != 30 || items[1].ItemID != "00000000-0000-4000-8000-000000000002" {
		t.Errorf("items after the migration: %+v, %v", items, err)
	}
}

// v0.3.0 knows two migrations. Its list must refuse the database this build writes, which is why
// going back from v0.4.0 to v0.3.0 needs a new data directory and new pairings (E22).
func TestVersion030RefusesTheNewDatabase(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(t.Context(), dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	if err := s.migrateWith(t.Context(), migrations[:2]); !errors.Is(err, ErrFutureSchema) {
		t.Fatalf("v0.3.0's migration list: %v, want ErrFutureSchema", err)
	}
}
