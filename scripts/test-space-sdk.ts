import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Folio } from "../sdk";
import { Database } from "bun:sqlite";

const temp = mkdtempSync(join(tmpdir(), "folio-space-sdk-"));
const [a, b, exchange] = ["a", "b", "exchange"].map((name) => join(temp, name));
const executable = resolve(
  process.platform === "win32" ? "build/folio-file.exe" : "build/folio-file",
);
const options = { executable, target: { exchange } };
try {
  for (const dir of [a, b, exchange]) mkdirSync(dir);
  const first = await Folio.file.create(a, options);
  assert.equal((await first.status()).limitKiB, 0);
  assert.equal((await first.setBandwidth(512)).limitKiB, 512);
  await assert.rejects(first.setBandwidth(1.25), /invalid_limit_kib/);
  assert.equal((await first.status()).limitKiB, 512);
  const pk = await Folio.file.request(b, options);
  const ticket = join(temp, "new.folio-invite");
  await first.invite(pk, ticket);
  assert.deepEqual((await first.devices()).issued, [pk]);
  const other = await Folio.file.join(b, ticket, { ...options, limitKiB: 64 });
  writeFileSync(join(a, "photo.png"), Buffer.of(0, 255, 1));
  const stages: string[] = [];
  const stopThrowing = first.observe(() => { throw Error("observer failed"); });
  const events: import("../sdk").SyncProgress[] = [];
  const unsubscribe = first.observe(event => { events.push(event); });
  first.observe((e) => stages.push(e.state));
  const snapshot = await first.snapshot();
  unsubscribe();
  stopThrowing();
  assert.ok(events.length > 1);
  assert.ok(events.every((e, i) => e.seq === i + 1 && e.item === undefined && Object.isFrozen(e)));
  await first.sync();
  assert.ok(stages.length > events.length);
  assert.equal(stages.at(-1), "completed");
  assert.ok(snapshot.snapshot);
  await other.restore(snapshot.snapshot);
  assert.deepEqual(readFileSync(join(b, "photo.png")), Buffer.of(0, 255, 1));
  first.close();
  other.close();
  const reopened = await Folio.file.open(b, options);
  assert.equal((await reopened.status()).limitKiB, 64);
  await reopened.setBandwidth(0);
  assert.equal((await reopened.status()).limitKiB, 0);
  assert.equal((await reopened.sync()).received, 0);
  reopened.close();

  const dbPaths = [join(temp, "a.db"), join(temp, "b.db")];
  for (const file of dbPaths) {
    const db = new Database(file);
    db.exec(
      "CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT, private TEXT)",
    );
    if (file === dbPaths[0])
      db.exec("INSERT INTO notes VALUES ('k','shared','local')");
    db.close();
  }
  const sql = {
    ...options,
    executable: resolve(
      "build/folio-sqlite" + (process.platform === "win32" ? ".exe" : ""),
    ),
  };
  const owner = await Folio.sqlite.create(dbPaths[0], {
    ...sql,
    limitKiB: 1024,
    tables: ["notes"],
    columns: ["id", "title"],
  });
  const sqlTicket = join(temp, "sql.folio-invite");
  await owner.invite(await Folio.sqlite.request(dbPaths[1], sql), sqlTicket);
  const member = await Folio.sqlite.join(dbPaths[1], sqlTicket, sql);
  assert.equal((await owner.status()).limitKiB, 1024);
  assert.equal((await member.status()).limitKiB, 0);
  await owner.sync();
  await member.sync();
  owner.close();
  member.close();
  const result = new Database(dbPaths[1]);
  assert.deepEqual(result.query("SELECT * FROM notes").values(), [
    ["k", "shared", null],
  ]);
  result.close();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
