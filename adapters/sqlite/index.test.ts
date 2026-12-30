import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter, Change, Table } from "../../sdk/types.ts";
import { SQLiteAdapter } from "./index.ts";
import { decodeKey, decodeRow, encodeKey, encodeRow } from "./codec.ts";

const tempDirs: string[] = [];

function createTempDb(initSql?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "folio-sqlite-adapter-"));
  tempDirs.push(dir);
  const path = join(dir, "test.db");
  const db = new Database(path, { safeIntegers: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    if (initSql) {
      db.run(initSql);
    }
  } finally {
    db.close();
  }
  return { dir, path };
}

function withRawDb<T>(path: string, fn: (db: Database) => T): T {
  const db = new Database(path, { safeIntegers: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    return fn(db);
  } finally {
    db.close();
  }
}

function diffScan(
  before: Record<string, string>,
  after: Record<string, string>,
): Change[] {
  const changes: Change[] = [];
  for (const [k, v] of Object.entries(after)) {
    if (before[k] !== v) {
      changes.push({ key: k, value: v });
    }
  }
  for (const k of Object.keys(before)) {
    if (!(k in after)) {
      changes.push({ key: k, value: null });
    }
  }
  return changes;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLiteAdapter contract & allowlist security", () => {
  test("implements Adapter interface and persists changes across reopen", () => {
    const { path } = createTempDb(`
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        count INTEGER NOT NULL
      );
    `);

    const tables: Table[] = [{ name: "items", keys: ["id"], columns: ["id", "title", "count"] }];
    const adapter: Adapter = new SQLiteAdapter(path, tables);
    expect(adapter.scan()).toEqual({});

    const key = encodeKey("items", ["a1"]);
    const val = encodeRow("items", ["count", "id", "title"], [7n, "a1", "Alpha"]);
    adapter.apply([{ key, value: val }]);
    expect(adapter.scan()).toEqual({ [key]: val });
    adapter.close?.();

    const reopened = new SQLiteAdapter(path, tables);
    try {
      expect(reopened.scan()).toEqual({ [key]: val });
    } finally {
      reopened.close();
    }
  });

  test("constructor rejects nonexistent file, invalid schemas, sqlite_* tables, duplicates, and generated columns", () => {
    const missingDir = mkdtempSync(join(tmpdir(), "folio-sqlite-missing-"));
    tempDirs.push(missingDir);
    expect(() => new SQLiteAdapter(join(missingDir, "does-not-exist.db"), [])).toThrow();
    expect(() => new SQLiteAdapter("", [])).toThrow();
    expect(() => new SQLiteAdapter("bad\0path.db", [])).toThrow();

    const { path } = createTempDb(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        upper_name TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL,
        name_len INT GENERATED ALWAYS AS (length(name)) STORED
      );
      CREATE VIEW user_view AS SELECT id, name FROM users;
    `);

    // Missing table or view (not a base table)
    expect(() => new SQLiteAdapter(path, [{ name: "missing", keys: ["id"], columns: ["id"] }])).toThrow();
    expect(() => new SQLiteAdapter(path, [{ name: "user_view", keys: ["id"], columns: ["id"] }])).toThrow();

    // SQLite internal table rejected
    expect(() =>
      new SQLiteAdapter(path, [{ name: "sqlite_master", keys: ["name"], columns: ["name"] }]),
    ).toThrow();

    // Duplicate table (exact and case-insensitive)
    expect(() =>
      new SQLiteAdapter(path, [
        { name: "users", keys: ["id"], columns: ["id"] },
        { name: "users", keys: ["id"], columns: ["id"] },
      ]),
    ).toThrow();
    expect(() =>
      new SQLiteAdapter(path, [
        { name: "users", keys: ["id"], columns: ["id"] },
        { name: "USERS", keys: ["id"], columns: ["id"] },
      ]),
    ).toThrow();

    // Missing keys, empty columns, key not in columns, duplicate keys/columns
    expect(() => new SQLiteAdapter(path, [{ name: "users", keys: [], columns: ["id"] }])).toThrow();
    expect(() => new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: [] }])).toThrow();
    expect(() => new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["name"] }])).toThrow();
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id", "id"], columns: ["id", "name"] }]),
    ).toThrow();
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["id", "name", "name"] }]),
    ).toThrow();

    // Nonexistent column or wrong case
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["id", "ghost"] }]),
    ).toThrow();
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["id", "NAME"] }]),
    ).toThrow();

    // Generated columns (VIRTUAL and STORED) rejected
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["id", "upper_name"] }]),
    ).toThrow();
    expect(() =>
      new SQLiteAdapter(path, [{ name: "users", keys: ["id"], columns: ["id", "name_len"] }]),
    ).toThrow();
  });

  test("never reads or erases unlisted tables or unselected local columns", () => {
    const { path } = createTempDb(`
      CREATE TABLE secrets (
        k TEXT PRIMARY KEY,
        token TEXT NOT NULL
      );
      INSERT INTO secrets VALUES ('api', 'super-secret-token');

      CREATE TABLE docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        local_draft_path TEXT DEFAULT '/tmp/default',
        local_dirty INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO docs (doc_key, title, local_draft_path, local_dirty)
      VALUES ('d1', 'Original', '/Users/me/draft1.md', 1);
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "docs", keys: ["doc_key"], columns: ["doc_key", "title"] },
    ]);

    try {
      const initial = adapter.scan();
      expect(Object.keys(initial)).toEqual([encodeKey("docs", ["d1"])]);
      expect(JSON.stringify(initial)).not.toContain("super-secret-token");
      expect(JSON.stringify(initial)).not.toContain("draft1.md");

      // Update existing row and insert a new row
      const k1 = encodeKey("docs", ["d1"]);
      const k2 = encodeKey("docs", ["d2"]);
      adapter.apply([
        { key: k1, value: encodeRow("docs", ["doc_key", "title"], ["d1", "Updated"]) },
        { key: k2, value: encodeRow("docs", ["doc_key", "title"], ["d2", "Second"]) },
      ]);

      // Attempt to touch unlisted table must fail and leave DB unchanged
      const badSecretKey = encodeKey("secrets", ["api"]);
      expect(() => adapter.apply([{ key: badSecretKey, value: null }])).toThrow(/allowlist/);
      expect(() =>
        adapter.apply([
          {
            key: badSecretKey,
            value: encodeRow("secrets", ["k", "token"], ["api", "hacked"]),
          },
        ]),
      ).toThrow(/allowlist/);
    } finally {
      adapter.close();
    }

    withRawDb(path, (db) => {
      // Unlisted table intact
      expect(db.query("SELECT k, token FROM secrets").all()).toEqual([
        { k: "api", token: "super-secret-token" },
      ]);
      // Existing row kept its surrogate id and local unselected columns
      const d1 = db
        .query("SELECT id, doc_key, title, local_draft_path, local_dirty FROM docs WHERE doc_key = 'd1'")
        .get();
      expect(d1).toEqual({
        id: 1n,
        doc_key: "d1",
        title: "Updated",
        local_draft_path: "/Users/me/draft1.md",
        local_dirty: 1n,
      });
      // New row got table defaults for unselected columns
      const d2 = db
        .query("SELECT doc_key, title, local_draft_path, local_dirty FROM docs WHERE doc_key = 'd2'")
        .get();
      expect(d2).toEqual({
        doc_key: "d2",
        title: "Second",
        local_draft_path: "/tmp/default",
        local_dirty: 0n,
      });
    });
  });

  test("safely handles special identifiers, SQL injection payloads, and prototype-polluting names", () => {
    const weirdTable = `weird "table"; DROP TABLE safe;--`;
    const { path } = createTempDb(`
      CREATE TABLE safe (id TEXT PRIMARY KEY, val TEXT);
      INSERT INTO safe VALUES ('s1', 'untouched');

      CREATE TABLE "weird ""table""; DROP TABLE safe;--" (
        "__proto__" TEXT PRIMARY KEY,
        "constructor" TEXT,
        "toString" INTEGER,
        "col ""with"" quotes; --" BLOB
      );
    `);

    const tables: Table[] = [
      {
        name: weirdTable,
        keys: ["__proto__"],
        columns: ["__proto__", "constructor", "toString", `col "with" quotes; --`],
      },
    ];

    const a = new SQLiteAdapter(path, tables);
    try {
      const k = encodeKey(weirdTable, [`'; DROP TABLE safe; --`]);
      const v = encodeRow(
        weirdTable,
        ["__proto__", `col "with" quotes; --`, "constructor", "toString"],
        [`'; DROP TABLE safe; --`, new Uint8Array([0, 255]), "prototype-safe", 42n],
      );
      a.apply([{ key: k, value: v }]);
      const scanned = a.scan();
      expect(scanned).toEqual({ [k]: v });
      expect(Object.getPrototypeOf(scanned)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    } finally {
      a.close();
    }

    withRawDb(path, (db) => {
      expect(db.query("SELECT id, val FROM safe").all()).toEqual([{ id: "s1", val: "untouched" }]);
    });
  });

  test("rejects malformed, non-canonical, mismatched, or tampered changes before mutating DB", () => {
    const { path } = createTempDb(`
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
      INSERT INTO kv VALUES ('keep', 'original');
    `);

    const adapter = new SQLiteAdapter(path, [{ name: "kv", keys: ["k"], columns: ["k", "v"] }]);
    try {
      const validKey = encodeKey("kv", ["new"]);
      const validVal = encodeRow("kv", ["k", "v"], ["new", "val"]);
      const keepKey = encodeKey("kv", ["keep"]);

      const invalidBatches: Change[][] = [
        // Bad JSON / empty / wrong version / non-canonical whitespace
        [{ key: "", value: null }],
        [{ key: "not-json", value: null }],
        [{ key: `[2,"kv",[["t","keep"]]]`, value: null }],
        [{ key: `[1, "kv", [["t","keep"]]]`, value: null }],
        // Wrong key arity
        [{ key: encodeKey("kv", ["a", "b"]), value: null }],
        // Table mismatch between key and row
        [{ key: validKey, value: encodeRow("other", ["k", "v"], ["new", "val"]) }],
        // Key column value mismatch between key and row
        [{ key: validKey, value: encodeRow("kv", ["k", "v"], ["different", "val"]) }],
        // Extra or missing column
        [{ key: validKey, value: encodeRow("kv", ["k"], ["new"]) }],
        [{ key: validKey, value: encodeRow("kv", ["k", "v", "extra"], ["new", "val", "x"]) }],
        // Unsorted columns in raw JSON
        [{ key: validKey, value: `[1,"kv",[["v",["t","val"]],["k",["t","new"]]]]` }],
        // Non-canonical numbers / int64 overflow / bad base64
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["i","01"]]]]` }],
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["i","9223372036854775808"]]]]` }],
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["r","-0"]]]]` }],
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["r","1.0"]]]]` }],
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["r","NaN"]]]]` }],
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["b","AB=="]]]]` }], // non-zero padding bits
        [{ key: validKey, value: `[1,"kv",[["k",["t","new"]],["v",["x","unknown"]]]]` }],
        // Valid change followed by invalid change in same batch -> must not apply first change
        [
          { key: validKey, value: validVal },
          { key: keepKey, value: "corrupt-row" },
        ],
        // Invalid earlier change superseded by valid change for same key -> still rejected!
        [
          { key: keepKey, value: "corrupt-row" },
          { key: keepKey, value: encodeRow("kv", ["k", "v"], ["keep", "updated"]) },
        ],
      ];

      for (const batch of invalidBatches) {
        expect(() => adapter.apply(batch)).toThrow();
      }

      // Database state completely untouched
      expect(adapter.scan()).toEqual({
        [keepKey]: encodeRow("kv", ["k", "v"], ["keep", "original"]),
      });
    } finally {
      adapter.close();
    }
  });
});

