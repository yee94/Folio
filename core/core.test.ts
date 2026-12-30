import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FOLIO_ABI_MAJOR,
  FOLIO_ABI_MINOR,
  FOLIO_CAP_CHUNKED_READ,
  FOLIO_CAP_INSTANCE_TX,
  FOLIO_CAP_JSON_REDUCE,
  FOLIO_REQUIRED_CAPS,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioLibrary,
  getDefaultLibrary,
  loadFolioLibrary,
  openFolio,
  openFolioWithState,
  reduce,
  verifyAbiHandshake,
  type Op,
  type State,
} from "./index.ts";

function emptyState(scope: string): State {
  return { scope, vector: {}, heads: {} };
}

function mkOp(
  overrides: Partial<Op> & Pick<Op, "actor" | "seq" | "key" | "kind" | "value">
): Op {
  return {
    scope: overrides.scope ?? "space-1",
    actor: overrides.actor,
    seq: overrides.seq,
    deps: overrides.deps ?? (overrides.seq > 1 ? { [overrides.actor]: overrides.seq - 1 } : {}),
    key: overrides.key,
    kind: overrides.kind,
    value: overrides.value,
  };
}

describe("Folio Blood core causal MV reducer", () => {
  test("put, causal overwrite, and deterministic concurrent tips", () => {
    const opA = mkOp({ actor: "actor-a", seq: 1, key: "k", kind: "put", value: "va" });
    const opB = mkOp({ actor: "actor-b", seq: 1, key: "k", kind: "put", value: "vb" });
    const opA2 = mkOp({
      actor: "actor-a",
      seq: 2,
      deps: { "actor-a": 1 },
      key: "k",
      kind: "put",
      value: "va2",
    });

    const st1 = reduce(emptyState("space-1"), [opB, opA, opA2]);
    const st2 = reduce(emptyState("space-1"), [opA, opA2, opB]);

    expect(JSON.stringify(st1)).toBe(JSON.stringify(st2));
    expect(st1.vector).toEqual({ "actor-a": 2, "actor-b": 1 });
    expect(st1.heads["k"]).toHaveLength(2);
    expect(st1.heads["k"]![0]!.actor).toBe("actor-a");
    expect(st1.heads["k"]![0]!.seq).toBe(2);
    expect(st1.heads["k"]![0]!.value).toBe("va2");
    expect(st1.heads["k"]![1]!.actor).toBe("actor-b");
    expect(st1.heads["k"]![1]!.seq).toBe(1);
    expect(st1.heads["k"]![1]!.value).toBe("vb");
  });

  test("three-device offline convergence across delivery orders and partial/concurrent resolves", () => {
    const base = mkOp({ actor: "a", seq: 1, key: "doc", kind: "put", value: "v0" });
    const editA = mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "doc", kind: "delete", value: "" });
    const editB = mkOp({ actor: "b", seq: 1, deps: { a: 1 }, key: "doc", kind: "put", value: "b1" });
    const editC = mkOp({ actor: "c", seq: 1, deps: { a: 1 }, key: "doc", kind: "put", value: "c1" });

    // Concurrent delete + two puts keep all 3 tips
    const converged1 = reduce(emptyState("space-1"), [base, editC, editB, editA]);
    const converged2 = reduce(emptyState("space-1"), [base, editA, editC, editB]);
    expect(JSON.stringify(converged1)).toBe(JSON.stringify(converged2));
    expect(converged1.heads["doc"]!.map((o) => `${o.actor}:${o.seq}:${o.kind}`)).toEqual([
      "a:2:delete",
      "b:1:put",
      "c:1:put",
    ]);

    // Partial resolve by A observing a:2 and b:1 keeps unobserved c:1
    const resA = mkOp({
      actor: "a",
      seq: 3,
      deps: { a: 2, b: 1 },
      key: "doc",
      kind: "resolve",
      value: "resolved-ab",
    });
    // Concurrent resolve by B observing a:2 and b:1 (without seeing a:3 or c:1)
    const resB = mkOp({
      actor: "b",
      seq: 2,
      deps: { a: 2, b: 1 },
      key: "doc",
      kind: "resolve",
      value: "resolved-ba",
    });
    const afterConcurrentRes = reduce(converged1, [resB, resA]);
    expect(afterConcurrentRes.heads["doc"]!.map((o) => `${o.actor}:${o.seq}:${o.kind}`)).toEqual([
      "a:3:resolve",
      "b:2:resolve",
      "c:1:put",
    ]);

    // Final resolve observing all tips collapses to 1 tip
    const resFinal = mkOp({
      actor: "c",
      seq: 2,
      deps: { a: 3, b: 2, c: 1 },
      key: "doc",
      kind: "resolve",
      value: "final-value",
    });
    const finalState = reduce(afterConcurrentRes, [resFinal]);
    expect(finalState.heads["doc"]).toHaveLength(1);
    expect(finalState.heads["doc"]![0]!.value).toBe("final-value");
  });

  test("deps own counter must strictly equal seq - 1", () => {
    // seq=1 with deps[actor]=1 rejected
    expect(() =>
      reduce(emptyState("space-1"), [
        mkOp({ actor: "a", seq: 1, deps: { a: 1 }, key: "k", kind: "put", value: "v" }),
      ])
    ).toThrow(FolioError);

    // seq=1 with explicit deps[actor]=0 accepted (missing=0)
    const st1 = reduce(emptyState("space-1"), [
      mkOp({ actor: "a", seq: 1, deps: { a: 0 }, key: "k", kind: "put", value: "v1" }),
    ]);
    expect(st1.vector).toEqual({ a: 1 });

    // seq=2 missing own dep rejected
    expect(() =>
      reduce(st1, [
        mkOp({ actor: "a", seq: 2, deps: {}, key: "k", kind: "put", value: "v2" }),
      ])
    ).toThrow(FolioError);

    // seq=2 with deps[actor]=2 rejected
    expect(() =>
      reduce(st1, [
        mkOp({ actor: "a", seq: 2, deps: { a: 2 }, key: "k", kind: "put", value: "v2" }),
      ])
    ).toThrow(FolioError);

    // seq=0 rejected
    expect(() =>
      reduce(emptyState("space-1"), [
        mkOp({ actor: "a", seq: 0, deps: {}, key: "k", kind: "put", value: "v0" }),
      ])
    ).toThrow(FolioError);
  });

  test("arbitrary untrusted keys and values roundtrip without corruption or prototype pollution", () => {
    const weirdKeys = [
      "",
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "key:with:colons",
      "line1\nline2\t\"quoted\"\\backslash",
      "nul\u0000byte\u0001ctrl",
      "中文/日本語/한국어/🚀🔥",
    ];

    const ops: Op[] = weirdKeys.map((key, idx) => ({
      scope: "untrusted:scope/\"1\"",
      actor: "actor:weird:0",
      seq: idx + 1,
      deps: idx === 0 ? {} : { "actor:weird:0": idx },
      key,
      kind: "put",
      value: `val:${key}`,
    }));

    const st = reduce(emptyState("untrusted:scope/\"1\""), ops);
    expect(Object.getPrototypeOf(st.heads)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();

    for (const key of weirdKeys) {
      expect(Object.prototype.hasOwnProperty.call(st.heads, key)).toBe(true);
      expect(st.heads[key]).toHaveLength(1);
      expect(st.heads[key]![0]!.key).toBe(key);
      expect(st.heads[key]![0]!.value).toBe(`val:${key}`);
    }
  });

  test("scope safety and atomic whole-batch rejection on missing deps or gaps", () => {
    // Empty scope rejected
    expect(() => reduce(emptyState(""), [])).toThrow(FolioError);

    // Cross-scope op rejects whole batch
    const st0 = emptyState("tenant-a");
    expect(() =>
      reduce(st0, [
        mkOp({ scope: "tenant-a", actor: "a", seq: 1, key: "k1", kind: "put", value: "ok" }),
        mkOp({ scope: "tenant-b", actor: "b", seq: 1, key: "k2", kind: "put", value: "evil" }),
      ])
    ).toThrow(FolioError);

    // Missing causal dep rejects whole batch (T01 gap semantics: seq 9 before 8)
    const inst = openFolio("space-1");
    try {
      const op1 = mkOp({ actor: "a", seq: 1, key: "k1", kind: "put", value: "v1" });
      const op3Gap = mkOp({ actor: "a", seq: 3, deps: { a: 2 }, key: "k3", kind: "put", value: "v3" });
      const op2 = mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "k2", kind: "put", value: "v2" });

      // Submitting [op1, op3Gap] must fail atomically with ERR_MISSING_DEPS and leave committed vector empty
      let caught: FolioError | null = null;
      try {
        inst.submitBatch([op1, op3Gap]);
      } catch (err) {
        caught = err as FolioError;
      }
      expect(caught).toBeInstanceOf(FolioError);
      expect(caught!.code).toBe(FOLIO_STATUS.ERR_MISSING_DEPS);
      expect(inst.readProgress().progress.vector).toEqual({});
      expect(inst.readProgress().progress.pending).toBe(false);

      // Host retries ordered [op1, op2, op3Gap] -> succeeds
      inst.submitBatch([op1, op2, op3Gap]);
      inst.commit();
      expect(inst.readProgress().progress.vector).toEqual({ a: 3 });
      expect(inst.readProgress().progress.headKeys).toBe(3);
    } finally {
      inst.close();
    }
  });

  test("duplicate idempotency and equivocation detection", () => {
    const op1 = mkOp({ actor: "a", seq: 1, key: "k", kind: "put", value: "v1" });
    const st1 = reduce(emptyState("space-1"), [op1]);

    // Exact duplicate is idempotent
    const stDup = reduce(st1, [op1]);
    expect(JSON.stringify(stDup)).toBe(JSON.stringify(st1));

    // Equivocating duplicate on same key rejected
    expect(() =>
      reduce(st1, [mkOp({ actor: "a", seq: 1, key: "k", kind: "put", value: "tampered" })])
    ).toThrow(FolioError);

    // Equivocating duplicate on different key rejected
    expect(() =>
      reduce(st1, [mkOp({ actor: "a", seq: 1, key: "other", kind: "put", value: "v1" })])
    ).toThrow(FolioError);

    // Equivocating duplicate within same batch even after overwrite rejected
    const op2 = mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "k", kind: "put", value: "v2" });
    expect(() =>
      reduce(emptyState("space-1"), [
        op1,
        op2,
        mkOp({ actor: "a", seq: 1, key: "k", kind: "put", value: "tampered" }),
      ])
    ).toThrow(FolioError);
  });

  test("rejects malformed JSON, non-empty delete value, non-safe integers, and invalid UTF-8", () => {
    const lib = getDefaultLibrary();
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    const malformedInputs: Uint8Array[] = [
      enc.encode("not-json"),
      enc.encode("{}"),
      enc.encode('{"state":null,"ops":[]}'),
      enc.encode('{"state":{"scope":"s","vector":{},"heads":{}},"ops":"bad"}'),
      enc.encode('{"state":{"scope":"s","vector":{"a":1.5},"heads":{}},"ops":[]}'),
      enc.encode('{"state":{"scope":"s","vector":{"a":-1},"heads":{}},"ops":[]}'),
      enc.encode('{"state":{"scope":"s","vector":{"a":9007199254740992},"heads":{}},"ops":[]}'),
      enc.encode(
        JSON.stringify({
          state: emptyState("s"),
          ops: [{ scope: "s", actor: "a", seq: 1, deps: {}, key: "k", kind: "delete", value: "nonempty" }],
        })
      ),
      enc.encode(
        JSON.stringify({
          state: emptyState("s"),
          ops: [{ scope: "s", actor: "a", seq: 1, deps: {}, key: "k", kind: "unknown", value: "" }],
        })
      ),
      new Uint8Array([0xff, 0xfe, 0xfd]),
    ];

    for (const raw of malformedInputs) {
      const { bytes } = lib.reduceRaw(raw);
      const res = JSON.parse(dec.decode(bytes)) as { error?: string };
      expect(typeof res.error).toBe("string");
      expect(res.error!.length).toBeGreaterThan(0);
    }
  });
});

