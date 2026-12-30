import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";

const image = process.env.FOLIO_IMAGE || "folio-server:ci";
const suffix = randomBytes(6).toString("hex");
const name = `folio-client-${suffix}`;
const root = mkdtempSync(join(tmpdir(), "folio-client-"));
const run = (cmd: string[], cwd = root) => {
  const result = Bun.spawnSync(cmd, { cwd });
  if (result.exitCode)
    throw Error(
      `${cmd[0]} ${cmd[1]}: ${result.stderr.toString().slice(0, 500)}`,
    );
  return result.stdout.toString().trim();
};
const docker = (...args: string[]) => run(["docker", ...args]);
const cli = (...args: string[]) =>
  JSON.parse(
    run([process.execPath, join(import.meta.dir, "../cli/main.ts"), ...args]),
  );
const path = (file: string) => join(root, file);
function ready() {
  const endpoint = "http://" + docker("port", name, "8080/tcp").split("\n")[0];
  run([
    "curl",
    "--retry",
    "5",
    "--retry-all-errors",
    "--retry-connrefused",
    "-fsS",
    endpoint + "/readyz",
  ]);
  return endpoint;
}
const credentials = path("admin");
writeFileSync(credentials, randomBytes(32).toString("hex"), { mode: 0o444 });
const tables = [{ name: "calls", keys: ["id"], columns: ["id", "title"] }];
writeFileSync(path("tables.json"), JSON.stringify(tables));
const hashes: Record<string, string> = {};
const kinds = ["markdown", "sqlite"] as const;
try {
  docker("volume", "create", name);
  docker("volume", "create", name + "-keys");
  const provision = Bun.spawnSync(
    [
      "docker",
      "run",
      "--rm",
      "-i",
      "--user",
      "0:0",
      "-v",
      `${name}-keys:/keys`,
      image,
      "sh",
      "-ec",
      "umask 077; cat > /keys/admin; chown 1000:1000 /keys/admin",
    ],
    { stdin: readFileSync(credentials) },
  );
  assert.equal(provision.exitCode, 0);
  docker(
    "run",
    "-d",
    "--name",
    name,
    "-v",
    `${name}:/data`,
    "-v",
    `${name}-keys:/keys:ro`,
    "-e",
    "FOLIO_ADMIN_TOKEN_FILE=/keys/admin",
    "-e",
    "FOLIO_ADMIN_HOST=0.0.0.0",
    "-e",
    "FOLIO_ADMIN_PORT=8081",
    "-p",
    "127.0.0.1::8080",
    "-p",
    "127.0.0.1::8081",
    image,
  );
  const url = ready(),
    admin = "http://" + docker("port", name, "8081/tcp").split("\n")[0];
  for (const kind of kinds) {
    for (const side of ["a", "b"]) {
      const dest = kind + side,
        cfg = dest + ".json";
      if (kind === "markdown") {
        mkdirSync(path(dest));
        if (side === "a") writeFileSync(path(dest + "/测试.md"), suffix);
      } else {
        const db = new Database(path(dest));
        db.exec(
          "CREATE TABLE calls(id TEXT PRIMARY KEY,title TEXT,local TEXT DEFAULT NULL)",
        );
        if (side === "a")
          db.run("INSERT INTO calls VALUES(?,?,?)", [
            "1",
            suffix,
            "never transmit",
          ]);
        db.close();
      }
      const pub = cli(
        "init",
        cfg,
        kind,
        kind,
        dest,
        ...(kind === "sqlite" ? ["tables.json"] : []),
        ...(side === "b" ? ["--join", kind + "a.json"] : []),
      );
      const settings = JSON.parse(readFileSync(path(cfg), "utf8"));
      writeFileSync(
        path(cfg),
        JSON.stringify({ ...settings, mode: "hosted", url }),
      );
      if (side === "b") writeFileSync(path("peer.json"), JSON.stringify(pub));
    }
    const first = kind + "a.json";
    cli("trust", first, "peer.json");
    cli("provision", first, "admin", admin);
    const result = cli("sync", first, "--server", "--snapshot");
    assert.equal(result.sent, 1);
    assert.ok(result.snapshot);
    hashes[kind] = result.snapshot;
  }
  docker("restart", name);
  const endpoint = ready();
  for (const kind of kinds) {
    const dest = kind + "b",
      cfg = dest + ".json";
    const settings = JSON.parse(readFileSync(path(cfg), "utf8"));
    writeFileSync(path(cfg), JSON.stringify({ ...settings, url: endpoint }));
    const result = cli("sync", cfg, "--server", "--bootstrap", hashes[kind]);
    assert.equal(result.received, 0);
    assert.equal(result.missing, 0);
    if (kind === "markdown")
      assert.equal(readFileSync(path(dest + "/测试.md"), "utf8"), suffix);
    else {
      const db = new Database(path(dest));
      assert.deepEqual(db.query("SELECT * FROM calls").all(), [
        { id: "1", title: suffix, local: null },
      ]);
      db.close();
    }
    console.log(
      `${kind}: separate clients, Docker restart, signed snapshot, no history replay OK`,
    );
  }
} finally {
  Bun.spawnSync(["docker", "rm", "-f", name]);
  Bun.spawnSync(["docker", "volume", "rm", name, name + "-keys"]);
  rmSync(root, { recursive: true, force: true });
}
