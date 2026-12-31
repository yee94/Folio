import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAdapter } from "./index";

test("directory files round-trip and invalid encodings never overwrite data", () => {
  const roots = Array.from({ length: 2 }, () =>
    mkdtempSync(join(tmpdir(), "folio-files-")),
  );
  try {
    const [a, b] = roots.map((root) => new FileAdapter(root));
    const items: Record<string, Buffer> = {
      "notes.txt": Buffer.from("b:AAA"),
      README: Buffer.from("hello"),
      "photo.png": Buffer.of(0, 255, 1, 0),
      "bom.txt": Buffer.from("\ufeffhi"),
      "file.ini": Buffer.from("\ufeff中文", "utf16le").swap16(),
    };
    for (const [k, v] of Object.entries(items))
      writeFileSync(join(roots[0], k), v);
    writeFileSync(join(roots[0], ".private"), "secret");
    const view = a.scan();
    expect(Object.keys(view).sort()).toEqual(Object.keys(items).sort());
    b.apply(Object.entries(view).map(([key, value]) => ({ key, value })));
    expect(b.scan()).toEqual(view);
    expect(() => b.apply([{ key: "photo.png", value: "b:invalid" }])).toThrow();
    for (const [k, v] of Object.entries(items))
      expect(readFileSync(join(roots[1], k))).toEqual(v);
    expect(b.merge("b:AAAA", "b:BBBB", "b:CCCC")).toBeNull();
    expect(b.merge("t:a\nb\nc", "t:A\nb\nc", "t:a\nb\nC")).toBe("t:A\nb\nC");
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});
