import { expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

for (const adapter of ["markdown", "sqlite"])
  test(`CLI cold processes exchange ${adapter} data`, () => {
    const root = mkdtempSync(join(tmpdir(), "folio-process-"));
    try {
      const run = (...args: string[]) => {
        const p = Bun.spawnSync(
          [process.execPath, join(import.meta.dir, "../cli/main.ts"), ...args],
          { cwd: root },
        );
        if (p.exitCode !== 0)
          throw Error(`${args[0]} failed: ${p.stderr.toString()}`);
        return JSON.parse(p.stdout.toString());
      };
      const args: string[] = [];
      if (adapter === "sqlite") {
        writeFileSync(
          join(root, "tables.json"),
          JSON.stringify([
            { name: "notes", keys: ["id"], columns: ["id", "title"] },
          ]),
        );
        args.push("tables.json");
        for (const name of ["a", "b"]) {
          const db = new Database(join(root, name));
          db.exec(
            "CREATE TABLE notes(id TEXT PRIMARY KEY,title TEXT NOT NULL)",
          );
          if (name === "a")
            db.exec("INSERT INTO notes VALUES('k','Hello 你好')");
          db.close();
        }
      } else {
        for (const d of ["a", "b"]) mkdirSync(join(root, d));
        writeFileSync(join(root, "a", "note.md"), "Hello 你好");
      }
      run("init", "a.json", "example", adapter, "a", ...args);
      expect(run("invite", "a.json", "invite.secret").containsSecrets).toBe(
        true,
      );
      const invitation = JSON.parse(
        readFileSync(join(root, "invite.secret"), "utf8"),
      );
      expect(Object.keys(invitation.identity)).toEqual(["publicKey"]);
      expect(invitation.path).toBeUndefined();
      const peer = run(
        "init",
        "b.json",
        "example",
        adapter,
        "b",
        ...args,
        "--join",
        "invite.secret",
      );
      writeFileSync(join(root, "b.pub"), JSON.stringify(peer));
      run("trust", "a.json", "b.pub");
      expect(run("sync", "a.json", "exchange").sent).toBe(1);
      expect(run("sync", "b.json", "exchange").received).toBe(1);
      expect(run("sync", "b.json", "exchange").received).toBe(0);
      if (adapter === "markdown")
        expect(readFileSync(join(root, "b", "note.md"), "utf8")).toBe(
          "Hello 你好",
        );
      else {
        const db = new Database(join(root, "b"));
        expect(db.query("select title from notes").get()).toEqual({
          title: "Hello 你好",
        });
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
