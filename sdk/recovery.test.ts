import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "./replication.ts";

for (const modern of [false, true])
  test(`007 FR06 FR09 bounded want and partRead/1 peer=${modern}`, () => {
    const config = {
      scope: "P",
      transferId: "x",
      policyEpoch: 1,
      grantRef: "g",
      manualWant: true,
      partRead: true,
    };
    const a = sdk.createExchange({ ...config, role: "initiator" });
    const b = sdk.createExchange({
      ...config,
      role: "responder",
      partRead: modern,
      checkpointId: "cp",
      availableRanges: [{ actor: "a", fromInclusive: 1, throughInclusive: 20 }],
    });
    try {
      const send = (x: typeof a, y: typeof a) => {
        const m = x.next();
        if (m.action !== "send") throw Error(m.action);
        y.receive(m.frame);
        return m.envelopeType;
      };
      send(a, b);
      send(b, a);
      send(b, a);
      send(a, b);
      expect(a.next().action).toBe("idle");
      const ranges = [{ actor: "a", fromInclusive: 4, throughInclusive: 6 }];
      a.want(ranges, 1024);
      expect(send(a, b)).toBe("want");
      expect(b.next()).toEqual({ action: "need_local_ops", ranges, byteBudget: 1024 });
      const req = {
        checkpointId: "cp",
        manifestDigest: "a".repeat(64),
        partId: "p1",
        offset: 5,
        byteBudget: 3,
      };
      if (!modern) {
        expect(() => a.wantPart(req)).toThrow(sdk.FolioError);
        expect(a.next().action).toBe("idle");
        return;
      }
      expect(() => a.wantPart({ ...req, byteBudget: 0 })).toThrow();
      a.wantPart(req);
      expect(send(a, b)).toBe("wantPart");
      expect(b.next()).toEqual({ action: "need_part", ...req });
      expect(() => b.providePart(req, new Uint8Array(4))).toThrow();
      b.providePart(req, new Uint8Array([3, 4, 5]));
      expect(send(b, a)).toBe("chunk");
      expect(a.next()).toEqual({ action: "part", ...req, bytes: new Uint8Array([3, 4, 5]) });
    } finally {
      a.close();
      b.close();
    }
  });

for (const point of ["during_db_tx", "after_db_before_commit"])
  test(`007 FR06 split offline files, mixed manifest, restart ${point}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "folio-parts-"));
    const dbPath = join(root, "disk");
    const a = sdk.openSqliteHost({ actor: "a", dbPath: ":memory:" });
    let b = sdk.openSqliteHost({ actor: "b", dbPath });
    const key = sdk.generateKeyPair();
    const opts = { policyEpoch: 1, scope: "P", trustedSigners: [key.publicKey] };
    const cache = new Map<string, Uint8Array>();
    let recovery: ReturnType<typeof sdk.openCheckpointRecovery> | undefined;
    try {
      await a.write("P", [{ key: "gone", value: "old" }]);
      await b.applyRemoteBatch(
        "P",
        "init",
        a.readJournalRanges("P", [{ actor: "a", fromInclusive: 1, throughInclusive: 1 }]).envelopes
      );
      await a.write("P", [
        { key: "gone", value: null },
        { key: "doc", value: "v".repeat(500) },
      ]);
      const cp = a.exportCheckpoint("P", {
        chunkBytes: 128,
        signer: key.publicKey,
        privateKey: key.privateKey,
        requiredBlocks: ["blob"],
      });
      const sources = ["A", "B"].map((ref) => ({ ref, partIds: [] as string[] }));
      cp.manifest.parts.forEach(({ partId }, i) => {
        sources[i % 2]!.partIds.push(partId);
        writeFileSync(join(root, `${i % 2}-${i}`), cp.parts.get(partId)!);
      });
      expect(cp.parts.size).toBeGreaterThan(2);
      expect(sdk.getDefaultLibrary().hasCapability(128n)).toBe(true);
      recovery = sdk.openCheckpointRecovery(cp.manifest, { ...opts, cache });
      const req = recovery.next(sources, 128)!;
      const bytes = readFileSync(join(root, "0-0"));
      expect(() => recovery!.receive({ ...req, manifestDigest: "0".repeat(64) }, bytes)).toThrow();
      expect(() => recovery!.receive(req, new Uint8Array(bytes.length))).toThrow();
      recovery.receive(req, bytes);
      expect(cache.size).toBe(1);
      recovery.close();
      await b.write("P", [{ key: "mine", value: "unsent" }], { targets: ["a"] });
      b.close();
      b = sdk.openSqliteHost({
        actor: "b",
        dbPath,
        crashHook(p) {
          if (p === point) throw Error("cut");
        },
      });
      recovery = sdk.openCheckpointRecovery(cp.manifest, { ...opts, cache });
      for (let steps = 0; steps < 100; steps++) {
        const r = recovery.next(sources, 47);
        if (!r) break;
        const i = cp.manifest.parts.findIndex((x) => x.partId === r.partId);
        expect(i).toBeGreaterThan(0);
        const src = r.sourceRef === "A" ? 0 : 1;
        expect(src).toBe(i % 2);
        const data = readFileSync(join(root, `${src}-${i}`));
        recovery.receive(r, data.subarray(r.offset, r.offset + r.byteBudget));
      }
      expect(cache.size).toBe(cp.parts.size);
      expect(() => recovery!.install(b, [])).toThrow(sdk.FolioError);
      expect(() => recovery!.install(b, ["blob"])).toThrow("cut");
      b.close();
      b = sdk.openSqliteHost({ actor: "b", dbPath });
      if (point === "during_db_tx") {
        expect(b.get("P", "gone")).toEqual(["old"]);
        recovery.install(b, ["blob"]);
      }
      expect(b.get("P", "gone")).toEqual([null]);
      expect(b.get("P", "mine")).toEqual(["unsent"]);
      expect(b.listOutbox("P")).toHaveLength(1);
      expect(b.vector("P")).toEqual({ a: 3, b: 1 });
    } finally {
      recovery?.close();
      a.close();
      b.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
