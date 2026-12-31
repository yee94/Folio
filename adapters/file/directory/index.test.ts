import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Adapter } from "../../../sdk/types.ts";
import {
  DirectoryAdapter,
  DirectoryAdapterError,
  buildConflictKey,
  isDatalessPlaceholderStat,
  validateFileKey,
} from "./index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "folio-file-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPosix: string, content: string | Uint8Array): string {
  const full = path.join(root, ...relPosix.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function readFile(root: string, relPosix: string): string {
  return fs.readFileSync(path.join(root, ...relPosix.split("/")), "utf8");
}

function exists(root: string, relPosix: string): boolean {
  return fs.existsSync(path.join(root, ...relPosix.split("/")));
}

function expectAdapterError(fn: () => unknown, expectedCode: string): DirectoryAdapterError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DirectoryAdapterError);
    expect((err as DirectoryAdapterError).code).toBe(expectedCode);
    return err as DirectoryAdapterError;
  }
  throw new Error(`Expected DirectoryAdapterError(${expectedCode}), but no error was thrown`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      // Restore permissions in case a test chmod'd a subdir to 0o000
      const fixPerms = (d: string): void => {
        try {
          fs.chmodSync(d, 0o700);
        } catch {}
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = path.join(d, e.name);
          if (e.isDirectory() && !e.isSymbolicLink()) {
            fixPerms(p);
          }
        }
      };
      fixPerms(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("DirectoryAdapter contract compliance", () => {
  test("satisfies Adapter interface with relative POSIX keys and UTF-8 content", () => {
    const dir = makeTempDir();
    writeFile(dir, "README.md", "# Hello\n\n世界 🚀\n");
    writeFile(dir, "nested/sub/note.markdown", "nested content\n");
    writeFile(dir, "UPPER.MD", "uppercase extension\n");

    const adapter: Adapter = new DirectoryAdapter(dir);
    const scanned = adapter.scan();

    expect(Object.keys(scanned)).toEqual(["README.md", "UPPER.MD", "nested/sub/note.markdown"]);
    expect(scanned["README.md"]).toBe("# Hello\n\n世界 🚀\n");
    expect(scanned["nested/sub/note.markdown"]).toBe("nested content\n");
    expect(scanned["UPPER.MD"]).toBe("uppercase extension\n");

    adapter.apply([
      { key: "notes/new.md", value: "created\n" },
      { key: "UPPER.MD", value: null },
    ]);

    const after = adapter.scan();
    expect(after).toEqual({
      "README.md": "# Hello\n\n世界 🚀\n",
      "nested/sub/note.markdown": "nested content\n",
      "notes/new.md": "created\n",
    });

    expect(adapter.merge?.("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")).toBe("A\nb\nC\n");
    expect(adapter.merge?.("a\nb\n", "A\nb\n", "a\nB\n")).toBeNull();

    adapter.close?.();
    // Idempotent close
    adapter.close?.();
    expectAdapterError(() => adapter.scan(), "ADAPTER_CLOSED");
    expectAdapterError(() => adapter.apply([]), "ADAPTER_CLOSED");
  });

  test("never reads, exposes, modifies, or erases unselected files and hidden directories", () => {
    const dir = makeTempDir();
    writeFile(dir, "doc.md", "hello\n");
    writeFile(dir, "image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
    writeFile(dir, "data.json", '{"keep":true}');
    writeFile(dir, "notes/todo.txt", "keep txt");
    writeFile(dir, ".hidden.md", "hidden markdown");
    writeFile(dir, ".git/README.md", "git internal");
    writeFile(dir, ".obsidian/workspace.md", "obsidian config");

    const adapter = new DirectoryAdapter(dir, { extensions: [".md"] });
    expect(adapter.scan()).toEqual({ "doc.md": "hello\n" });

    // Deleting a markdown file in notes/ must not touch notes/todo.txt
    writeFile(dir, "notes/temp.md", "temp");
    adapter.scan();
    adapter.apply([{ key: "notes/temp.md", value: null }]);

    expect(exists(dir, "notes/temp.md")).toBe(false);
    expect(readFile(dir, "notes/todo.txt")).toBe("keep txt");
    expect(readFile(dir, "data.json")).toBe('{"keep":true}');
    expect(readFile(dir, ".hidden.md")).toBe("hidden markdown");
    expect(readFile(dir, ".git/README.md")).toBe("git internal");
    expect(readFile(dir, ".obsidian/workspace.md")).toBe("obsidian config");

    // Attempting to apply changes to unselected paths must fail without mutating them
    expectAdapterError(() => adapter.apply([{ key: "data.json", value: null }]), "UNSELECTED_PATH");
    expectAdapterError(() => adapter.apply([{ key: ".hidden.md", value: "overwrite" }]), "UNSELECTED_PATH");
    expectAdapterError(() => adapter.apply([{ key: ".git/README.md", value: null }]), "UNSELECTED_PATH");
    expect(readFile(dir, "data.json")).toBe('{"keep":true}');
  });

  test("coalesces duplicate keys in a single apply batch (last write wins) and suppresses no-op writes", () => {
    const dir = makeTempDir();
    const adapter = new DirectoryAdapter(dir);

    adapter.apply([
      { key: "a.md", value: "first\n" },
      { key: "a.md", value: "second\n" },
      { key: "b.md", value: "temp\n" },
      { key: "b.md", value: null },
    ]);

    expect(adapter.scan()).toEqual({ "a.md": "second\n" });
    expect(exists(dir, "b.md")).toBe(false);

    // No-op suppression: re-applying identical content must not rewrite file (same inode + mtime)
    const statBefore = fs.lstatSync(path.join(dir, "a.md"));
    adapter.apply([{ key: "a.md", value: "second\n" }]);
    const statAfter = fs.lstatSync(path.join(dir, "a.md"));
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
  });

  test("handles empty files and large multi-chunk UTF-8 files cleanly", () => {
    const dir = makeTempDir();
    const large = Array.from({ length: 1200 }, (_, i) => `第 ${i} 行: Hello Markdown 🚀\n`).join("");
    writeFile(dir, "empty.md", "");
    writeFile(dir, "large.md", large);

    const adapter = new DirectoryAdapter(dir);
    expect(adapter.scan()).toEqual({
      "empty.md": "",
      "large.md": large,
    });
  });

  test("isDatalessPlaceholderStat never false-positives on Windows where stat.blocks is 0", () => {
    expect(isDatalessPlaceholderStat({ size: 1024, blocks: 0 }, "win32")).toBe(false);
    expect(isDatalessPlaceholderStat({ size: 0, blocks: 0 }, "win32")).toBe(false);
    expect(isDatalessPlaceholderStat({ size: 1024, blocks: 0 }, "darwin")).toBe(true);
    expect(isDatalessPlaceholderStat({ size: 1024, blocks: 8 }, "darwin")).toBe(false);
    expect(isDatalessPlaceholderStat({ size: 0, blocks: 0 }, "darwin")).toBe(false);
    expect(isDatalessPlaceholderStat({ size: 1024, blocks: 0 }, "linux")).toBe(true);
  });

  test("supports custom extensions and external stateDir", () => {
    const dir = makeTempDir();
    const stateDir = makeTempDir("folio-file-state-");
    writeFile(dir, "page.mdx", "# MDX\n");
    writeFile(dir, "skip.md", "ignored\n");

    const adapter = new DirectoryAdapter(dir, {
      extensions: [".mdx"],
      stateDir,
    });

    expect(adapter.scan()).toEqual({ "page.mdx": "# MDX\n" });
    expect(fs.existsSync(path.join(dir, ".folio-file"))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, "state.json"))).toBe(true);
  });
});

