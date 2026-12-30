import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Change, Table } from "../../sdk/types.ts";
import { SQLiteAdapter } from "./index.ts";
import { decodeRow, encodeKey, encodeRow } from "./codec.ts";

/**
 * Runmark-like realistic schema fixture inspired by specs/001 (D5, T08) and
 * research_notes/Folio 多端同步设计/local.md:
 * - Natural composite keys on tables with local AUTOINCREMENT surrogate PKs (tool_calls, ingest_events)
 * - Foreign keys across sessions -> turns / tool_calls, memories -> memory_sources, matter_sessions
 * - Unselected local-only columns (local_cache_path, local_synced_at, forgotten_sequence)
 * - Unlisted local tables (peer_local, local_credentials) that must never leak or be erased
 */
const RUNMARK_SCHEMA_SQL = `
  CREATE TABLE local_credentials (
    host_id TEXT PRIMARY KEY,
    private_key_pem TEXT NOT NULL
  );

  CREATE TABLE peer_local (
    key TEXT PRIMARY KEY,
    val TEXT NOT NULL
  );

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    title TEXT,
    started_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    cost_residual_usd REAL NOT NULL DEFAULT 0.0,
    local_cache_path TEXT DEFAULT ''
  );

  CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL
  );

  CREATE TABLE tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    status TEXT NOT NULL,
    input_json TEXT NOT NULL,
    output_text TEXT,
    payload_blob BLOB,
    latency_ms INTEGER,
    local_synced_at INTEGER DEFAULT 0,
    UNIQUE(session_id, call_id)
  );

  CREATE TABLE ingest_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    event_key TEXT NOT NULL,
    event_hash TEXT,
    event_json TEXT NOT NULL,
    ingested_host TEXT NOT NULL DEFAULT 'synced'
  );

  CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL,
    forgotten_sequence INTEGER
  );

  CREATE TABLE memory_sources (
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    source_message_id TEXT NOT NULL,
    PRIMARY KEY (memory_id, revision)
  );

  CREATE TABLE matter_sessions (
    matter_id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    PRIMARY KEY (matter_id, session_id)
  );
`;

const RUNMARK_TABLES: Table[] = [
  // Intentionally declare child tables before parent tables to verify FK topological ordering.
  {
    name: "matter_sessions",
    keys: ["matter_id", "session_id"],
    columns: ["matter_id", "session_id"],
  },
  {
    name: "memory_sources",
    keys: ["memory_id", "revision"],
    columns: ["memory_id", "revision", "source_message_id"],
  },
  {
    name: "tool_calls",
    keys: ["session_id", "call_id"],
    columns: [
      "session_id",
      "call_id",
      "tool_name",
      "status",
      "input_json",
      "output_text",
      "payload_blob",
      "latency_ms",
    ],
  },
  {
    name: "turns",
    keys: ["id"],
    columns: ["id", "session_id", "model", "input_tokens", "output_tokens", "total_tokens", "cost_usd"],
  },
  {
    name: "ingest_events",
    keys: ["source", "event_key", "event_hash"],
    columns: ["source", "event_key", "event_hash", "event_json"],
  },
  {
    name: "memories",
    keys: ["id"],
    columns: ["id", "scope", "name", "body", "revision"],
  },
  {
    name: "sessions",
    keys: ["id"],
    columns: ["id", "project_id", "agent_key", "title", "started_at", "updated_at", "cost_residual_usd"],
  },
];

const tempDirs: string[] = [];

interface HostFixture {
  name: string;
  dbPath: string;
  adapter: SQLiteAdapter;
}

