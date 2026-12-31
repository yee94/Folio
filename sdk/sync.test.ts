import { test, expect } from "bun:test";
import {
  directory,
  remote,
  sync,
  type Exchange,
  type SyncProgress,
} from "./sync";
import { digest } from "./wire";
import type { Replica } from "./replica";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("ETA needs a sample and terminal events distinguish partial, failed and cancelled runs", async () => {
  const data = Buffer.from("opaque");
  const replica = {
    status: () => ({ mode: "peer" }),
    capture: () => 0,
    has: () => false,
    receive() {
      throw Error("missing_dependency");
    },
    outbox: () => [],
    outboxHashes: () => [],
  } as unknown as Replica;
  const exchange: Exchange = {
    destination: "device",
    list: async () => [
      { kind: "journal", id: digest(data), size: data.length },
    ],
    async get() {
      await Bun.sleep(270);
      return data;
    },
    async put() {},
  };
  const events: SyncProgress[] = [];
  const onProgress = (e: SyncProgress) => {
    events.push(e);
  };
  expect((await sync(replica, exchange, { onProgress })).missing).toBe(1);
  expect(events[0].etaMs).toBeNull();
  expect(
    events.some((e) => e.action === "deferred" && (e.etaMs ?? 0) > 0),
  ).toBe(true);
  expect(events.at(-1)).toMatchObject({ state: "partial", etaMs: null });
  expect(events.every((e) => e.percent < 100)).toBe(true);
  await expect(
    sync(replica, exchange, { onProgress, signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(events.at(-1)?.state).toBe("cancelled");
  await expect(
    sync(
      replica,
      {
        ...exchange,
        async list() {
          throw Error("private address");
        },
      },
      { onProgress },
    ),
  ).rejects.toThrow("private address");
  expect(events.at(-1)).toMatchObject({
    state: "failed",
    stage: "list",
    etaMs: null,
  });
  expect(JSON.stringify(events)).not.toContain("private address");
});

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
