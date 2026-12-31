import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { reduce } from "../core";
import { applyDelta } from "./delta";
import { actorId, digest, pack, unpack, type Credentials } from "./wire";
import type { Adapter, Change, Op, State } from "./types";
import type { Progress } from "./progress";
export type { SyncProgress, SyncOptions } from "./progress";
export type * from "./types";
export { generateKey, generateIdentity } from "../crypto";
export { reduce };

type View = Record<string, string>;
type Intent = { from: View; to: View };
type Stored = {
  state: State;
  view: View;
  intent?: Intent;
  previous: Record<string, { id: string; base: string }>;
};
type Mode = "peer" | "hosted" | "journal";
type Options = Credentials & { file: string; adapter: Adapter; mode?: Mode };
const id = (o: Op) => `${o.actor}:${o.seq}`;
const val = (v: View, k: string) => (Object.hasOwn(v, k) ? v[k] : null);
const object = (v: unknown) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function diff(from: View, to: View): Change[] {
  const result: Change[] = [];
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (val(from, key) !== val(to, key))
      result.push({ key, value: val(to, key) });
  }
  return result;
}
function validateSnapshot(state: State) {
  if (!object(state.vector) || !object(state.heads))
    throw Error("invalid_snapshot");
  for (const [actor, n] of Object.entries(state.vector)) {
    if (!/^[a-f0-9]{64}$/.test(actor) || !Number.isSafeInteger(n) || n < 0)
      throw Error("invalid_vector");
  }
  for (const [key, heads] of Object.entries(state.heads)) {
    if (!Array.isArray(heads) || !heads.length) throw Error("invalid_heads");
    for (const o of heads) {
      if (
        o.key !== key ||
        o.scope !== state.scope ||
        typeof o.value !== "string" ||
        !["put", "delete", "resolve"].includes(o.kind) ||
        !Number.isSafeInteger(o.seq) ||
        o.seq < 1 ||
        !(state.vector[o.actor] >= o.seq) ||
        !object(o.deps)
      )
        throw Error("invalid_head");
      for (const [a, n] of Object.entries(o.deps))
        if (!Number.isSafeInteger(n) || n < 0 || !(state.vector[a] >= n))
          throw Error("invalid_dependency");
    }
  }
}