function createRunmarkHost(name: string): HostFixture {
  const dir = mkdtempSync(join(tmpdir(), `folio-runmark-${name}-`));
  tempDirs.push(dir);
  const dbPath = join(dir, `${name}.db`);

  const db = new Database(dbPath, { safeIntegers: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run(RUNMARK_SCHEMA_SQL);
    db.query("INSERT INTO local_credentials VALUES (?, ?)").run(name, `PRIVATE-KEY-${name}`);
    db.query("INSERT INTO peer_local VALUES (?, ?)").run("host", name);
  } finally {
    db.close();
  }

  return {
    name,
    dbPath,
    adapter: new SQLiteAdapter(dbPath, RUNMARK_TABLES),
  };
}

function rawExec(dbPath: string, fn: (db: Database) => void): void {
  const db = new Database(dbPath, { safeIntegers: true });
  try {
    db.run("PRAGMA foreign_keys = ON");
    fn(db);
  } finally {
    db.close();
  }
}

/**
 * Minimal deterministic 3-way sync helper simulating a host reconciling
 * base + left + right using SQLiteAdapter.merge() and applying via SQLiteAdapter.apply().
 */
function reconcileThreeWay(
  adapter: SQLiteAdapter,
  base: Record<string, string>,
  left: Record<string, string>,
  right: Record<string, string>,
): { merged: Record<string, string>; conflicts: string[] } {
  const allKeys = new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)]);
  const merged: Record<string, string> = {};
  const conflicts: string[] = [];

  for (const k of allKeys) {
    const b = base[k];
    const l = left[k];
    const r = right[k];

    if (l === r) {
      if (l !== undefined) merged[k] = l;
      continue;
    }
    if (l === b) {
      if (r !== undefined) merged[k] = r;
      continue;
    }
    if (r === b) {
      if (l !== undefined) merged[k] = l;
      continue;
    }
    if (l !== undefined && r !== undefined) {
      const res = adapter.merge(b ?? "", l, r);
      if (res !== null) {
        merged[k] = res;
        continue;
      }
    }
    conflicts.push(k);
  }

  return { merged, conflicts };
}