describe("Spec 004 C ABI acceptance (ABI01-ABI05)", () => {
  test("ABI01: stateless reduce and stateful instance produce identical canonical output", () => {
    const lib = getDefaultLibrary();
    expect(lib.abiMajor).toBe(FOLIO_ABI_MAJOR);
    expect(lib.abiMinor).toBe(FOLIO_ABI_MINOR);
    expect((lib.capabilities & FOLIO_REQUIRED_CAPS) === FOLIO_REQUIRED_CAPS).toBe(true);

    const ops: Op[] = [
      mkOp({ actor: "b", seq: 1, key: "k1", kind: "put", value: "b1" }),
      mkOp({ actor: "a", seq: 1, key: "k1", kind: "put", value: "a1" }),
      mkOp({ actor: "a", seq: 1, key: "k1", kind: "put", value: "a1" }), // duplicate
      mkOp({ actor: "c", seq: 1, deps: { a: 1 }, key: "k1", kind: "delete", value: "" }),
    ];

    const stateless = reduce(emptyState("space-1"), ops);

    const inst = openFolio("space-1");
    try {
      inst.submitBatch(ops);
      const staged = inst.readResult();
      inst.commit();
      const persisted = inst.readState();
      expect(JSON.stringify(staged.state)).toBe(JSON.stringify(stateless));
      expect(JSON.stringify(persisted.state)).toBe(JSON.stringify(stateless));
    } finally {
      inst.close();
    }
  });

  test("ABI02: rejects incompatible ABI major version, missing capabilities, or missing symbols with no fallback", () => {
    // 1. Handshake checks
    expect(() =>
      verifyAbiHandshake({ abiMajor: 2, abiMinor: 0, capabilities: FOLIO_REQUIRED_CAPS })
    ).toThrow(FolioAbiError);
    expect(() =>
      verifyAbiHandshake({
        abiMajor: 1,
        abiMinor: 0,
        capabilities: FOLIO_CAP_JSON_REDUCE, // missing INSTANCE_TX and CHUNKED_READ
      })
    ).toThrow(FolioAbiError);

    // 2. Nonexistent shared library path
    expect(() => loadFolioLibrary("/nonexistent/path/libfolio.dylib")).toThrow(FolioAbiError);

    // 3. Real compiled shared library with incompatible ABI major=99 (and missing symbols)
    const dir = mkdtempSync(join(tmpdir(), "folio-abi02-"));
    try {
      const ext = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";

      // Library missing required symbols
      const missingSrc = join(dir, "missing.c");
      const missingLib = join(dir, `libmissing.${ext}`);
      writeFileSync(missingSrc, "unsigned int folio_abi_major(void) { return 1; }\n");
      const flags=process.platform==='win32'?[]:['-fPIC'];
      // Windows locks a DLL while the importing process owns it, including a
      // failed dlopen with missing symbols. Let the fixture loader exit first.
      const rejection = (library: string) => {
        const probe=Bun.spawnSync([process.execPath,'-e',`
          import {loadFolioLibrary, FolioAbiError} from './core/index.ts';
          try { loadFolioLibrary(process.argv[1]); process.exit(1) }
          catch(error) { if(!(error instanceof FolioAbiError)) throw error; console.log(error.message) }
        `,library],{cwd:join(import.meta.dir,'..')});
        expect(probe.exitCode).toBe(0);
        return probe.stdout.toString();
      };
      const buildMissing = Bun.spawnSync(["clang", "-shared", ...flags, missingSrc, "-o", missingLib]);
      expect(buildMissing.exitCode).toBe(0);
      expect(rejection(missingLib)).toContain('Failed to load Folio native library');

      // Library with all symbols present but incompatible major version = 99
      const badMajorSrc = join(dir, "bad_major.c");
      const badMajorLib = join(dir, `libbadmajor.${ext}`);
      writeFileSync(
        badMajorSrc,
        `
        #include <stdint.h>
        #include <stddef.h>
        uint32_t folio_abi_major(void) { return 99; }
        uint32_t folio_abi_minor(void) { return 0; }
        uint64_t folio_capabilities(void) { return 7; }
        int32_t folio_reduce_json(const uint8_t *a, size_t b, uint8_t *c, size_t d, uint64_t *e) { (void)a;(void)b;(void)c;(void)d;(void)e; return 0; }
        int32_t folio_open(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;(void)c; return 0; }
        int32_t folio_open_with_state(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;(void)c; return 0; }
        int32_t folio_submit_batch(uint64_t a, const uint8_t *b, size_t c, uint64_t *d) { (void)a;(void)b;(void)c;(void)d; return 0; }
        int32_t folio_read_result(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return 0; }
        int32_t folio_commit(uint64_t a) { (void)a; return 0; }
        int32_t folio_abort(uint64_t a) { (void)a; return 0; }
        int32_t folio_read_state(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return 0; }
        int32_t folio_read_progress(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return 0; }
        int32_t folio_close(uint64_t a) { (void)a; return 0; }
        int32_t blood_thread_enter(void) { return 0; }
        void blood_thread_leave(void) {}
        int32_t blood_last_trap_code(void) { return 0; }
        const char *blood_last_trap_msg(void) { return ""; }
        int32_t blood_cdylib_last_trap(void) { return 0; }
        `.replace(/^        (?=(?:uint|int|void |const char))/gm, process.platform==='win32'?'        __declspec(dllexport) ':'        ')
      );
      const buildBadMajor = Bun.spawnSync(["clang", "-shared", ...flags, badMajorSrc, "-o", badMajorLib]);
      expect(buildBadMajor.exitCode).toBe(0);
      expect(rejection(badMajorLib)).toContain('Incompatible Folio ABI major version');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ABI03: buffer-too-small resize retry and chunked reading never re-execute or double-commit", () => {
    const lib = getDefaultLibrary();
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    // 1. Stateless probe/resize across 1B, 256B, and ~1 MiB values
    for (const valSize of [1, 256, 1024 * 1024]) {
      const value = "a".repeat(valSize);
      const payload = enc.encode(
        JSON.stringify({
          state: emptyState("s"),
          ops: [mkOp({ scope: "s", actor: "a", seq: 1, key: "big", kind: "put", value })],
        })
      );
      // Force initial buffer = 0 (NULL, 0) to guarantee BUFFER_TOO_SMALL probe + resize retry
      const res = lib.reduceRaw(payload, 0);
      expect(res.calls).toBe(2);
      const parsed = JSON.parse(dec.decode(res.bytes)) as { state: State };
      expect(parsed.state.heads["big"]![0]!.value.length).toBe(valSize);
    }

    // 2. Stateful chunked reading & single commit guarantee
    const inst = openFolio("space-1");
    try {
      const ops = [
        mkOp({ actor: "a", seq: 1, key: "k1", kind: "put", value: "v".repeat(512) }),
        mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "k2", kind: "put", value: "w".repeat(512) }),
      ];
      const { totalBytes } = inst.submitBatch(ops);
      expect(totalBytes).toBeGreaterThan(1000);

      // Read same buffered result multiple ways (resize vs 17-byte chunks vs 256-byte chunks)
      const fullRead = inst.readResult();
      const chunk17 = inst.readResult(17);
      const chunk256 = inst.readResult(256);

      expect(chunk17.chunks).toBeGreaterThan(50);
      expect(chunk256.chunks).toBeGreaterThan(3);
      expect(Buffer.from(chunk17.bytes).equals(Buffer.from(fullRead.bytes))).toBe(true);
      expect(Buffer.from(chunk256.bytes).equals(Buffer.from(fullRead.bytes))).toBe(true);

      // Still staged, not committed yet
      expect(inst.readProgress().progress.pending).toBe(true);
      expect(inst.readProgress().progress.committedBatches).toBe(0);
      expect(inst.readProgress().progress.vector).toEqual({});

      // Commit once -> committedBatches becomes 1, second commit returns ERR_NO_PENDING
      inst.commit();
      expect(inst.readProgress().progress.pending).toBe(false);
      expect(inst.readProgress().progress.committedBatches).toBe(1);
      expect(inst.readProgress().progress.vector).toEqual({ a: 2 });

      let secondCommitErr: FolioError | null = null;
      try {
        inst.commit();
      } catch (err) {
        secondCommitErr = err as FolioError;
      }
      expect(secondCommitErr).toBeInstanceOf(FolioError);
      expect(secondCommitErr!.code).toBe(FOLIO_STATUS.ERR_NO_PENDING);

      // Chunked state snapshot read matches full read byte-for-byte
      const snapFull = inst.readState();
      const snapChunked = inst.readState(64);
      expect(snapChunked.chunks).toBeGreaterThan(10);
      expect(Buffer.from(snapChunked.bytes).equals(Buffer.from(snapFull.bytes))).toBe(true);
    } finally {
      inst.close();
    }
  });

  test("ABI04: closed/stale handles rejected cleanly and reopened instance restores committed state", () => {
    const lib = getDefaultLibrary();
    const inst = openFolio("space-1");
    const rawHandle = inst.rawHandle;

    inst.submitBatch([mkOp({ actor: "a", seq: 1, key: "k1", kind: "put", value: "committed" })]);
    inst.commit();

    // Stage an uncommitted batch, then close without committing
    inst.submitBatch([
      mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "k2", kind: "put", value: "uncommitted" }),
    ]);
    const persistedBeforeClose = inst.readState().state;
    expect(persistedBeforeClose.vector).toEqual({ a: 1 });
    expect(persistedBeforeClose.heads["k2"]).toBeUndefined();

    inst.close();
    expect(inst.isClosed).toBe(true);

    // Every native call on stale handle returns FOLIO_ERR_INVALID_HANDLE without trapping
    const enc = new TextEncoder();
    expect(lib.rawSubmitBatch(rawHandle, enc.encode("[]")).status).toBe(
      FOLIO_STATUS.ERR_INVALID_HANDLE
    );
    expect(lib.rawCommit(rawHandle)).toBe(FOLIO_STATUS.ERR_INVALID_HANDLE);
    expect(lib.rawAbort(rawHandle)).toBe(FOLIO_STATUS.ERR_INVALID_HANDLE);
    expect(lib.rawCloseHandle(rawHandle)).toBe(FOLIO_STATUS.ERR_INVALID_HANDLE);
    expect(lib.rawReadChunk("state", rawHandle, 0, new Uint8Array(64)).status).toBe(
      FOLIO_STATUS.ERR_INVALID_HANDLE
    );
    expect(lib.rawReadChunk("result", rawHandle, 0, new Uint8Array(64)).status).toBe(
      FOLIO_STATUS.ERR_INVALID_HANDLE
    );
    expect(lib.rawReadChunk("progress", rawHandle, 0, new Uint8Array(64)).status).toBe(
      FOLIO_STATUS.ERR_INVALID_HANDLE
    );

    // Reopen from persisted state resumes cleanly from seq 1
    const reopened = openFolioWithState(persistedBeforeClose);
    try {
      expect(reopened.readProgress().progress.vector).toEqual({ a: 1 });
      reopened.submitBatch([
        mkOp({ actor: "a", seq: 2, deps: { a: 1 }, key: "k2", kind: "put", value: "recovered" }),
      ]);
      reopened.commit();
      expect(reopened.readProgress().progress.vector).toEqual({ a: 2 });
      expect(reopened.readState().state.heads["k2"]![0]!.value).toBe("recovered");
    } finally {
      reopened.close();
    }
  });

  test("ABI05: Bun Worker executes batch + large chunked snapshot while main event loop stays responsive", async () => {
    const workerUrl = new URL("./worker_harness.ts", import.meta.url).href;
    const worker = new Worker(workerUrl);

    // Track main event-loop responsiveness while worker runs native FFI
    let ticks = 0;
    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 5;
      if (lag > maxLagMs) {
        maxLagMs = lag;
      }
      lastTick = now;
      ticks += 1;
    }, 5);

    try {
      const result = await new Promise<{
        ok: boolean;
        error?: string;
        submitCalls: number;
        submittedBytes: number;
        snapshotBytes: number;
        snapshotChunks: number;
        headKeys: number;
        committedBatches: number;
        vectorSeq: number;
        submitMs: number;
        commitMs: number;
        readMs: number;
        totalMs: number;
        rssBytes: number;
      }>((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => reject(e);
        worker.postMessage({
          type: "run",
          scope: "yuri-workspace-1",
          opCount: 2000,
          valueSize: 512,
          chunkSize: 65536,
        });
      });

      expect(result.ok).toBe(true);
      expect(result.submitCalls).toBe(1);
      expect(result.headKeys).toBe(2000);
      expect(result.committedBatches).toBe(1);
      expect(result.vectorSeq).toBe(2000);
      expect(result.snapshotBytes).toBeGreaterThan(1024 * 1024);
      expect(result.snapshotChunks).toBeGreaterThan(15);
      // Event loop was not blocked
      expect(maxLagMs).toBeLessThan(200);

      console.info(
        `[ABI05] ops=2000 submitCalls=${result.submitCalls} snapBytes=${result.snapshotBytes} chunks=${result.snapshotChunks} ` +
          `submitMs=${result.submitMs.toFixed(2)} readMs=${result.readMs.toFixed(2)} totalMs=${result.totalMs.toFixed(2)} ` +
          `opsPerSec=${Math.round(2000 / (result.totalMs / 1000))} rssMB=${(result.rssBytes / 1048576).toFixed(1)} mainTicks=${ticks} maxLoopLagMs=${maxLagMs.toFixed(2)}`
      );
    } finally {
      clearInterval(timer);
      worker.terminate();
    }
  });
});