/** One instance owns one adapter and one private metadata file. No implicit network. */
export class Replica {
  get adapterKind() {
    return this.c.adapter.adapterKind ?? "custom";
  }
  private db: Database;
  private actor: string;
  private c: Options;
  private closed = false;
  constructor(options: Options) {
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(options.scope))
      throw Error("invalid_scope");
    this.c = { ...options, writers: [...options.writers] };
    this.actor = actorId(options.identity.publicKey);
    this.db = new Database(options.file, { create: true });
    try {
      if (options.file !== ":memory:") chmodSync(options.file, 0o600);
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS replica (binding TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS blocks (hash TEXT PRIMARY KEY, data BLOB, sent INTEGER NOT NULL DEFAULT 0);`);
      this.db
        .transaction(() => {
          const binding = digest(
            JSON.stringify([
              1,
              options.scope,
              this.actor,
              digest(options.key),
              options.mode ?? "local",
            ]),
          );
          const row = this.db.query("SELECT binding FROM replica").get() as {
            binding: string;
          } | null;
          if (row && row.binding !== binding)
            throw Error("storage_identity_mismatch");
          if (!row)
            this.db.run("INSERT INTO replica VALUES (?,?)", [
              binding,
              JSON.stringify({
                state: { scope: options.scope, vector: {}, heads: {} },
                view: {},
                previous: {},
              }),
            ]);
        })
        .immediate();
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private read(): Stored {
    if (this.closed) throw Error("closed");
    return JSON.parse(
      (this.db.query("SELECT data FROM replica").get() as { data: string })
        .data,
    );
  }
  private save(s: Stored) {
    this.db.run("UPDATE replica SET data=?", [JSON.stringify(s)]);
  }
  private commit(s: Stored, changes: Change[], resolve = false) {
    if (!changes.length) return;
    const deps = { ...s.state.vector },
      ops: Op[] = [];
    for (const { key, value } of changes) {
      const seq = (deps[this.actor] ?? 0) + 1;
      const op: Op = {
        scope: this.c.scope,
        actor: this.actor,
        seq,
        deps: { ...deps },
        key,
        kind: value === null ? "delete" : resolve ? "resolve" : "put",
        value: value ?? "",
      };
      ops.push(op);
      deps[this.actor] = seq;
      const base = val(s.view, key);
      if (base !== null && !resolve)
        Object.defineProperty(s.previous, key, {
          value: { id: id(op), base },
          enumerable: true,
          configurable: true,
        });
      else delete s.previous[key];
    }
    s.state = applyDelta(s.state, ops);
    const wire = pack(this.c, { kind: "journal", ops });
    this.db.run("INSERT INTO blocks(hash,data) VALUES (?,?)", [
      digest(wire),
      wire,
    ]);
  }
  private materialize(s: Stored) {
    const target: View = Object.create(null);
    for (const [key, tips] of Object.entries(s.state.heads)) {
      if (tips.some((o) => o.kind === "delete")) continue;
      // Blood orders concurrent tips by actor and sequence. Preserve every
      // alternative in heads but expose the same primary value on each host.
      target[key] = tips[0].value;
    }
    if (diff(s.view, target).length) s.intent = { from: s.view, to: target };
    this.save(s);
  }
  private recover(progress?: Progress) {
    const s = this.read();
    if (!s.intent) return;
    const { from, to } = s.intent,
      actual = this.c.adapter.scan();
    const batch = diff(from, to).filter(({ key, value }) => {
      if (val(actual, key) === value) return false;
      if (val(actual, key) !== val(from, key))
        throw Error("external_edit_during_apply");
      return true;
    });
    if (batch.length) {
      progress?.emit("apply");
      progress?.changes(batch);
      this.c.adapter.apply(batch);
    }
    s.view = to;
    delete s.intent;
    this.save(s);
  }
  capture(progress?: Progress) {
    this.db.transaction(() => this.recover(progress)).immediate();
    return this.db
      .transaction(() => {
        const s = this.read(),
          view = this.c.adapter.scan(),
          changes = diff(s.view, view);
        if (!changes.length) return 0;
        progress?.changes(changes);
        for (const { key } of changes)
          if (isConflict(s.state.heads[key]))
            throw Error("explicit_resolution_required");
        this.commit(s, changes);
        s.view = view;
        this.save(s);
        return changes.length;
      })
      .immediate();
  }
  status() {
    const s = this.read();
    return {
      scope: this.c.scope,
      actor: this.actor,
      mode: this.c.mode ?? "local",
      vector: s.intent ? null : s.state.vector,
      pendingApply: !!s.intent,
      conflicts: Object.values(s.state.heads).filter(isConflict).length,
      pending: (
        this.db
          .query(
            "SELECT count(*) AS n FROM blocks WHERE data IS NOT NULL AND sent=0",
          )
          .get() as { n: number }
      ).n,
    };
  }
  conflicts() {
    return Object.entries(this.read().state.heads)
      .filter(([, ops]) => isConflict(ops))
      .map(([key, ops]) => ({ key, ops, branches: ops.map(id).sort() }));
  }
  resolve(key: string, branches: string[], value: string | null) {
    this.capture();
    this.db
      .transaction(() => {
        const s = this.read(),
          actual = this.conflicts().find((x) => x.key === key);
        if (
          !actual ||
          JSON.stringify(actual.branches) !==
            JSON.stringify([...branches].sort())
        )
          throw Error("stale_conflict");
        this.commit(s, [{ key, value }], true);
        this.materialize(s);
      })
      .immediate();
    this.db.transaction(() => this.recover()).immediate();
  }
  snapshot() {
    this.capture();
    return this.db.transaction(() => {
      const { state, intent } = this.read();
      if (intent) throw Error("pending_apply");
      const covered = (
        this.db.query("SELECT hash FROM blocks").all() as { hash: string }[]
      ).map((r) => r.hash);
      return pack(this.c, { kind: "snapshot", state, covered });
    })();
  }
  outboxHashes(unsentOnly = false) {
    return (
      this.db
        .query(
          `SELECT hash FROM blocks WHERE data IS NOT NULL ${unsentOnly ? "AND sent=0" : ""} ORDER BY rowid`,
        )
        .all() as { hash: string }[]
    ).map((row) => row.hash);
  }
  *outbox(unsentOnly = false) {
    for (const hash of this.outboxHashes(unsentOnly)) {
      const row = this.db
        .query("SELECT data FROM blocks WHERE hash=?")
        .get(hash) as { data: Uint8Array };
      yield { hash, data: row.data };
    }
  }
  has(hash: string) {
    return !!this.db.query("SELECT 1 FROM blocks WHERE hash=?").get(hash);
  }
  acknowledge(hash: string) {
    this.db.run("UPDATE blocks SET sent=1 WHERE hash=?", [hash]);
  }
  snapshotManifest(hash: string, length: number, chunks: string[]) {
    return pack(this.c, { kind: "manifest", hash, length, chunks });
  }
  async restoreSnapshot(
    wire: Uint8Array,
    fetchPart: (hash: string, size: number) => Promise<Uint8Array>,
    progress?: Progress,
  ) {
    if (wire[0] === 1) return this.receive(wire, "snapshot", progress);
    const manifest = unpack(this.c, wire);
    if (
      manifest.kind !== "manifest" ||
      manifest.chunks.length !== Math.ceil(manifest.length / 1048576)
    )
      throw Error("invalid_manifest");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS partial (hash TEXT PRIMARY KEY, data BLOB NOT NULL)",
    );
    const bytes = Buffer.alloc(manifest.length);
    const lookup = this.db.query("SELECT data FROM partial WHERE hash=?");
    this.db.run(
      "DELETE FROM partial WHERE hash NOT IN (SELECT value FROM json_each(?))",
      [JSON.stringify(manifest.chunks)],
    );
    if (progress) progress.total = manifest.chunks.length + 1;
    for (const [i, h] of manifest.chunks.entries()) {
      const offset = i * 1048576,
        size = Math.min(1048576, manifest.length - offset);
      let part = (lookup.get(h) as { data: Uint8Array } | null)?.data;
      if (!part || digest(part) !== h || part.length !== size) {
        part = await fetchPart(h, size);
        if (part.length !== size || digest(part) !== h)
          throw Error("corrupt_chunk");
        this.db.run("INSERT OR REPLACE INTO partial VALUES (?,?)", [h, part]);
      } else progress?.emit("reuse", h);
      bytes.set(part, offset);
      if (progress) progress.done++;
    }
    if (digest(bytes) !== manifest.hash) throw Error("invalid_manifest");
    const applied = this.receive(bytes, "snapshot", progress);
    this.db.exec("DELETE FROM partial");
    return applied;
  }
  receive(
    data: Uint8Array,
    expected?: "snapshot" | "journal",
    progress?: Progress,
  ) {
    this.capture(progress);
    const hash = digest(data);
    if (this.has(hash)) return false;
    const p = unpack(this.c, data);
    if (p.kind === "manifest") throw Error("use_restore_snapshot");
    if (expected && expected !== p.kind) throw Error("block_kind_mismatch");
    this.db
      .transaction(() => {
        const s = this.read();
        if (p.kind === "snapshot") {
          validateSnapshot(p.state);
          if (Object.keys(s.state.vector).length)
            throw Error("snapshot_requires_empty_target");
          if (p.state.vector[this.actor]) throw Error("writer_identity_reused");
          const remember = this.db.query(
            "INSERT OR IGNORE INTO blocks(hash,sent) VALUES (?,1)",
          );
          for (const h of p.covered) {
            if (
              typeof h !== "string" ||
              !/^[0-9a-f]{64}$/.test(h) ||
              h === hash
            )
              throw Error("invalid_manifest");
            remember.run(h);
          }
          s.state = reduce(p.state, []);
        } else {
          const vector = { ...s.state.vector };
          for (const op of p.ops) {
            if (op.seq <= (vector[op.actor] ?? 0)) continue;
            if (
              op.seq !== (vector[op.actor] ?? 0) + 1 ||
              Object.entries(op.deps).some(([a, n]) => n > (vector[a] ?? 0))
            )
              throw Error("missing_dependency");
            vector[op.actor] = op.seq;
          }
          s.state = applyDelta(s.state, p.ops);
          const merged: Change[] = [];
          for (const key of new Set(p.ops.map((op) => op.key))) {
            const tips = s.state.heads[key],
              prev = s.previous[key];
            if (
              !prev ||
              tips?.length !== 2 ||
              tips.some((x) => x.kind !== "put") ||
              !this.c.adapter.merge
            )
              continue;
            const local = tips.find((o) => id(o) === prev.id),
              remote = tips.find((o) => id(o) !== prev.id);
            if (!local || !remote || local.value === remote.value) continue;
            // Only attempt a three-way merge when the two edits share the same causal base.
            if (
              [
                ...new Set([
                  ...Object.keys(local.deps),
                  ...Object.keys(remote.deps),
                ]),
              ].some((a) => (local.deps[a] ?? 0) !== (remote.deps[a] ?? 0))
            )
              continue;
            const value = this.c.adapter.merge(
              prev.base,
              local.value,
              remote.value,
            );
            if (value !== null) merged.push({ key, value });
          }
          this.commit(s, merged, true);
        }
        this.db.run("INSERT INTO blocks(hash,sent) VALUES (?,1)", [hash]);
        this.materialize(s);
      })
      .immediate();
    this.db.transaction(() => this.recover(progress)).immediate();
    return true;
  }
  close() {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
      this.c.adapter.close?.();
    }
  }
}
function isConflict(ops?: Op[]) {
  return (
    !!ops &&
    ops.some(
      (o) =>
        o.value !== ops[0].value ||
        (o.kind === "delete") !== (ops[0].kind === "delete"),
    )
  );
}