function applySnapshot(adapter: SQLiteAdapter, target: Record<string, string>): void {
  const current = adapter.scan();
  const changes: Change[] = [];
  for (const [key, value] of Object.entries(target)) {
    if (current[key] !== value) {
      changes.push({ key, value });
    }
  }
  for (const key of Object.keys(current)) {
    if (!(key in target)) {
      changes.push({ key, value: null });
    }
  }
  adapter.apply(changes);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Runmark-like realistic multi-host SQLite fixtures", () => {
  test("T08-style multi-host dedup by natural keys, out-of-order FK sync, and tool_call output backfill via merge", () => {
    const laptop = createRunmarkHost("laptop");
    const desktop = createRunmarkHost("desktop");
    const server = createRunmarkHost("server");

    try {
      // Step 1: Laptop ingests session, turn, pending tool_call (no output yet), ingest_event (with & without hash),
      // memory + memory_source, and matter_session.
      rawExec(laptop.dbPath, (db) => {
        db.query(
          `INSERT INTO sessions (id, project_id, agent_key, title, started_at, updated_at, cost_residual_usd, local_cache_path)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL), ?)`,
        ).run("ses_001", "proj_folio", "opencode/general", "Initial session", 1735600000000n, 1735600001000n, 0.0, "/laptop/cache/ses_001");

        db.query(
          `INSERT INTO turns (id, session_id, model, input_tokens, output_tokens, total_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL))`,
        ).run("turn_001", "ses_001", "gemini-4-neon", 1200n, 350n, 1550n, 0.0042);

        // Surrogate id = 1 on laptop
        db.query(
          `INSERT INTO tool_calls (session_id, call_id, tool_name, status, input_json, output_text, payload_blob, latency_ms, local_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run("ses_001", "call_99", "shell", "running", '{"cmd":"bun test"}', null, null, null, 111n);

        // Two ingest events: one with NULL event_hash (inline) and one with SHA256 event_hash
        db.query(
          `INSERT INTO ingest_events (source, event_key, event_hash, event_json, ingested_host)
           VALUES (?, ?, ?, ?, ?)`,
        ).run("opencode", "turn:turn_001", null, '{"tokens":1550}', "laptop");
        db.query(
          `INSERT INTO ingest_events (source, event_key, event_hash, event_json, ingested_host)
           VALUES (?, ?, ?, ?, ?)`,
        ).run("opencode", "tool:ses_001:call_99", "h_abc123", '{"tool":"shell"}', "laptop");

        db.query(
          `INSERT INTO memories (id, scope, name, body, revision, forgotten_sequence)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("mem_1", "project", "sqlite-natural-keys", "Use natural keys instead of rowid", 1n, null);
        db.query(
          `INSERT INTO memory_sources (memory_id, revision, source_message_id)
           VALUES (?, ?, ?)`,
        ).run("mem_1", 1n, "msg_10");
        db.query(`INSERT INTO matter_sessions (matter_id, session_id) VALUES (?, ?)`).run("mat_1", "ses_001");
      });

      const baseSnap = laptop.adapter.scan();

      // Verify local secrets and unselected columns never appear in scanned payload
      const serialized = JSON.stringify(baseSnap);
      expect(serialized).not.toContain("PRIVATE-KEY-laptop");
      expect(serialized).not.toContain("/laptop/cache");
      expect(serialized).not.toContain("local_synced_at");
      expect(serialized).not.toContain("forgotten_sequence");

      // Step 2: Desktop and Server receive baseSnap in intentionally reversed (child-before-parent) order.
      // First seed Desktop with a dummy tool_call to force different local AUTOINCREMENT IDs!
      rawExec(desktop.dbPath, (db) => {
        db.query(
          `INSERT INTO sessions (id, project_id, agent_key, title, started_at, updated_at, cost_residual_usd, local_cache_path)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL), ?)`,
        ).run("ses_temp", "proj_tmp", "opencode/general", "Temp", 1n, 1n, 0.0, "/desktop/tmp");
        db.query(
          `INSERT INTO tool_calls (session_id, call_id, tool_name, status, input_json, local_synced_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("ses_temp", "call_tmp", "read", "done", "{}", 999n);
      });

      // Sync desktop & server to baseSnap (also deletes ses_temp + call_tmp on desktop cleanly via FK)
      const reversedEntries = Object.entries(baseSnap)
        .reverse()
        .map(([key, value]) => ({ key, value }));
      server.adapter.apply(reversedEntries);
      applySnapshot(desktop.adapter, baseSnap);

      expect(desktop.adapter.scan()).toEqual(baseSnap);
      expect(server.adapter.scan()).toEqual(baseSnap);

      // Verify Desktop has a different local surrogate id for tool_calls than Laptop
      rawExec(desktop.dbPath, (db) => {
        const row = db
          .query("SELECT id, local_synced_at FROM tool_calls WHERE session_id = 'ses_001' AND call_id = 'call_99'")
          .get() as { id: bigint; local_synced_at: bigint };
        expect(row.id).toBeGreaterThan(1n);
        db.query("UPDATE tool_calls SET local_synced_at = 777 WHERE id = ?").run(row.id);
      });

      // Step 3: Concurrent offline edits on Laptop and Desktop on the SAME tool_call row and SAME session row!
      // - Laptop updates tool_call status='done' + latency_ms=245, and updates session title
      rawExec(laptop.dbPath, (db) => {
        db.query(
          `UPDATE tool_calls SET status = 'done', latency_ms = 245 WHERE session_id = 'ses_001' AND call_id = 'call_99'`,
        ).run();
        db.query(`UPDATE sessions SET title = 'SQLite Adapter Sync' WHERE id = 'ses_001'`).run();
      });

      // - Desktop backfills tool_call output_text + binary payload_blob, and adds a new turn_002 + updates updated_at
      rawExec(desktop.dbPath, (db) => {
        db.query(
          `UPDATE tool_calls SET output_text = '24 pass, 0 fail', payload_blob = ? WHERE session_id = 'ses_001' AND call_id = 'call_99'`,
        ).run(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]));
        db.query(`UPDATE sessions SET updated_at = 1735600099000 WHERE id = 'ses_001'`).run();
        db.query(
          `INSERT INTO turns (id, session_id, model, input_tokens, output_tokens, total_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, CAST(? AS REAL))`,
        ).run("turn_002", "ses_001", "gemini-4-neon", 800n, 400n, 1200n, 0.0031);
      });

      const laptopSnap = laptop.adapter.scan();
      const desktopSnap = desktop.adapter.scan();

      // Step 4: Reconcile on server using SQLiteAdapter.merge() -> zero conflicts!
      const { merged, conflicts } = reconcileThreeWay(server.adapter, baseSnap, laptopSnap, desktopSnap);
      expect(conflicts).toEqual([]);

      // Apply merged result to all 3 hosts
      applySnapshot(server.adapter, merged);
      applySnapshot(laptop.adapter, merged);
      applySnapshot(desktop.adapter, merged);

      const finalServer = server.adapter.scan();
      const finalLaptop = laptop.adapter.scan();
      const finalDesktop = desktop.adapter.scan();

      // All 3 hosts converge byte-for-byte
      expect(finalLaptop).toEqual(finalServer);
      expect(finalDesktop).toEqual(finalServer);

      // Verify merged tool_call has BOTH laptop's status/latency AND desktop's output_text/payload_blob
      const tcKey = encodeKey("tool_calls", ["ses_001", "call_99"]);
      const tcRow = decodeRow(finalServer[tcKey]);
      const tcMap = new Map(tcRow.columns.map((c, i) => [c, tcRow.values[i]]));
      expect(tcMap.get("status")).toBe("done");
      expect(tcMap.get("latency_ms")).toBe(245n);
      expect(tcMap.get("output_text")).toBe("24 pass, 0 fail");
      expect(Array.from(tcMap.get("payload_blob") as Uint8Array)).toEqual([0x1f, 0x8b, 0x08, 0x00, 0xff]);

      // Verify merged session has BOTH laptop's title AND desktop's updated_at
      const sesKey = encodeKey("sessions", ["ses_001"]);
      const sesRow = decodeRow(finalServer[sesKey]);
      const sesMap = new Map(sesRow.columns.map((c, i) => [c, sesRow.values[i]]));
      expect(sesMap.get("title")).toBe("SQLite Adapter Sync");
      expect(sesMap.get("updated_at")).toBe(1735600099000n);

      // Verify deduplicated counts & preserved local-only data on every host
      rawExec(laptop.dbPath, (db) => {
        expect((db.query("SELECT COUNT(*) AS n FROM ingest_events").get() as { n: bigint }).n).toBe(2n);
        expect((db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: bigint }).n).toBe(2n);
        expect((db.query("SELECT COUNT(*) AS n FROM tool_calls").get() as { n: bigint }).n).toBe(1n);
        expect(
          (db.query("SELECT local_cache_path FROM sessions WHERE id = 'ses_001'").get() as { local_cache_path: string })
            .local_cache_path,
        ).toBe("/laptop/cache/ses_001");
        expect(
          (db.query("SELECT private_key_pem FROM local_credentials WHERE host_id = 'laptop'").get() as {
            private_key_pem: string;
          }).private_key_pem,
        ).toBe("PRIVATE-KEY-laptop");
      });

      rawExec(desktop.dbPath, (db) => {
        expect(
          (db.query("SELECT local_synced_at FROM tool_calls WHERE session_id = 'ses_001' AND call_id = 'call_99'").get() as {
            local_synced_at: bigint;
          }).local_synced_at,
        ).toBe(777n);
        expect(
          (db.query("SELECT private_key_pem FROM local_credentials WHERE host_id = 'desktop'").get() as {
            private_key_pem: string;
          }).private_key_pem,
        ).toBe("PRIVATE-KEY-desktop");
      });
    } finally {
      laptop.adapter.close();
      desktop.adapter.close();
      server.adapter.close();
    }
  });

  test("rejects orphan turn/tool_call referencing missing session and rolls back entire batch", () => {
    const host = createRunmarkHost("orphan-check");
    try {
      const before = host.adapter.scan();
      expect(() =>
        host.adapter.apply([
          {
            key: encodeKey("memories", ["mem_ok"]),
            value: encodeRow(
              "memories",
              ["body", "id", "name", "revision", "scope"],
              ["should roll back", "mem_ok", "note", 1n, "project"],
            ),
          },
          {
            key: encodeKey("tool_calls", ["missing_session", "call_1"]),
            value: encodeRow(
              "tool_calls",
              ["call_id", "input_json", "latency_ms", "output_text", "payload_blob", "session_id", "status", "tool_name"],
              ["call_1", "{}", 10n, "ok", null, "missing_session", "done", "read"],
            ),
          },
        ]),
      ).toThrow(/FOREIGN KEY/);

      // Even the valid memory insert in the same batch must have rolled back
      expect(host.adapter.scan()).toEqual(before);
    } finally {
      host.adapter.close();
    }
  });

  test("reports conflict cleanly when two hosts edit the same memory body concurrently", () => {
    const host = createRunmarkHost("conflict-check");
    try {
      const memKey = encodeKey("memories", ["mem_shared"]);
      const cols = ["body", "id", "name", "revision", "scope"];
      const base = { [memKey]: encodeRow("memories", cols, ["v1 body", "mem_shared", "rule", 1n, "global"]) };
      const left = { [memKey]: encodeRow("memories", cols, ["left rewrite", "mem_shared", "rule", 2n, "global"]) };
      const right = { [memKey]: encodeRow("memories", cols, ["right rewrite", "mem_shared", "rule", 2n, "global"]) };

      const res = reconcileThreeWay(host.adapter, base, left, right);
      expect(res.conflicts).toEqual([memKey]);
      expect(host.adapter.merge(base[memKey], left[memKey], right[memKey])).toBeNull();
    } finally {
      host.adapter.close();
    }
  });
});
