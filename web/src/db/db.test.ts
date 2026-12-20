import { DbClient, DbError } from "./client";
import { describe, expect, it } from "../test/runner";

// One worker for the whole file. Each test starts with reset(), so order does not matter.
const created = performance.now();
const db = new DbClient();

const schema = [
  "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT",
  `CREATE TABLE child (
     id INTEGER PRIMARY KEY,
     parent_id INTEGER NOT NULL REFERENCES parent(id),
     amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
     note TEXT
   ) STRICT`,
];

async function fresh(): Promise<void> {
  await db.reset();
  await db.load(schema);
}

async function failure(promise: Promise<unknown>): Promise<DbError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DbError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a DbError, but the call succeeded");
}

async function count(table: string): Promise<number> {
  const result = await db.query(`SELECT count(*) FROM ${table}`);

  return Number(result.rows[0]?.[0]);
}

describe("sqlite worker", () => {
  it("starts, reports its version and records the init time", async () => {
    const result = await db.query("SELECT sqlite_version()");
    const elapsed = performance.now() - created;
    const version = result.rows[0]?.[0];
    expect(typeof version).toBe("string");
    // For the Go test and for the findings: version and worker start + init + open time.
    (globalThis as { __lnwebDbInit?: unknown }).__lnwebDbInit = { version, ms: Math.round(elapsed) };
  });

  it("enables foreign keys", async () => {
    await db.reset();
    expect((await db.query("PRAGMA foreign_keys")).rows).toEqual([[1]]);
  });

  it("loads rows and reads them back with positional and named params", async () => {
    await fresh();
    const changes = await db.load([
      "INSERT INTO parent (id, name) VALUES (1, 'Groceries'), (2, 'Rent')",
      "INSERT INTO child (id, parent_id, amount_minor, note) VALUES (10, 1, 1250, 'milk'), (11, 2, 90000, NULL)",
    ]);
    expect(changes).toBe(4);

    const positional = await db.query(
      "SELECT c.id, p.name, c.amount_minor, c.note FROM child c JOIN parent p ON p.id = c.parent_id WHERE c.amount_minor > ? ORDER BY c.id",
      [1000],
    );
    expect(positional.columns).toEqual(["id", "name", "amount_minor", "note"]);
    expect(positional.rows).toEqual([
      [10, "Groceries", 1250, "milk"],
      [11, "Rent", 90000, null],
    ]);

    const named = await db.queryObjects("SELECT id, note FROM child WHERE parent_id = $p AND amount_minor < :max", {
      $p: 1,
      ":max": 2000,
    });
    expect(named).toEqual([{ id: 10, note: "milk" }]);
  });

  it("reports a CHECK violation and rolls the whole batch back", async () => {
    await fresh();
    await db.load(["INSERT INTO parent (id, name) VALUES (1, 'a')"]);
    const error = await failure(
      db.load([
        "INSERT INTO parent (id, name) VALUES (2, 'b')",
        "INSERT INTO child (parent_id, amount_minor) VALUES (1, 5)",
        "INSERT INTO child (parent_id, amount_minor) VALUES (1, -1)",
      ]),
    );
    expect(error.code).toBe("SQLITE_CONSTRAINT_CHECK");
    expect(await count("parent")).toBe(1);
    expect(await count("child")).toBe(0);
    // The worker is not stuck in a transaction.
    expect(await db.load(["INSERT INTO parent (id, name) VALUES (3, 'c')"])).toBe(1);
  });

  it("reports a foreign key violation", async () => {
    await fresh();
    const error = await failure(db.load(["INSERT INTO child (parent_id, amount_minor) VALUES (99, 1)"]));
    expect(error.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
    expect(await count("child")).toBe(0);
  });

  it("reports a STRICT type violation", async () => {
    await fresh();
    const error = await failure(db.load(["INSERT INTO parent (id, name) VALUES ('not a number', 'x')"]));
    expect(error.message).toContain("datatype mismatch");
    expect(error.code).toBe("SQLITE_MISMATCH");
    expect(await count("parent")).toBe(0);
  });

  it("round-trips large integers exactly", async () => {
    await db.reset();
    await db.load(["CREATE TABLE big (n INTEGER NOT NULL) STRICT"]);
    const beyond = 2n ** 53n + 1n;
    const max = 2n ** 63n - 1n;
    await db.query("INSERT INTO big (n) VALUES (?), (?), (?), (?)", [beyond, max, 2 ** 53 - 1, -(2n ** 63n)]);
    const rows = (await db.query("SELECT n FROM big ORDER BY rowid")).rows;
    expect(rows).toEqual([[beyond], [max], [2 ** 53 - 1], [-(2n ** 63n)]]);
    expect(typeof rows[0]?.[0]).toBe("bigint");
    expect(typeof rows[2]?.[0]).toBe("number");
    const sum = await db.query("SELECT n + 1 FROM big WHERE n = ?", [beyond]);
    expect(sum.rows).toEqual([[beyond + 1n]]);
  });

  it("round-trips text, blobs, reals and null", async () => {
    await db.reset();
    await db.load(["CREATE TABLE mixed (t TEXT, b BLOB, r REAL, n INTEGER) STRICT"]);
    await db.query("INSERT INTO mixed VALUES (?, ?, ?, ?)", ["héllo ✓", new Uint8Array([0, 1, 255]), 1.5, null]);
    expect((await db.query("SELECT t, b, r, n FROM mixed")).rows).toEqual([
      ["héllo ✓", new Uint8Array([0, 1, 255]), 1.5, null],
    ]);
  });

  it("reset empties the database", async () => {
    await fresh();
    await db.load(["INSERT INTO parent (id, name) VALUES (1, 'a')"]);
    await db.reset();
    const error = await failure(db.query("SELECT * FROM parent"));
    expect(error.message).toContain("no such table");
    expect((await db.query("PRAGMA foreign_keys")).rows).toEqual([[1]]);
  });

  it("answers concurrent requests in order", async () => {
    await fresh();
    const insert = db.load(["INSERT INTO parent (id, name) VALUES (1, 'a')"]);
    const first = db.query("SELECT count(*) FROM parent");
    const second = db.load(["INSERT INTO parent (id, name) VALUES (2, 'b')"]);
    const third = db.query("SELECT count(*) FROM parent");
    const done = await Promise.all([insert, first, second, third]);
    expect(done[0]).toBe(1);
    expect(done[1]).toEqual({ columns: ["count(*)"], rows: [[1]] });
    expect(done[2]).toBe(1);
    expect(done[3]).toEqual({ columns: ["count(*)"], rows: [[2]] });
  });

  it("survives a syntax error", async () => {
    await db.reset();
    const error = await failure(db.query("SELEC 1"));
    expect(error.message).toContain("syntax error");
    expect(error.code).toBe("SQLITE_ERROR");
    expect((await db.query("SELECT 1")).rows).toEqual([[1]]);
  });

  it("answers malformed messages with an error response", async () => {
    // Bypass the typed client: talk to a second worker directly.
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    try {
      const reply = (message: unknown): Promise<unknown> =>
        new Promise((resolve) => {
          worker.addEventListener("message", (event: MessageEvent<unknown>) => resolve(event.data), { once: true });
          worker.postMessage(message);
        });
      expect(await reply("nonsense")).toEqual({ id: -1, ok: false, error: { message: "malformed message: not an object" } });
      expect(await reply({ id: 7, type: "explode" })).toEqual({
        id: 7,
        ok: false,
        error: { message: 'unknown request type "explode"' },
      });
      expect(await reply({ id: 8, type: "query", sql: 5 })).toEqual({
        id: 8,
        ok: false,
        error: { message: "malformed query: sql must be a string" },
      });
      expect(await reply({ id: 9, type: "query", sql: "SELECT 1" })).toEqual({
        id: 9,
        ok: true,
        type: "query",
        columns: ["1"],
        rows: [[1]],
      });
    } finally {
      worker.terminate();
    }
  });

  it("rejects calls after terminate", async () => {
    const other = new DbClient();
    await other.query("SELECT 1");
    other.terminate();
    await expect(other.query("SELECT 1")).rejects.toThrow("terminated");
  });
});

describe("batch load", () => {
  it("prepares once and binds each row, including large integers, null and blobs", async () => {
    await db.reset();
    await db.load(["CREATE TABLE wide (n INTEGER, t TEXT, b BLOB) STRICT"]);
    const big = 2n ** 62n;
    const changes = await db.load([
      {
        sql: "INSERT INTO wide (n, t, b) VALUES (?, ?, ?)",
        rows: [
          [1, "a", null],
          [big, null, new Uint8Array([7, 8])],
          [null, "c", null],
        ],
      },
    ]);
    expect(changes).toBe(3);
    expect((await db.query("SELECT n, t, b FROM wide ORDER BY rowid")).rows).toEqual([
      [1, "a", null],
      [big, null, new Uint8Array([7, 8])],
      [null, "c", null],
    ]);
  });

  it("mixes plain strings and row batches in order, in one transaction", async () => {
    await fresh();
    await db.load([
      "INSERT INTO parent (id, name) VALUES (1, 'a')",
      { sql: "INSERT INTO child (parent_id, amount_minor) VALUES (?, ?)", rows: [[1, 5], [1, 6]] },
      { sql: "INSERT INTO child (parent_id, amount_minor) VALUES (?, ?)", rows: [] },
    ]);
    expect(await count("child")).toBe(2);
  });

  it("reports the statement index and the row index of a CHECK failure and rolls everything back", async () => {
    await fresh();
    const error = await failure(
      db.load([
        "INSERT INTO parent (id, name) VALUES (1, 'a')",
        { sql: "INSERT INTO child (parent_id, amount_minor) VALUES (?, ?)", rows: [[1, 5], [1, 6], [1, -1], [1, 7]] },
      ]),
    );
    expect(error.code).toBe("SQLITE_CONSTRAINT_CHECK");
    expect(error.statementIndex).toBe(1);
    expect(error.rowIndex).toBe(2);
    expect(error.foreignKey).toBe(undefined);
    expect(await count("parent")).toBe(0);
    expect(await count("child")).toBe(0);
  });

  it("reports the statement index of a failing plain statement, without a row index", async () => {
    await fresh();
    const error = await failure(db.load(["INSERT INTO parent (id, name) VALUES (1, 'a')", "INSERT INTO nowhere VALUES (1)"]));
    expect(error.statementIndex).toBe(1);
    expect(error.rowIndex).toBe(undefined);
    expect(error.message).toContain("no such table");
  });

  it("reports a wrong parameter count and a STRICT type mismatch with their row", async () => {
    await fresh();
    const mismatch = await failure(
      db.load([{ sql: "INSERT INTO parent (id, name) VALUES (?, ?)", rows: [[1, "a"], ["x", "b"]] }]),
    );
    expect(mismatch.code).toBe("SQLITE_MISMATCH");
    expect(mismatch.rowIndex).toBe(1);
    const count2 = await failure(db.load([{ sql: "INSERT INTO parent (id, name) VALUES (?, ?)", rows: [[1]] }]));
    expect(count2.statementIndex).toBe(0);
    expect(count2.rowIndex).toBe(0);
    expect(await count("parent")).toBe(0);
  });

  it("rejects a malformed batch item", async () => {
    await fresh();
    const error = await failure(db.load([{ sql: "SELECT 1", rows: "no" } as never]));
    expect(error.message).toContain("malformed load");
  });
});

describe("deferred foreign keys", () => {
  it("lets a row reference a row inserted later in the same load", async () => {
    await db.reset();
    await db.load(["CREATE TABLE node (id INTEGER PRIMARY KEY, next_id INTEGER REFERENCES node(id)) STRICT"]);
    await db.load([{ sql: "INSERT INTO node (id, next_id) VALUES (?, ?)", rows: [[1, 2], [2, 3], [3, null]] }]);
    expect(await count("node")).toBe(3);
    expect((await db.query("PRAGMA foreign_keys")).rows).toEqual([[1]]);
  });

  it("reports the first dangling reference by table and rowid, and rolls back", async () => {
    await fresh();
    const error = await failure(
      db.load([
        "INSERT INTO parent (id, name) VALUES (1, 'a')",
        {
          sql: "INSERT INTO child (parent_id, amount_minor) VALUES (?, ?)",
          rows: [[1, 5], [1, 6], [99, 7], [98, 8]],
        },
      ]),
    );
    expect(error.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
    expect(error.foreignKey).toEqual({ table: "child", rowid: 3, parent: "parent" });
    expect(error.statementIndex).toBe(undefined);
    expect(await count("parent")).toBe(0);
    expect(await count("child")).toBe(0);
  });

  it("assigns rowids in insertion order from 1 in a table with a text primary key", async () => {
    // The loader turns a foreign_key_check rowid into a row index (rowid - 1), so this must hold.
    await db.reset();
    await db.load([
      "CREATE TABLE named (id TEXT PRIMARY KEY NOT NULL, parent TEXT REFERENCES named(id)) STRICT",
    ]);
    const ids = ["zulu", "alpha", "mike", "bravo"];
    await db.load([{ sql: "INSERT INTO named (id, parent) VALUES (?, ?)", rows: ids.map((id) => [id, null]) }]);
    const rows = (await db.query("SELECT rowid, id FROM named ORDER BY rowid")).rows;
    expect(rows).toEqual([[1, "zulu"], [2, "alpha"], [3, "mike"], [4, "bravo"]]);
    const error = await failure(
      db.load([{ sql: "INSERT INTO named (id, parent) VALUES (?, ?)", rows: [["x", "zulu"], ["y", "x"], ["z", "ghost"]] }]),
    );
    expect(error.foreignKey).toEqual({ table: "named", rowid: 7, parent: "named" });
  });

  it("leaves the connection usable and foreign keys immediate after a failed load", async () => {
    await fresh();
    await failure(db.load([{ sql: "INSERT INTO child (parent_id, amount_minor) VALUES (?, ?)", rows: [[5, 1]] }]));
    const error = await failure(db.query("INSERT INTO child (parent_id, amount_minor) VALUES (5, 1)"));
    expect(error.code).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  });
});
