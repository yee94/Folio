import { test, expect } from "bun:test";
import { directory, remote, sync, type Exchange } from "./sync";
import { digest } from "./wire";
import type { Replica } from "./index";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("storage policy is enforced before touching target", async () => {
  let calls = 0;
  const host = {
    destination: "server",
    list: async () => {
      calls++;
      return [];
    },
  } as unknown as Exchange;
  for (const mode of ["peer", "journal", "local"]) {
    const r = { status: () => ({ mode }) } as unknown as Replica;
    await expect(sync(r, host, { publishSnapshot: true })).rejects.toThrow(
      /forbidden/,
    );
  }
  expect(calls).toBe(0);
  expect(() => remote("http://example.com", "qa", "token")).toThrow(
    "https_required",
  );
  expect(() => remote("https://example.com", "../other", "token")).toThrow(
    "invalid_endpoint",
  );
});
test("offline transport rejects changed bytes on read and duplicate retransmit does not add a file", async () => {
  const path = mkdtempSync(join(tmpdir(), "folio-media-"));
  try {
    const t = directory(path),
      data = Buffer.from("opaque bytes"),
      id = digest(data);
    await t.put("journal", id, data);
    await t.put("journal", id, data);
    expect(await t.list()).toEqual([
      { kind: "journal", id, size: data.length },
    ]);
    await expect(t.put("journal", id, Buffer.of(42))).rejects.toThrow(
      "invalid_hash",
    );
    const r = {
      status: () => ({ mode: "peer" }),
      has: () => false,
      capture: () => 0,
    } as unknown as Replica;
    await expect(
      sync(r, { ...t, get: async () => Buffer.alloc(data.length) }),
    ).rejects.toThrow("corrupt_block");
  } finally {
    rmSync(path, { force: true, recursive: true });
  }
});