describe("Symlink, path traversal, UTF-8, and scan error protections", () => {
  test("rejects root directory when root itself is a symlink or missing or a file", () => {
    const realDir = makeTempDir();
    const parent = makeTempDir();
    const symlinkRoot = path.join(parent, "link-root");
    let createdSymlink = false;
    try {
      fs.symlinkSync(realDir, symlinkRoot, "dir");
      createdSymlink = true;
    } catch (err: unknown) {
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EPERM") {
        throw err;
      }
    }

    if (createdSymlink) {
      const adapterLink = new DirectoryAdapter(symlinkRoot);
      expectAdapterError(() => adapterLink.scan(), "SYMLINK_FORBIDDEN");
      expectAdapterError(() => adapterLink.apply([{ key: "a.md", value: "x" }]), "SYMLINK_FORBIDDEN");
    }

    const missingAdapter = new DirectoryAdapter(path.join(parent, "does-not-exist"));
    expectAdapterError(() => missingAdapter.scan(), "ROOT_UNAVAILABLE");

    const filePath = writeFile(parent, "regular.txt", "hi");
    const fileAdapter = new DirectoryAdapter(filePath);
    expectAdapterError(() => fileAdapter.scan(), "ROOT_UNAVAILABLE");
  });

  test("rejects traversal, absolute, backslash, drive-letter, control-char, and oversized keys atomically", () => {
    const dir = makeTempDir();
    const adapter = new DirectoryAdapter(dir);

    const invalidKeys: Array<[string, string]> = [
      ["", "INVALID_KEY"],
      ["/etc/passwd.md", "PATH_TRAVERSAL"],
      ["../escape.md", "PATH_TRAVERSAL"],
      ["a/../../escape.md", "PATH_TRAVERSAL"],
      ["a/./b.md", "PATH_TRAVERSAL"],
      ["a\\b.md", "PATH_TRAVERSAL"],
      ["C:note.md", "PATH_TRAVERSAL"],
      ["a//b.md", "INVALID_KEY"],
      ["dir/", "INVALID_KEY"],
      ["bad\0name.md", "INVALID_KEY"],
      ["bad\nname.md", "INVALID_KEY"],
      [`${"a".repeat(260)}.md`, "INVALID_KEY"],
      [".env.md", "UNSELECTED_PATH"],
      ["dir/.secret/a.md", "UNSELECTED_PATH"],
      ["local.db", "UNSELECTED_PATH"],
      [".md", "UNSELECTED_PATH"],
    ];

    for (const [badKey, code] of invalidKeys) {
      expectAdapterError(() => validateFileKey(badKey), code);
      // Batch validation must reject BEFORE applying any valid sibling change
      expectAdapterError(
        () =>
          adapter.apply([
            { key: "valid.md", value: "should not be written" },
            { key: badKey, value: "bad" },
          ]),
        code,
      );
      expect(exists(dir, "valid.md")).toBe(false);
    }
  });

  test("scan skips symlink files, symlink directories, and symlink loops without reading targets", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const secretFile = writeFile(outside, "secret.md", "TOP SECRET");
    writeFile(outside, "nested/outside.md", "OUTSIDE DIR");
    writeFile(root, "normal.md", "ok\n");

    try {
      fs.symlinkSync(secretFile, path.join(root, "link-file.md"), "file");
      fs.symlinkSync(outside, path.join(root, "link-dir"), "dir");
      fs.symlinkSync(root, path.join(root, "loop-dir"), "dir");
    } catch (err: unknown) {
      if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") {
        return; // Unprivileged Windows runner cannot create symlinks
      }
      throw err;
    }

    const adapter = new DirectoryAdapter(root);
    const scanned = adapter.scan();

    expect(scanned).toEqual({ "normal.md": "ok\n" });
    const report = adapter.getLastScanReport();
    expect(report.skippedSymlinks.sort()).toEqual(["link-dir", "link-file.md", "loop-dir"]);

    // apply must refuse to overwrite, delete, or traverse symlinks
    expectAdapterError(
      () => adapter.apply([{ key: "link-file.md", value: "pwned" }]),
      "SYMLINK_FORBIDDEN",
    );
    expectAdapterError(
      () => adapter.apply([{ key: "link-file.md", value: null }]),
      "SYMLINK_FORBIDDEN",
    );
    expectAdapterError(
      () => adapter.apply([{ key: "link-dir/escape.md", value: "pwned" }]),
      "SYMLINK_FORBIDDEN",
    );
    expect(readFile(outside, "secret.md")).toBe("TOP SECRET");
    expect(exists(outside, "escape.md")).toBe(false);
  });

  test("rejects file-vs-directory path conflicts in batch and on disk", () => {
    const dir = makeTempDir();
    const adapter = new DirectoryAdapter(dir);

    expectAdapterError(
      () =>
        adapter.apply([
          { key: "sub.md", value: "file" },
          { key: "sub.md/child.md", value: "child" },
        ]),
      "PATH_CONFLICT",
    );

    // Existing directory at target file path
    fs.mkdirSync(path.join(dir, "folder.md"));
    expectAdapterError(
      () => adapter.apply([{ key: "folder.md", value: "file" }]),
      "PATH_CONFLICT",
    );

    // Existing regular file at parent directory path
    writeFile(dir, "parent", "not a dir");
    expectAdapterError(
      () => adapter.apply([{ key: "parent/child.md", value: "file" }]),
      "PATH_CONFLICT",
    );
  });

  test("scan throws INVALID_UTF8 on invalid bytes instead of silently omitting file (prevents false deletes)", () => {
    const dir = makeTempDir();
    writeFile(dir, "good.md", "good\n");
    writeFile(dir, "corrupt.md", new Uint8Array([0xff, 0xfe, 0xfd]));

    const adapter = new DirectoryAdapter(dir);
    expectAdapterError(() => adapter.scan(), "INVALID_UTF8");
  });

  test("scan throws SCAN_IO_ERROR on unreadable subdirectory (prevents false deletes)", () => {
    if (process.platform === "win32") return; // Windows does not enforce POSIX chmod 0o000
    if (process.getuid && process.getuid() === 0) return; // root bypasses chmod 0o000
    const dir = makeTempDir();
    const sub = path.join(dir, "restricted");
    fs.mkdirSync(sub);
    writeFile(dir, "restricted/a.md", "hello\n");
    fs.chmodSync(sub, 0o000);

    const adapter = new DirectoryAdapter(dir);
    expectAdapterError(() => adapter.scan(), "SCAN_IO_ERROR");
  });
});