describe("SQLiteAdapter deterministic lossless encoding", () => {
  test("losslessly roundtrips all 5 SQLite storage classes and edge values across replicas", () => {
    const ddl = `
      CREATE TABLE poly (
        id INTEGER PRIMARY KEY,
        v BLOB
      );
    `;
    const dbA = createTempDb(ddl);
    const dbB = createTempDb(ddl);

    const testCases: Array<{ id: bigint; sqlExpr: string; bind: unknown[]; expectedType: string }> = [
      { id: 1n, sqlExpr: "?", bind: [null], expectedType: "null" },
      { id: 2n, sqlExpr: "?", bind: [0n], expectedType: "integer" },
      { id: 3n, sqlExpr: "?", bind: [1n], expectedType: "integer" },
      { id: 4n, sqlExpr: "?", bind: [-1n], expectedType: "integer" },
      { id: 5n, sqlExpr: "?", bind: [9007199254740993n], expectedType: "integer" }, // > MAX_SAFE_INTEGER
      { id: 6n, sqlExpr: "?", bind: [9223372036854775807n], expectedType: "integer" }, // INT64_MAX
      { id: 7n, sqlExpr: "?", bind: [-9223372036854775808n], expectedType: "integer" }, // INT64_MIN
      { id: 8n, sqlExpr: "CAST(? AS REAL)", bind: [0], expectedType: "real" },
      { id: 9n, sqlExpr: "CAST(? AS REAL)", bind: [1], expectedType: "real" }, // integer-valued REAL!
      { id: 10n, sqlExpr: "CAST(? AS REAL)", bind: [-1], expectedType: "real" },
      { id: 11n, sqlExpr: "CAST(? AS REAL)", bind: [1.5], expectedType: "real" },
      { id: 12n, sqlExpr: "CAST(? AS REAL)", bind: [Math.PI], expectedType: "real" },
      { id: 13n, sqlExpr: "CAST(? AS REAL)", bind: [Number.MIN_VALUE], expectedType: "real" },
      { id: 14n, sqlExpr: "CAST(? AS REAL)", bind: [Number.MAX_VALUE], expectedType: "real" },
      { id: 15n, sqlExpr: "CAST(? AS REAL)", bind: [Infinity], expectedType: "real" },
      { id: 16n, sqlExpr: "CAST(? AS REAL)", bind: [-Infinity], expectedType: "real" },
      { id: 17n, sqlExpr: "?", bind: [""], expectedType: "text" },
      { id: 18n, sqlExpr: "?", bind: ["1"], expectedType: "text" },
      { id: 19n, sqlExpr: "?", bind: ["hello\u0000world\n\t\"'\\🎉中文"], expectedType: "text" },
      { id: 20n, sqlExpr: "?", bind: [new Uint8Array(0)], expectedType: "blob" },
      { id: 21n, sqlExpr: "?", bind: [new Uint8Array([0, 1, 127, 128, 254, 255])], expectedType: "blob" },
      { id: 22n, sqlExpr: "?", bind: [new Uint8Array([0x31])], expectedType: "blob" }, // BLOB("1")
    ];

    withRawDb(dbA.path, (db) => {
      for (const tc of testCases) {
        db.query(`INSERT INTO poly (id, v) VALUES (?, ${tc.sqlExpr})`).run(tc.id, ...(tc.bind as never[]));
      }
    });

    const tables: Table[] = [{ name: "poly", keys: ["id"], columns: ["v", "id"] }];
    const a = new SQLiteAdapter(dbA.path, tables);
    const b = new SQLiteAdapter(dbB.path, tables);

    try {
      const snapA = a.scan();
      expect(Object.keys(snapA).length).toBe(testCases.length);

      // Apply to replica B
      b.apply(Object.entries(snapA).map(([key, value]) => ({ key, value })));
      const snapB = b.scan();

      // Exact canonical equality
      expect(snapB).toEqual(snapA);
      expect(Object.keys(snapB)).toEqual(Object.keys(snapA));

      // Verify SQLite storage classes in B match every single case (1 vs 1.0 vs "1" vs BLOB("1"))
      withRawDb(dbB.path, (db) => {
        const rows = db.query("SELECT id, v, typeof(v) AS t FROM poly ORDER BY id").all() as Array<{
          id: bigint;
          v: unknown;
          t: string;
        }>;
        for (let i = 0; i < testCases.length; i++) {
          expect(rows[i].id).toBe(testCases[i].id);
          expect(rows[i].t).toBe(testCases[i].expectedType);
          const expectedVal = testCases[i].bind[0];
          if (expectedVal instanceof Uint8Array) {
            expect(Array.from(rows[i].v as Uint8Array)).toEqual(Array.from(expectedVal));
          } else {
            expect(rows[i].v).toBe(expectedVal);
          }
        }
      });

      // Verify updating a dynamically-typed key distinguishes 1 (int) vs 1.0 (real) vs "1" (text)
      const dynDdl = `CREATE TABLE dyn_key (k BLOB, label TEXT);`;
      const dynDb = createTempDb(dynDdl);
      withRawDb(dynDb.path, (db) => {
        db.query("INSERT INTO dyn_key VALUES (?, ?)").run(1n, "int-one");
        db.query("INSERT INTO dyn_key VALUES (CAST(? AS REAL), ?)").run(1, "real-one");
        db.query("INSERT INTO dyn_key VALUES (?, ?)").run("1", "text-one");
        db.query("INSERT INTO dyn_key VALUES (?, ?)").run(new Uint8Array([0x31]), "blob-one");
      });
      const dynAdapter = new SQLiteAdapter(dynDb.path, [
        { name: "dyn_key", keys: ["k"], columns: ["k", "label"] },
      ]);
      try {
        const dynSnap = dynAdapter.scan();
        expect(Object.keys(dynSnap).length).toBe(4);
        const kReal = encodeKey("dyn_key", [1.0]);
        dynAdapter.apply([
          { key: kReal, value: encodeRow("dyn_key", ["k", "label"], [1.0, "real-one-updated"]) },
        ]);
        const after = dynAdapter.scan();
        expect(decodeRow(after[encodeKey("dyn_key", [1n])]).values).toEqual([1n, "int-one"]);
        expect(decodeRow(after[kReal]).values).toEqual([1, "real-one-updated"]);
        expect(decodeRow(after[encodeKey("dyn_key", ["1"])]).values).toEqual(["1", "text-one"]);
        expect(decodeRow(after[encodeKey("dyn_key", [new Uint8Array([0x31])])]).values).toEqual([
          new Uint8Array([0x31]),
          "blob-one",
        ]);
      } finally {
        dynAdapter.close();
      }
    } finally {
      a.close();
      b.close();
    }
  });

  test("scan output is deterministic regardless of insertion order, table declaration order, or column declaration order", () => {
    const ddl = `
      CREATE TABLE b_tbl (k TEXT PRIMARY KEY, z TEXT, a INTEGER);
      CREATE TABLE a_tbl (k TEXT PRIMARY KEY, y TEXT, x INTEGER);
    `;
    const db1 = createTempDb(ddl);
    const db2 = createTempDb(ddl);

    withRawDb(db1.path, (db) => {
      db.run("INSERT INTO b_tbl VALUES ('k2', 'v2', 2), ('k1', 'v1', 1)");
      db.run("INSERT INTO a_tbl VALUES ('m2', 'w2', 20), ('m1', 'w1', 10)");
    });
    withRawDb(db2.path, (db) => {
      db.run("INSERT INTO a_tbl VALUES ('m1', 'w1', 10), ('m2', 'w2', 20)");
      db.run("INSERT INTO b_tbl VALUES ('k1', 'v1', 1), ('k2', 'v2', 2)");
    });

    const adapter1 = new SQLiteAdapter(db1.path, [
      { name: "b_tbl", keys: ["k"], columns: ["z", "k", "a"] },
      { name: "a_tbl", keys: ["k"], columns: ["y", "x", "k"] },
    ]);
    const adapter2 = new SQLiteAdapter(db2.path, [
      { name: "a_tbl", keys: ["k"], columns: ["k", "x", "y"] },
      { name: "b_tbl", keys: ["k"], columns: ["a", "k", "z"] },
    ]);

    try {
      const s1 = adapter1.scan();
      const s2 = adapter2.scan();
      expect(JSON.stringify(s1)).toBe(JSON.stringify(s2));
      expect(Object.keys(s1)).toEqual(Object.keys(s2));
    } finally {
      adapter1.close();
      adapter2.close();
    }
  });

  test("supports STRICT tables and WITHOUT ROWID tables", () => {
    const { path } = createTempDb(`
      CREATE TABLE strict_items (
        id TEXT PRIMARY KEY,
        qty INT NOT NULL,
        price REAL NOT NULL,
        raw BLOB,
        extra ANY
      ) STRICT;

      CREATE TABLE kv_compact (
        ns TEXT NOT NULL,
        k TEXT NOT NULL,
        v TEXT,
        PRIMARY KEY (ns, k)
      ) WITHOUT ROWID;
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "strict_items", keys: ["id"], columns: ["id", "qty", "price", "raw", "extra"] },
      { name: "kv_compact", keys: ["ns", "k"], columns: ["ns", "k", "v"] },
    ]);

    try {
      const sk = encodeKey("strict_items", ["sku-1"]);
      const sv = encodeRow(
        "strict_items",
        ["extra", "id", "price", "qty", "raw"],
        [1234567890123456789n, "sku-1", 10.0, 5n, new Uint8Array([9, 8, 7])],
      );
      const ck = encodeKey("kv_compact", ["app", "theme"]);
      const cv = encodeRow("kv_compact", ["k", "ns", "v"], ["theme", "app", "dark"]);

      adapter.apply([
        { key: sk, value: sv },
        { key: ck, value: cv },
      ]);
      expect(adapter.scan()).toEqual({ [ck]: cv, [sk]: sv });
    } finally {
      adapter.close();
    }
  });
});

describe("SQLiteAdapter foreign keys, transactions, and natural keys", () => {
  test("handles out-of-order multi-level FK inserts, deletes, self-ref cycles, and mutual cycles atomically", () => {
    const { path } = createTempDb(`
      CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL REFERENCES orgs(id),
        title TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        parent_task_id TEXT REFERENCES tasks(id),
        summary TEXT NOT NULL
      );
      CREATE TABLE alpha (id TEXT PRIMARY KEY, beta_id TEXT REFERENCES beta(id));
      CREATE TABLE beta (id TEXT PRIMARY KEY, alpha_id TEXT REFERENCES alpha(id));
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "tasks", keys: ["id"], columns: ["id", "project_id", "parent_task_id", "summary"] },
      { name: "projects", keys: ["id"], columns: ["id", "org_id", "title"] },
      { name: "orgs", keys: ["id"], columns: ["id", "name"] },
      { name: "alpha", keys: ["id"], columns: ["id", "beta_id"] },
      { name: "beta", keys: ["id"], columns: ["id", "alpha_id"] },
    ]);

    try {
      // Child before parent before grandparent, plus self-referential and mutual cycles
      adapter.apply([
        {
          key: encodeKey("tasks", ["t2"]),
          value: encodeRow("tasks", ["id", "parent_task_id", "project_id", "summary"], ["t2", "t1", "p1", "Subtask"]),
        },
        {
          key: encodeKey("tasks", ["t1"]),
          value: encodeRow("tasks", ["id", "parent_task_id", "project_id", "summary"], ["t1", "t2", "p1", "Root cycle"]),
        },
        {
          key: encodeKey("projects", ["p1"]),
          value: encodeRow("projects", ["id", "org_id", "title"], ["p1", "o1", "Folio"]),
        },
        {
          key: encodeKey("orgs", ["o1"]),
          value: encodeRow("orgs", ["id", "name"], ["o1", "Acme"]),
        },
        {
          key: encodeKey("alpha", ["a1"]),
          value: encodeRow("alpha", ["beta_id", "id"], ["b1", "a1"]),
        },
        {
          key: encodeKey("beta", ["b1"]),
          value: encodeRow("beta", ["alpha_id", "id"], ["a1", "b1"]),
        },
      ]);

      expect(Object.keys(adapter.scan()).length).toBe(6);

      // Delete parent BEFORE child in input array -> still succeeds cleanly
      adapter.apply([
        { key: encodeKey("orgs", ["o1"]), value: null },
        { key: encodeKey("projects", ["p1"]), value: null },
        { key: encodeKey("tasks", ["t1"]), value: null },
        { key: encodeKey("tasks", ["t2"]), value: null },
        { key: encodeKey("alpha", ["a1"]), value: null },
        { key: encodeKey("beta", ["b1"]), value: null },
      ]);

      expect(adapter.scan()).toEqual({});
    } finally {
      adapter.close();
    }
  });

  test("preserves child unselected columns when reparenting under ON DELETE CASCADE while deleting old parent", () => {
    const { path } = createTempDb(`
      CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        note_uid TEXT NOT NULL UNIQUE,
        folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        local_cursor_pos INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO folders VALUES ('f_old', 'Old Folder');
      INSERT INTO notes (note_uid, folder_id, body, local_cursor_pos)
      VALUES ('n1', 'f_old', 'Hello', 128);
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "folders", keys: ["id"], columns: ["id", "name"] },
      { name: "notes", keys: ["note_uid"], columns: ["note_uid", "folder_id", "body"] },
    ]);

    try {
      // Same batch: delete f_old, insert f_new, move n1 -> f_new
      adapter.apply([
        { key: encodeKey("folders", ["f_old"]), value: null },
        { key: encodeKey("folders", ["f_new"]), value: encodeRow("folders", ["id", "name"], ["f_new", "New Folder"]) },
        {
          key: encodeKey("notes", ["n1"]),
          value: encodeRow("notes", ["body", "folder_id", "note_uid"], ["Hello moved", "f_new", "n1"]),
        },
      ]);
    } finally {
      adapter.close();
    }

    withRawDb(path, (db) => {
      expect(db.query("SELECT id, name FROM folders").all()).toEqual([{ id: "f_new", name: "New Folder" }]);
      expect(db.query("SELECT id, note_uid, folder_id, body, local_cursor_pos FROM notes").all()).toEqual([
        {
          id: 1n,
          note_uid: "n1",
          folder_id: "f_new",
          body: "Hello moved",
          local_cursor_pos: 128n,
        },
      ]);
    });
  });

  test("handles UNIQUE value reuse on delete+update and chained multi-row UNIQUE reassignment", () => {
    const { path } = createTempDb(`
      CREATE TABLE pages (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE
      );
      INSERT INTO pages VALUES ('p1', 'home'), ('p2', 'about'), ('p3', 'blog');
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "pages", keys: ["id"], columns: ["id", "slug"] },
    ]);

    try {
      // Delete p1 ('home'), reassign p2 -> 'home', p3 -> 'about' in one batch
      adapter.apply([
        { key: encodeKey("pages", ["p1"]), value: null },
        { key: encodeKey("pages", ["p2"]), value: encodeRow("pages", ["id", "slug"], ["p2", "home"]) },
        { key: encodeKey("pages", ["p3"]), value: encodeRow("pages", ["id", "slug"], ["p3", "about"]) },
      ]);

      expect(adapter.scan()).toEqual({
        [encodeKey("pages", ["p2"])]: encodeRow("pages", ["id", "slug"], ["p2", "home"]),
        [encodeKey("pages", ["p3"])]: encodeRow("pages", ["id", "slug"], ["p3", "about"]),
      });

      // Chained reassignment without deletes: p2 ('home' -> 'about'), p3 ('about' -> 'archive')
      adapter.apply([
        { key: encodeKey("pages", ["p2"]), value: encodeRow("pages", ["id", "slug"], ["p2", "about"]) },
        { key: encodeKey("pages", ["p3"]), value: encodeRow("pages", ["id", "slug"], ["p3", "archive"]) },
      ]);

      expect(adapter.scan()).toEqual({
        [encodeKey("pages", ["p2"])]: encodeRow("pages", ["id", "slug"], ["p2", "about"]),
        [encodeKey("pages", ["p3"])]: encodeRow("pages", ["id", "slug"], ["p3", "archive"]),
      });
    } finally {
      adapter.close();
    }
  });

  test("rolls back entire transaction on FK violation, CHECK violation, or UNIQUE conflict", () => {
    const { path } = createTempDb(`
      CREATE TABLE parents (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE children (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES parents(id),
        score INTEGER NOT NULL CHECK (score >= 0)
      );
      INSERT INTO parents VALUES ('p1', 'One');
      INSERT INTO children VALUES ('c1', 'p1', 10);
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "parents", keys: ["id"], columns: ["id", "name"] },
      { name: "children", keys: ["id"], columns: ["id", "parent_id", "score"] },
    ]);

    try {
      const before = adapter.scan();

      // 1. FK violation after valid parent insert -> full rollback
      expect(() =>
        adapter.apply([
          { key: encodeKey("parents", ["p2"]), value: encodeRow("parents", ["id", "name"], ["p2", "Two"]) },
          {
            key: encodeKey("children", ["c_bad"]),
            value: encodeRow("children", ["id", "parent_id", "score"], ["c_bad", "missing_parent", 5n]),
          },
        ]),
      ).toThrow(/FOREIGN KEY/);
      expect(adapter.scan()).toEqual(before);

      // 2. CHECK constraint violation -> full rollback
      expect(() =>
        adapter.apply([
          { key: encodeKey("parents", ["p2"]), value: encodeRow("parents", ["id", "name"], ["p2", "Two"]) },
          {
            key: encodeKey("children", ["c1"]),
            value: encodeRow("children", ["id", "parent_id", "score"], ["c1", "p1", -1n]),
          },
        ]),
      ).toThrow(/CHECK/);
      expect(adapter.scan()).toEqual(before);

      // 3. UNIQUE constraint violation -> full rollback
      expect(() =>
        adapter.apply([
          { key: encodeKey("parents", ["p2"]), value: encodeRow("parents", ["id", "name"], ["p2", "One"]) },
        ]),
      ).toThrow(/UNIQUE/);
      expect(adapter.scan()).toEqual(before);
    } finally {
      adapter.close();
    }
  });

  test("unselected NOT NULL column without DEFAULT allows UPDATE on existing rows but rolls back INSERT", () => {
    const { path } = createTempDb(`
      CREATE TABLE strict_local (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        local_required TEXT NOT NULL
      );
      INSERT INTO strict_local VALUES ('e1', 'v1', 'must-stay');
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "strict_local", keys: ["k"], columns: ["k", "v"] },
    ]);
    try {
      // UPDATE on existing row succeeds and preserves local_required
      adapter.apply([
        { key: encodeKey("strict_local", ["e1"]), value: encodeRow("strict_local", ["k", "v"], ["e1", "v2"]) },
      ]);

      // Batch with valid UPDATE + invalid INSERT (missing NOT NULL local_required) rolls back atomically
      expect(() =>
        adapter.apply([
          { key: encodeKey("strict_local", ["e1"]), value: encodeRow("strict_local", ["k", "v"], ["e1", "v3"]) },
          { key: encodeKey("strict_local", ["e2"]), value: encodeRow("strict_local", ["k", "v"], ["e2", "new"]) },
        ]),
      ).toThrow(/NOT NULL/);

      expect(adapter.scan()).toEqual({
        [encodeKey("strict_local", ["e1"])]: encodeRow("strict_local", ["k", "v"], ["e1", "v2"]),
      });
    } finally {
      adapter.close();
    }

    withRawDb(path, (db) => {
      expect(db.query("SELECT k, v, local_required FROM strict_local").all()).toEqual([
        { k: "e1", v: "v2", local_required: "must-stay" },
      ]);
    });
  });

  test("handles composite natural keys with NULLs, all-key join tables, and duplicate natural key guards", () => {
    const { path } = createTempDb(`
      CREATE TABLE events (
        local_id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        event_key TEXT NOT NULL,
        event_hash TEXT,
        payload TEXT
      );
      CREATE TABLE links (
        a TEXT NOT NULL,
        b TEXT NOT NULL,
        PRIMARY KEY (a, b)
      );
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "events", keys: ["source", "event_key", "event_hash"], columns: ["source", "event_key", "event_hash", "payload"] },
      { name: "links", keys: ["a", "b"], columns: ["a", "b"] },
    ]);

    try {
      const kNull = encodeKey("events", ["claude", "turn:1", null]);
      const kHash = encodeKey("events", ["claude", "turn:1", "sha256-abc"]);
      const kLink = encodeKey("links", ["m1", "s1"]);

      adapter.apply([
        {
          key: kNull,
          value: encodeRow(
            "events",
            ["event_hash", "event_key", "payload", "source"],
            [null, "turn:1", "inline-body", "claude"],
          ),
        },
        {
          key: kHash,
          value: encodeRow(
            "events",
            ["event_hash", "event_key", "payload", "source"],
            ["sha256-abc", "turn:1", "hashed-body", "claude"],
          ),
        },
        {
          key: kLink,
          value: encodeRow("links", ["a", "b"], ["m1", "s1"]),
        },
      ]);

      // Update NULL-keyed row without touching hash-keyed row, and re-apply all-key join table (idempotent no-op)
      adapter.apply([
        {
          key: kNull,
          value: encodeRow(
            "events",
            ["event_hash", "event_key", "payload", "source"],
            [null, "turn:1", "inline-body-v2", "claude"],
          ),
        },
        {
          key: kLink,
          value: encodeRow("links", ["a", "b"], ["m1", "s1"]),
        },
      ]);

      const snap = adapter.scan();
      expect(decodeRow(snap[kNull]).values).toEqual([null, "turn:1", "inline-body-v2", "claude"]);
      expect(decodeRow(snap[kHash]).values).toEqual(["sha256-abc", "turn:1", "hashed-body", "claude"]);
      expect(decodeKey(kNull).keyValues).toEqual(["claude", "turn:1", null]);

      // Delete all-key row and idempotent delete of non-existent key
      adapter.apply([
        { key: kLink, value: null },
        { key: encodeKey("links", ["nonexistent", "row"]), value: null },
      ]);
      expect(kLink in adapter.scan()).toBe(false);

      // Inject duplicate natural key directly via raw SQL -> scan() and apply() must detect and fail safely
      withRawDb(path, (db) => {
        db.run(
          "INSERT INTO events (source, event_key, event_hash, payload) VALUES ('claude', 'turn:1', NULL, 'dup')",
        );
      });
      expect(() => adapter.scan()).toThrow(/Duplicate natural key/);
      expect(() =>
        adapter.apply([
          {
            key: kNull,
            value: encodeRow(
              "events",
              ["event_hash", "event_key", "payload", "source"],
              [null, "turn:1", "should-fail", "claude"],
            ),
          },
        ]),
      ).toThrow(/Ambiguous natural key/);
    } finally {
      adapter.close();
    }
  });

  test("collapses repeated keys within a single apply batch (last-write-wins)", () => {
    const { path } = createTempDb(`CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);`);
    const adapter = new SQLiteAdapter(path, [{ name: "kv", keys: ["k"], columns: ["k", "v"] }]);
    try {
      const k1 = encodeKey("kv", ["k1"]);
      const k2 = encodeKey("kv", ["k2"]);
      adapter.apply([
        { key: k1, value: encodeRow("kv", ["k", "v"], ["k1", "first"]) },
        { key: k1, value: encodeRow("kv", ["k", "v"], ["k1", "second"]) },
        { key: k2, value: encodeRow("kv", ["k", "v"], ["k2", "temp"]) },
        { key: k2, value: null },
      ]);
      expect(adapter.scan()).toEqual({
        [k1]: encodeRow("kv", ["k", "v"], ["k1", "second"]),
      });
    } finally {
      adapter.close();
    }
  });
});

describe("SQLiteAdapter column-level three-way merge", () => {
  test("merges disjoint column edits, identical edits, and reports conflicts accurately", () => {
    const { path } = createTempDb(`
      CREATE TABLE records (
        id TEXT PRIMARY KEY,
        title TEXT,
        count INTEGER,
        score REAL,
        payload BLOB
      );
    `);

    const adapter = new SQLiteAdapter(path, [
      { name: "records", keys: ["id"], columns: ["id", "title", "count", "score", "payload"] },
    ]);

    try {
      const cols = ["count", "id", "payload", "score", "title"];
      const base = encodeRow("records", cols, [10n, "r1", new Uint8Array([1, 2]), 1.0, "Init"]);
      const left = encodeRow("records", cols, [10n, "r1", new Uint8Array([1, 2]), 2.5, "Left Title"]);
      const right = encodeRow("records", cols, [99n, "r1", new Uint8Array([3, 4, 5]), 1.0, "Init"]);

      // Disjoint edits: left changed title+score, right changed count+payload -> clean merge
      const merged = adapter.merge(base, left, right);
      expect(merged).toBe(
        encodeRow("records", cols, [99n, "r1", new Uint8Array([3, 4, 5]), 2.5, "Left Title"]),
      );

      // Identical concurrent edit on same column -> clean merge
      const leftSame = encodeRow("records", cols, [42n, "r1", new Uint8Array([1, 2]), 1.0, "Same"]);
      const rightSame = encodeRow("records", cols, [42n, "r1", new Uint8Array([1, 2]), 3.0, "Same"]);
      expect(adapter.merge(base, leftSame, rightSame)).toBe(
        encodeRow("records", cols, [42n, "r1", new Uint8Array([1, 2]), 3.0, "Same"]),
      );

      // Conflicting edit on same column -> null
      const rightConflict = encodeRow("records", cols, [10n, "r1", new Uint8Array([1, 2]), 1.0, "Right Title"]);
      expect(adapter.merge(base, left, rightConflict)).toBeNull();

      // Type-sensitive conflict: int 1 vs real 1.0 vs text "1"
      const baseDyn = encodeRow("records", cols, [1n, "r1", null, 1.0, "1"]);
      const leftReal = encodeRow("records", cols, [1.0, "r1", null, 1.0, "1"]);
      const rightText = encodeRow("records", cols, ["1", "r1", null, 1.0, "1"]);
      expect(adapter.merge(baseDyn, leftReal, baseDyn)).toBe(leftReal);
      expect(adapter.merge(baseDyn, leftReal, rightText)).toBeNull();

      // Convergent concurrent insert with empty base
      expect(adapter.merge("", left, left)).toBe(left);
      expect(adapter.merge("", left, right)).toBeNull();

      // Delete vs edit (empty left or right) -> conflict
      expect(adapter.merge(base, "", right)).toBeNull();
      expect(adapter.merge(base, left, "")).toBeNull();

      // Key mismatch, malformed input, or unlisted table -> null
      const otherKeyRow = encodeRow("records", cols, [10n, "r2", null, 1.0, "Init"]);
      expect(adapter.merge(base, left, otherKeyRow)).toBeNull();
      expect(adapter.merge(base, "not-valid", right)).toBeNull();
      expect(adapter.merge(base, encodeRow("unlisted", ["id"], ["r1"]), right)).toBeNull();
    } finally {
      adapter.close();
    }
  });
});

describe("SQLiteAdapter lifecycle and multi-instance isolation", () => {
  test("close() is idempotent, rejects subsequent operations, and isolates sibling instances", () => {
    const db1 = createTempDb(`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT);`);
    const db2 = createTempDb(`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT);`);
    const tables: Table[] = [{ name: "notes", keys: ["id"], columns: ["id", "body"] }];

    const a1 = new SQLiteAdapter(db1.path, tables);
    const a2 = new SQLiteAdapter(db2.path, tables);

    const k = encodeKey("notes", ["same-id"]);
    a1.apply([{ key: k, value: encodeRow("notes", ["body", "id"], ["workspace-1", "same-id"]) }]);
    a2.apply([{ key: k, value: encodeRow("notes", ["body", "id"], ["workspace-2", "same-id"]) }]);

    expect(a1.scan()).not.toEqual(a2.scan());

    // Closing a1 does not affect a2
    a1.close();
    a1.close(); // idempotent
    expect(() => a1.scan()).toThrow(/closed/);
    expect(() => a1.apply([])).toThrow(/closed/);
    expect(() => a1.merge("", "", "")).toThrow(/closed/);

    // a2 still operational
    expect(a2.scan()).toEqual({
      [k]: encodeRow("notes", ["body", "id"], ["workspace-2", "same-id"]),
    });
    a2.close();
  });

  test("handles empty table allowlist and empty apply batch", () => {
    const { path } = createTempDb(`CREATE TABLE untouched (id TEXT PRIMARY KEY);`);
    const adapter = new SQLiteAdapter(path, []);
    try {
      expect(adapter.scan()).toEqual({});
      adapter.apply([]);
      expect(adapter.scan()).toEqual({});
    } finally {
      adapter.close();
    }
  });
});

export { diffScan };
