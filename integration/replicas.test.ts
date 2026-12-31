import { test, expect, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { Replica, generateIdentity, generateKey, type Adapter } from "../sdk/replica";
import { directory, sync, type SyncProgress } from "../sdk/sync";
import { SQLiteAdapter } from "../adapters/sqlite";
import { FileAdapter } from "../adapters/file";
import { startServer } from "./native-server";
import { digest } from "../sdk/wire";
import { remote } from "../sdk/sync";

const cleanup: (() => void | Promise<void>)[] = [];
test("interrupt a signed snapshot download, restart and reuse only verified chunks", async () => {
  const { root, create, notes, exchange } = setup();
  const body = randomBytes(2200000).toString("base64");
  const a = create(0, notes(0)),
    b = create(1, notes(1));
  writeFileSync(join(root, "notes0", "large.md"), body);
  const { snapshot } = await sync(a, exchange, { publishSnapshot: true });
  expect(snapshot).toBeTruthy();
  const gets: string[] = [];
  const interrupted = {
    ...exchange,
    get: async (block: Parameters<typeof exchange.get>[0]) => {
      if (block.kind === "blob") {
        gets.push(block.id);
        if (gets.length === 2) throw Error("disconnect");
      }
      return exchange.get(block);
    },
  };
  await expect(sync(b, interrupted, { bootstrap: snapshot })).rejects.toThrow(
    "disconnect",
  );
  expect(b.status().vector).toEqual({});
  b.close();
  const resumed = create(1, notes(1));
  const events: SyncProgress[] = [];
  const result = await sync(resumed, interrupted, {
    bootstrap: snapshot,
    onProgress(e) {
      events.push(e);
    },
  });
  expect(events.some((e) => e.action === "reuse")).toBe(true);
  expect(events.at(-1)).toMatchObject({
    state: "completed",
    percent: 100,
    etaMs: 0,
    strategy: "bootstrap",
  });
  expect(result.received).toBe(0);
  expect(gets.filter((h) => h === gets[0])).toHaveLength(1);
  expect(readFileSync(join(root, "notes1", "large.md"), "utf8") === body).toBe(
    true,
  );
}, 30000);
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "folio-qa-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ids = [generateIdentity(), generateIdentity(), generateIdentity()];
  const key = generateKey(),
    scope = "qa";
  function create(
    i: number,
    adapter: Adapter,
    mode: "hosted" | "peer" = "peer",
  ) {
    const r = new Replica({
      file: join(root, `meta${i}.db`),
      scope,
      key,
      identity: ids[i],
      writers: ids.map((x) => x.publicKey),
      adapter,
      mode,
    });
    cleanup.push(() => r.close());
    return r;
  }
  function notes(i: number) {
    const p = join(root, "notes" + i);
    mkdirSync(p, { recursive: true });
    return new FileAdapter(p);
  }
  return { root, create, notes, exchange: directory(join(root, "exchange")) };
}
test("progress is ordered, optional, private and isolated from observers", async () => {
  const { create, notes, exchange, root } = setup();
  const a = create(0, notes(0)),
    b = create(1, notes(1));
  writeFileSync(join(root, "notes0", "private.md"), "sensitive body");
  const events: SyncProgress[] = [];
  await sync(a, exchange, {
    onProgress(e) {
      events.push(e);
      throw Error("observer");
    },
  });
  expect(JSON.stringify(events)).not.toContain("private.md");
  expect(events.at(-1)).toMatchObject({
    state: "completed",
    adapter: "file",
    percent: 100,
    transport: "directory",
  });
  expect(events.at(-1)!.bytesOut).toBeGreaterThan(0);
  const incoming: SyncProgress[] = [];
  await sync(b, exchange, {
    includeItems: true,
    onProgress(e) {
      incoming.push(e);
    },
  });
  expect(incoming.some((e) => e.item === "private.md")).toBe(true);
  expect(JSON.stringify(incoming)).not.toContain("sensitive body");
  expect(incoming.map((e) => e.seq)).toEqual(incoming.map((_, i) => i + 1));
  expect(incoming[0].runId).not.toBe(events[0].runId);
  expect(incoming.at(-1)!.bytesIn).toBe(events.at(-1)!.bytesOut);
});
test("Markdown two devices: independent edits merge, overlapping edits require explicit resolution, replay survives restart", async () => {
  const { create, notes, exchange, root } = setup();
  const a = create(0, notes(0)),
    b = create(1, notes(1));
  const file = (i: number) => join(root, "notes" + i, "日记.md");
  writeFileSync(file(0), "first\nmiddle\nlast\n");
  await sync(a, exchange);
  await sync(b, exchange);
  expect(readFileSync(file(1), "utf8")).toBe("first\nmiddle\nlast\n");
  writeFileSync(file(0), "A\nmiddle\nlast\n");
  writeFileSync(file(1), "first\nmiddle\nB\n");
  await sync(a, exchange);
  await sync(b, exchange);
  await sync(a, exchange);
  for (const i of [0, 1])
    expect(readFileSync(file(i), "utf8")).toBe("A\nmiddle\nB\n");
  writeFileSync(file(0), "left\n");
  writeFileSync(file(1), "right\n");
  await sync(a, exchange);
  await sync(b, exchange);
  await sync(a, exchange);
  const [conflict] = a.conflicts();
  expect(readFileSync(file(0), "utf8")).toBe(readFileSync(file(1), "utf8"));
  expect(conflict.ops.map((o) => o.value).sort()).toEqual([
    "t:left\n",
    "t:right\n",
  ]);
  expect(conflict.branches).toEqual(b.conflicts()[0].branches);
  expect(() => a.resolve(conflict.key, [], "oops")).toThrow("stale_conflict");
  a.resolve(conflict.key, conflict.branches, "t:both\n");
  await sync(a, exchange);
  await sync(b, exchange);
  b.close();
  const reopened = create(1, notes(1));
  expect((await sync(reopened, exchange)).received).toBe(0);
  expect(reopened.conflicts()).toEqual([]);
  expect(readFileSync(file(1), "utf8")).toBe("both\n");
  rmSync(file(0));
  await sync(a, exchange);
  await sync(reopened, exchange);
  expect(notes(1).scan()).toEqual({});
});
test("SQLite physical databases: natural key idempotence, local column excluded, independent updates and deletion", async () => {
  const { create, exchange, root } = setup();
  const tables = [
    {
      name: "calls",
      keys: ["session_id", "call_id"],
      columns: ["session_id", "call_id", "title", "output"],
    },
  ];
  function db(i: number) {
    const path = join(root, `data${i}.db`);
    const sql = new Database(path);
    cleanup.push(() => sql.close());
    sql.exec(
      `CREATE TABLE calls(session_id TEXT,call_id TEXT,title TEXT,output TEXT,local TEXT DEFAULT 'private',PRIMARY KEY(session_id,call_id))`,
    );
    const r = create(i, new SQLiteAdapter(path, tables));
    return { sql, r, read: () => sql.query("select * from calls").all() };
  }
  const a = db(0),
    b = db(1);
  a.sql.exec(`INSERT INTO calls VALUES('s','call','tool','','host-only')`);
  await sync(a.r, exchange);
  await sync(b.r, exchange);
  await sync(b.r, exchange);
  expect(b.read()).toEqual([
    {
      session_id: "s",
      call_id: "call",
      title: "tool",
      output: "",
      local: "private",
    },
  ]);
  a.sql.exec(`UPDATE calls SET title='renamed'`);
  b.sql.exec(`UPDATE calls SET output='done'`);
  await sync(a.r, exchange);
  await sync(b.r, exchange);
  await sync(a.r, exchange);
  expect(a.read()).toEqual([
    {
      session_id: "s",
      call_id: "call",
      title: "renamed",
      output: "done",
      local: "host-only",
    },
  ]);
  b.sql.exec("DELETE FROM calls");
  await sync(b.r, exchange);
  await sync(a.r, exchange);
  expect(a.read()).toEqual([]);
});
test("Signed snapshot with source offline, missing predecessor, replay and damaged block", () => {
  const { create, notes, root } = setup(),
    a = create(0, notes(0)),
    b = create(1, notes(1)),
    c = create(2, notes(2));
  writeFileSync(join(root, "notes0", "a.md"), "one");
  const snapshot = a.snapshot();
  writeFileSync(join(root, "notes0", "a.md"), "two");
  a.capture();
  const [first, last] = [...a.outbox()];
  a.close();
  expect(() => b.receive(last.data)).toThrow("missing_dependency");
  expect(b.status().vector).toEqual({});
  const damaged = new Uint8Array(snapshot);
  damaged[damaged.length - 1] ^= 1;
  expect(() => b.receive(damaged)).toThrow();
  b.receive(snapshot);
  b.receive(last.data);
  expect(b.receive(last.data)).toBe(false);
  c.receive(first.data);
  c.receive(last.data);
  expect(notes(1).scan()).toEqual(notes(2).scan());
  expect(b.status().vector).toEqual(c.status().vector);
});
test("Interrupted adapter write resumes from durable intent without reapplying remote operations", () => {
  const { create, notes, root } = setup(),
    a = create(0, notes(0)),
    target = notes(1);
  writeFileSync(join(root, "notes0", "a.md"), "survive");
  a.capture();
  const b = create(1, {
    scan: () => target.scan(),
    apply() {
      throw Error("interrupted");
    },
  });
  const data = [...a.outbox()][0].data;
  expect(() => b.receive(data)).toThrow("interrupted");
  expect(b.status().pendingApply).toBe(true);
  b.close();
  const again = create(1, target);
  expect(again.receive(data)).toBe(false);
  expect(target.scan()["a.md"]).toBe("t:survive");
});
test("Hosted HTTP: authenticated upload, stop both sender and server, restart, fresh client recovers", async () => {
  const { create, notes, root } = setup(),
    a = create(0, notes(0), "hosted"),
    b = create(1, notes(1), "hosted");
  const adminToken = generateKey(),
    token = generateKey(),
    dir = join(root, "relay");
  let server = await startServer({ dir, adminToken });
  cleanup.push(() => server.stop());
  const res = await fetch(`${server.url}/v1/spaces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      space: "qa",
      tokenHash: digest(token),
      maxBytes: 10485760,
      mode: "hosted",
    }),
  });
  expect(res.ok).toBe(true);
  writeFileSync(
    join(root, "notes0", "private.md"),
    "only clients should see this!",
  );
  const result = await sync(a, remote(server.url, "qa", token), {
    publishSnapshot: true,
  });
  expect(result.sent).toBe(1);
  a.close();
  await server.stop();
  server = await startServer({ dir, adminToken });
  await expect(
    remote(server.url, "qa", generateKey()).list(),
  ).rejects.toThrow();
  const target = remote(server.url, "qa", token);
  await sync(b, target, { bootstrap: result.snapshot });
  expect(notes(1).scan()["private.md"]).toBe("t:only clients should see this!");
  for (const block of await target.list())
    expect(Buffer.from(await target.get(block)).includes("only clients")).toBe(
      false,
    );
});