describe("External edit protection, T09 conflicts, renames, and deletion safety", () => {
  test("auto-merges non-overlapping external edits on apply without losing local changes", () => {
    const dir = makeTempDir();
    writeFile(dir, "note.md", "# Header\n\nPara 1\n\nPara 2\n\nPara 3\n");
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();

    // External editor modifies Para 1 while remote modifies Para 3
    writeFile(dir, "note.md", "# Header\n\nPara 1 (local edit)\n\nPara 2\n\nPara 3\n");
    adapter.apply([
      { key: "note.md", value: "# Header\n\nPara 1\n\nPara 2\n\nPara 3 (remote edit)\n" },
    ]);

    expect(readFile(dir, "note.md")).toBe(
      "# Header\n\nPara 1 (local edit)\n\nPara 2\n\nPara 3 (remote edit)\n",
    );
    expect(adapter.listConflicts()).toHaveLength(0);
  });

  test("creates deterministic conflict copy on overlapping external edit (same-paragraph rewrite)", () => {
    const dir = makeTempDir();
    writeFile(dir, "doc.md", "# Title\n\nOriginal paragraph\n");
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();

    const localEdit = "# Title\n\nLocal rewrite\n";
    const remoteEdit = "# Title\n\nRemote rewrite\n";
    writeFile(dir, "doc.md", localEdit);

    adapter.apply([{ key: "doc.md", value: remoteEdit }]);

    const conflictKey = buildConflictKey("doc.md", localEdit);
    expect(readFile(dir, "doc.md")).toBe(remoteEdit);
    expect(readFile(dir, conflictKey)).toBe(localEdit);

    const conflicts = adapter.listConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.reason).toBe("external-edit-conflict");
    expect(conflicts[0]!.conflictKey).toBe(conflictKey);
  });

  test("same-name concurrent creation preserves both copies deterministically", () => {
    const dir = makeTempDir();
    const adapter = new DirectoryAdapter(dir);
    adapter.scan(); // baseline: empty

    const localContent = "# Local new note\n";
    const remoteContent = "# Remote new note\n";
    writeFile(dir, "meeting.md", localContent);

    adapter.apply([{ key: "meeting.md", value: remoteContent }]);

    const conflictKey = buildConflictKey("meeting.md", localContent);
    expect(readFile(dir, "meeting.md")).toBe(remoteContent);
    expect(readFile(dir, conflictKey)).toBe(localContent);
    expect(adapter.listConflicts().some((c) => c.reason === "same-name-create")).toBe(true);
  });

  test("local rename detection preserves stable docId via inode and content-hash", () => {
    const dir = makeTempDir();
    writeFile(dir, "alpha.md", "unique alpha body\n");
    writeFile(dir, "beta.md", "unique beta body\n");
    const hasNonZeroInode = fs.lstatSync(path.join(dir, "alpha.md")).ino > 0;
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();

    const alphaId = adapter.getDocId("alpha.md");
    const betaId = adapter.getDocId("beta.md");
    expect(alphaId).toBeDefined();
    expect(betaId).toBeDefined();

    // Inode-preserving rename + edit
    fs.renameSync(path.join(dir, "alpha.md"), path.join(dir, "alpha-renamed.md"));
    fs.writeFileSync(path.join(dir, "alpha-renamed.md"), "unique alpha body\n+ appended\n");

    // Copy + delete (new inode, same content hash)
    writeFile(dir, "moved/beta-moved.md", "unique beta body\n");
    fs.unlinkSync(path.join(dir, "beta.md"));

    adapter.scan();
    if (hasNonZeroInode) {
      expect(adapter.getDocId("alpha-renamed.md")).toBe(alphaId);
    }
    expect(adapter.getDocId("moved/beta-moved.md")).toBe(betaId);

    const renames = adapter.getLastScanReport().renames;
    if (hasNonZeroInode) {
      expect(renames.find((r) => r.docId === alphaId)).toMatchObject({
        from: "alpha.md",
        to: "alpha-renamed.md",
        via: "inode",
      });
    }
    expect(renames.find((r) => r.docId === betaId)).toMatchObject({
      from: "beta.md",
      to: "moved/beta-moved.md",
      via: "content-hash",
    });
  });

  test("remote rename + concurrent local edit on old path merges cleanly and preserves docId", () => {
    const dir = makeTempDir();
    const base = "# Spec\n\nSection A\n\nSection B\n\nSection C\n";
    writeFile(dir, "draft.md", base);
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();
    const docId = adapter.getDocId("draft.md");

    // Local user edits Section A at draft.md
    writeFile(dir, "draft.md", "# Spec\n\nSection A (local)\n\nSection B\n\nSection C\n");

    // Remote renames draft.md -> final.md and edits Section C
    adapter.apply([
      { key: "draft.md", value: null },
      { key: "final.md", value: "# Spec\n\nSection A\n\nSection B\n\nSection C (remote)\n" },
    ]);

    expect(exists(dir, "draft.md")).toBe(false);
    expect(readFile(dir, "final.md")).toBe(
      "# Spec\n\nSection A (local)\n\nSection B\n\nSection C (remote)\n",
    );
    expect(adapter.getDocId("final.md")).toBe(docId);
    expect(adapter.listConflicts()).toHaveLength(0);
    expect(adapter.listRecovered()).toHaveLength(0);
  });

  test("remote rename + conflicting local edit on old path preserves both via conflict copy", () => {
    const dir = makeTempDir();
    const base = "line 1\nline 2\nline 3\nline 4\n";
    writeFile(dir, "old.md", base);
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();

    const local = "line 1 (local)\nline 2\nline 3\nline 4\n";
    const remote = "line 1 (remote)\nline 2\nline 3\nline 4\n";
    writeFile(dir, "old.md", local);

    adapter.apply([
      { key: "old.md", value: null },
      { key: "new.md", value: remote },
    ]);

    const conflictKey = buildConflictKey("new.md", local);
    expect(exists(dir, "old.md")).toBe(false);
    expect(readFile(dir, "new.md")).toBe(remote);
    expect(readFile(dir, conflictKey)).toBe(local);
    expect(adapter.listConflicts().some((c) => c.reason === "rename-edit-conflict")).toBe(true);
  });

  test("case-only rename on case-insensitive FS preserves file with exact target casing", () => {
    const dir = makeTempDir();
    writeFile(dir, "notes/readme.md", "# Title\n\nBody\n");
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();
    const docId = adapter.getDocId("notes/readme.md");

    // Local edits Body while remote renames readme.md -> README.md
    writeFile(dir, "notes/readme.md", "# Title\n\nBody local edit\n");

    adapter.apply([
      { key: "notes/readme.md", value: null },
      { key: "notes/README.md", value: "# Title\n\nBody\n" },
    ]);

    const entries = fs.readdirSync(path.join(dir, "notes"));
    expect(entries).toEqual(["README.md"]);
    expect(readFile(dir, "notes/README.md")).toBe("# Title\n\nBody local edit\n");
    expect(adapter.getDocId("notes/README.md")).toBe(docId);
    expect(adapter.scan()).toEqual({ "notes/README.md": "# Title\n\nBody local edit\n" });
  });

  test("delete vs concurrent external edit hides main path and saves full edit to durable recovery", () => {
    const dir = makeTempDir();
    writeFile(dir, "journal/day1.md", "initial draft\n");
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();

    // Local user adds valuable notes offline
    const unsavedLocal = "initial draft\nimportant offline thought\n";
    writeFile(dir, "journal/day1.md", unsavedLocal);

    // Remote deletes journal/day1.md
    adapter.apply([{ key: "journal/day1.md", value: null }]);

    // Main view hides the deleted file and cleans empty dir
    expect(exists(dir, "journal/day1.md")).toBe(false);
    expect(fs.existsSync(path.join(dir, "journal"))).toBe(false);

    // Local edit is durably recoverable across restart
    const adapter2 = new DirectoryAdapter(dir);
    const recovered = adapter2.listRecovered();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.key).toBe("journal/day1.md");
    expect(recovered[0]!.reason).toBe("delete-vs-external-edit");
    expect(recovered[0]!.content).toBe(unsavedLocal);

    // Explicit restore brings content back
    const restoredKey = adapter2.restoreRecovered(recovered[0]!.id);
    expect(restoredKey).toBe("journal/day1.md");
    expect(readFile(dir, "journal/day1.md")).toBe(unsavedLocal);
    expect(adapter2.listRecovered()).toHaveLength(0);
  });

  test("cloud placeholders (.icloud, sparse/dataless, custom hook) never emit false deletes", () => {
    const dir = makeTempDir();
    writeFile(dir, "icloud-doc.md", "icloud baseline\n");
    writeFile(dir, "dataless-doc.md", "dataless baseline\n");
    writeFile(dir, "hook-doc.md", "hook baseline\n");

    let hookEvicted = false;
    const adapter = new DirectoryAdapter(dir, {
      isCloudPlaceholder: (key) => hookEvicted && key === "hook-doc.md",
    });
    adapter.scan();

    // 1. Evict icloud-doc.md -> replaced by .icloud-doc.md.icloud
    fs.unlinkSync(path.join(dir, "icloud-doc.md"));
    writeFile(dir, ".icloud-doc.md.icloud", "bplist00placeholder");

    // 2. Evict brand-new never-downloaded .never-seen.md.icloud
    writeFile(dir, ".never-seen.md.icloud", "bplist00placeholder");

    // 3. Evict dataless-doc.md -> sparse file (size > 0, blocks === 0) on POSIX
    const checkPosixDataless = process.platform !== "win32";
    if (checkPosixDataless) {
      const datalessPath = path.join(dir, "dataless-doc.md");
      fs.unlinkSync(datalessPath);
      const fd = fs.openSync(datalessPath, "w");
      fs.ftruncateSync(fd, 8192);
      fs.closeSync(fd);
    }

    // 4. Flag hook-doc.md via custom cloud placeholder predicate
    hookEvicted = true;

    const scanned = adapter.scan();
    expect(scanned["icloud-doc.md"]).toBe("icloud baseline\n");
    expect(scanned["dataless-doc.md"]).toBe("dataless baseline\n");
    expect(scanned["hook-doc.md"]).toBe("hook baseline\n");
    expect(scanned["never-seen.md"]).toBeUndefined();

    const report = adapter.getLastScanReport();
    const expectedPreserved = checkPosixDataless
      ? ["dataless-doc.md", "hook-doc.md", "icloud-doc.md"]
      : ["hook-doc.md", "icloud-doc.md"];
    expect(report.preservedPlaceholders.sort()).toEqual(expectedPreserved);
    expect(report.skippedUndownloadedPlaceholders).toEqual(["never-seen.md"]);
  });
});

describe("Crash recovery, write-ahead intent journal, and state resilience", () => {
  test("recovers cleanly after crash right after writing intent (before temp write)", () => {
    const dir = makeTempDir();
    writeFile(dir, "a.md", "v1\n");
    const init = new DirectoryAdapter(dir);
    init.scan();

    const crashing = new DirectoryAdapter(dir, {
      onCrashHook: (phase) => {
        if (phase === "after-intent") throw new Error("SIMULATED_CRASH_AFTER_INTENT");
      },
    });
    expect(() => crashing.apply([{ key: "a.md", value: "v2\n" }])).toThrow(
      "SIMULATED_CRASH_AFTER_INTENT",
    );
    // File not yet updated on disk, intent exists
    expect(readFile(dir, "a.md")).toBe("v1\n");

    const restarted = new DirectoryAdapter(dir);
    const report = restarted.recover();
    expect(report.recovered).toBe(true);
    expect(report.replayedOps).toBe(1);
    expect(readFile(dir, "a.md")).toBe("v2\n");
    expect(restarted.scan()).toEqual({ "a.md": "v2\n" });
  });

  test("recovers cleanly after crash right after temp write (before atomic rename) and cleans temp file", () => {
    const dir = makeTempDir();
    writeFile(dir, "doc.md", "old\n");
    new DirectoryAdapter(dir).scan();

    const crashing = new DirectoryAdapter(dir, {
      onCrashHook: (phase) => {
        if (phase === "after-temp-write") throw new Error("SIMULATED_CRASH_AFTER_TEMP");
      },
    });
    expect(() => crashing.apply([{ key: "doc.md", value: "new\n" }])).toThrow(
      "SIMULATED_CRASH_AFTER_TEMP",
    );

    // Temp file exists before recovery
    expect(fs.readdirSync(dir).some((n) => n.startsWith(".folio-tmp-"))).toBe(true);

    const restarted = new DirectoryAdapter(dir);
    const scanned = restarted.scan();
    expect(scanned).toEqual({ "doc.md": "new\n" });
    expect(restarted.getLastScanReport().recoveredFromIntent).toBe(true);
    // Orphaned temp file must be cleaned up
    expect(fs.readdirSync(dir).some((n) => n.startsWith(".folio-tmp-"))).toBe(false);
  });

  test("recovers cleanly after crash right after atomic rename (before state confirmation) without rewriting", () => {
    const dir = makeTempDir();
    writeFile(dir, "doc.md", "v1\n");
    new DirectoryAdapter(dir).scan();

    const crashing = new DirectoryAdapter(dir, {
      onCrashHook: (phase) => {
        if (phase === "after-rename") throw new Error("SIMULATED_CRASH_AFTER_RENAME");
      },
    });
    expect(() => crashing.apply([{ key: "doc.md", value: "v2\n" }])).toThrow(
      "SIMULATED_CRASH_AFTER_RENAME",
    );

    expect(readFile(dir, "doc.md")).toBe("v2\n");
    const statBeforeRecover = fs.lstatSync(path.join(dir, "doc.md"));

    const restarted = new DirectoryAdapter(dir);
    const report = restarted.recover();
    expect(report.recovered).toBe(true);
    expect(report.confirmedAlreadyApplied).toBe(1);
    expect(report.replayedOps).toBe(0);

    // Must NOT rewrite already-committed file (no writeback loop / mtime churn)
    const statAfterRecover = fs.lstatSync(path.join(dir, "doc.md"));
    expect(statAfterRecover.ino).toBe(statBeforeRecover.ino);
    expect(statAfterRecover.mtimeMs).toBe(statBeforeRecover.mtimeMs);
  });

  test("handles external edit occurring AFTER a crash before recovery (mergeable and conflicting)", () => {
    // 1. Mergeable post-crash edit
    const dir1 = makeTempDir();
    writeFile(dir1, "doc.md", "line1\nline2\nline3\n");
    new DirectoryAdapter(dir1).scan();

    const crash1 = new DirectoryAdapter(dir1, {
      onCrashHook: (phase) => {
        if (phase === "after-intent") throw new Error("CRASH");
      },
    });
    expect(() => crash1.apply([{ key: "doc.md", value: "line1\nline2\nline3 (remote)\n" }])).toThrow("CRASH");

    // External editor edits line1 while crashed
    writeFile(dir1, "doc.md", "line1 (local)\nline2\nline3\n");

    const rec1 = new DirectoryAdapter(dir1);
    rec1.recover();
    expect(readFile(dir1, "doc.md")).toBe("line1 (local)\nline2\nline3 (remote)\n");

    // 2. Conflicting post-crash edit
    const dir2 = makeTempDir();
    writeFile(dir2, "doc.md", "same\n");
    new DirectoryAdapter(dir2).scan();

    const crash2 = new DirectoryAdapter(dir2, {
      onCrashHook: (phase) => {
        if (phase === "after-intent") throw new Error("CRASH");
      },
    });
    expect(() => crash2.apply([{ key: "doc.md", value: "remote\n" }])).toThrow("CRASH");
    writeFile(dir2, "doc.md", "local\n");

    const rec2 = new DirectoryAdapter(dir2);
    const report2 = rec2.recover();
    expect(report2.conflictsCreated).toBe(1);
    expect(readFile(dir2, "doc.md")).toBe("remote\n");
    expect(readFile(dir2, buildConflictKey("doc.md", "local\n"))).toBe("local\n");
  });

  test("recovers from corrupt state.json using backup and quarantines corrupt intent.json", () => {
    const dir = makeTempDir();
    writeFile(dir, "a.md", "v1\n");
    const adapter = new DirectoryAdapter(dir);
    adapter.scan();
    const originalDocId = adapter.getDocId("a.md");

    // Second write generates state.json.bak
    adapter.apply([{ key: "a.md", value: "v2\n" }]);

    // Corrupt primary state.json and write corrupt intent.json
    fs.writeFileSync(path.join(dir, ".folio-file", "state.json"), "{corrupt json");
    fs.writeFileSync(path.join(dir, ".folio-file", "intent.json"), "{bad intent");

    const restarted = new DirectoryAdapter(dir);
    const report = restarted.recover();
    expect(report.restoredStateFromBackup).toBe(true);
    expect(report.corruptedIntentQuarantined).toBeDefined();
    expect(restarted.getDocId("a.md")).toBe(originalDocId);
    expect(restarted.scan()).toEqual({ "a.md": "v2\n" });
  });
});
