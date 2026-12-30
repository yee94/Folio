import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FOLIO_ABI_MAJOR,
  FOLIO_REQUIRED_CAPS,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioLibrary,
  type Op,
} from "../../core/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

function runCmd(cmd: string[], opts?: { cwd?: string }): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync(cmd, {
    cwd: opts?.cwd ?? ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
    exitCode: proc.exitCode,
  };
}

function findJavaHome(): string | null {
  const candidates = [
    process.env.JAVA_HOME,
    "/opt/homebrew/opt/openjdk@21",
    "/opt/homebrew/opt/openjdk",
    "/opt/homebrew/opt/openjdk@17",
  ].filter((v): v is string => Boolean(v));
  for (const dir of candidates) {
    if (existsSync(join(dir, "bin", "java")) && existsSync(join(dir, "bin", "javac"))) {
      return dir;
    }
  }
  return null;
}

describe("Folio cross-language bindings (Spec 004 ABI01-ABI05)", () => {
  test("ABI01: byte-identical state, conflicts, and progress across Bun FFI, C, Swift staticlib, and JVM JNI", () => {
    const scope = "abi01-parity";
    const ops: Op[] = [
      {
        scope,
        actor: "ios",
        seq: 1,
        deps: {},
        key: "doc/readme.md",
        kind: "put",
        value: "ios-edit-1",
      },
      {
        scope,
        actor: "android",
        seq: 1,
        deps: {},
        key: "doc/readme.md",
        kind: "put",
        value: "android-edit-1",
      },
      // Exact duplicate delivery must be idempotent
      {
        scope,
        actor: "ios",
        seq: 1,
        deps: {},
        key: "doc/readme.md",
        kind: "put",
        value: "ios-edit-1",
      },
      // Delete concurrent with put on another key
      {
        scope,
        actor: "mac",
        seq: 1,
        deps: {},
        key: "doc/draft.md",
        kind: "put",
        value: "draft-v1",
      },
      {
        scope,
        actor: "linux",
        seq: 1,
        deps: {},
        key: "doc/draft.md",
        kind: "delete",
        value: "",
      },
      // Single clean key
      {
        scope,
        actor: "mac",
        seq: 2,
        deps: { mac: 1 },
        key: "doc/clean.md",
        kind: "put",
        value: "clean-v2",
      },
    ];

    const workDir = mkdtempSync(join(tmpdir(), "folio-abi01-"));
    try {
      const opsPath = join(workDir, "ops.json");
      writeFileSync(opsPath, JSON.stringify(ops), "utf8");

      // 1. Bun FFI baseline
      const lib = new FolioLibrary();
      let bunCanonical: string;
      try {
        expect(lib.abiMajor).toBe(FOLIO_ABI_MAJOR);
        expect((lib.capabilities & FOLIO_REQUIRED_CAPS) === FOLIO_REQUIRED_CAPS).toBe(true);
        const inst = lib.open(scope);
        try {
          inst.submitBatch(ops);
          inst.readResult(64);
          inst.commit();
          const stateRaw = new TextDecoder().decode(inst.readState(64).bytes);
          const progressRaw = new TextDecoder().decode(inst.readProgress(64).bytes);
          bunCanonical = `{"state":${stateRaw},"progress":${progressRaw}}`;
        } finally {
          inst.close();
        }
      } finally {
        lib.close();
      }

      const parsed = JSON.parse(bunCanonical) as {
        state: { scope: string; vector: Record<string, number>; heads: Record<string, Op[]> };
        progress: { conflictKeys: number; headKeys: number; committedBatches: number; pending: boolean };
      };
      expect(parsed.state.scope).toBe(scope);
      expect(parsed.state.vector).toEqual({ android: 1, ios: 1, linux: 1, mac: 2 });
      expect(parsed.state.heads["doc/readme.md"]?.length).toBe(2);
      expect(parsed.state.heads["doc/draft.md"]?.length).toBe(2);
      expect(parsed.state.heads["doc/clean.md"]?.length).toBe(1);
      expect(parsed.progress.conflictKeys).toBe(2);
      expect(parsed.progress.headKeys).toBe(3);
      expect(parsed.progress.committedBatches).toBe(1);
      expect(parsed.progress.pending).toBe(false);

      // 2. C consumer parity
      const cBin = join(ROOT, "build", "bindings", "c", "folio_test");
      if (!existsSync(cBin)) {
        const buildC = runCmd(["bash", "bindings/scripts/build-c.sh"]);
        expect(buildC.exitCode).toBe(0);
      }
      const cRun = runCmd([cBin, "--parity", scope, opsPath]);
      expect(cRun.exitCode).toBe(0);
      expect(cRun.stdout.trim()).toBe(bunCanonical);

      // 3. Swift staticlib parity (macOS host linking libfolio.a)
      if (process.platform === "darwin") {
        const swiftBin = join(ROOT, "build", "bindings", "apple", "swift-macos", "folio_swift_test");
        if (!existsSync(swiftBin)) {
          const buildApple = runCmd(["bash", "bindings/scripts/build-apple.sh"]);
          expect(buildApple.exitCode).toBe(0);
        }
        const swiftRun = runCmd([swiftBin, "--parity", scope, opsPath]);
        expect(swiftRun.exitCode).toBe(0);
        expect(swiftRun.stdout.trim()).toBe(bunCanonical);
      }

      // 4. Host JVM JNI parity (uses exact bindings/android/jni/folio_jni.c)
      const javaHome = findJavaHome();
      const jvmDir = join(ROOT, "build", "bindings", "android", "host-jvm");
      if (javaHome && existsSync(join(jvmDir, "classes", "dev", "yee94", "folio", "FolioJvmTest.class"))) {
        const jvmRun = runCmd([
          join(javaHome, "bin", "java"),
          `-Djava.library.path=${jvmDir}`,
          "-cp",
          join(jvmDir, "classes"),
          "dev.yee94.folio.FolioJvmTest",
          "--parity",
          scope,
          opsPath,
        ]);
        expect(jvmRun.exitCode).toBe(0);
        expect(jvmRun.stdout.trim()).toBe(bunCanonical);
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("ABI02: incompatible ABI major version and missing required symbol are rejected cleanly", () => {
    const workDir = mkdtempSync(join(tmpdir(), "folio-abi02-"));
    try {
      const ext = process.platform === "darwin" ? "dylib" : "so";

      // Case A: wrong ABI major version (returns 2 instead of 1)
      const badMajorSrc = join(workDir, "bad_major.c");
      const badMajorLib = join(workDir, `libfolio_bad_major.${ext}`);
      writeFileSync(
        badMajorSrc,
        `
#include <stddef.h>
#include <stdint.h>
uint32_t folio_abi_major(void) { return 2u; }
uint32_t folio_abi_minor(void) { return 0u; }
uint64_t folio_capabilities(void) { return 7ull; }
int32_t folio_reduce_json(const uint8_t *a, size_t b, uint8_t *c, size_t d, uint64_t *e) { (void)a;(void)b;(void)c;(void)d;(void)e; return -12; }
int32_t folio_open(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;(void)c; return -12; }
int32_t folio_open_with_state(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;(void)c; return -12; }
int32_t folio_submit_batch(uint64_t a, const uint8_t *b, size_t c, uint64_t *d) { (void)a;(void)b;(void)c;(void)d; return -12; }
int32_t folio_read_result(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -12; }
int32_t folio_commit(uint64_t a) { (void)a; return -12; }
int32_t folio_abort(uint64_t a) { (void)a; return -12; }
int32_t folio_read_state(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -12; }
int32_t folio_read_progress(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -12; }
int32_t folio_close(uint64_t a) { (void)a; return -12; }
int32_t blood_thread_enter(void) { return 0; }
void blood_thread_leave(void) {}
int32_t blood_last_trap_code(void) { return 0; }
const char *blood_last_trap_msg(void) { return ""; }
int32_t blood_cdylib_last_trap(void) { return 0; }
`,
        "utf8"
      );
      const cc1 = runCmd(["clang", "-shared", "-fPIC", badMajorSrc, "-o", badMajorLib]);
      expect(cc1.exitCode).toBe(0);

      expect(() => new FolioLibrary(badMajorLib)).toThrow(FolioAbiError);
      try {
        new FolioLibrary(badMajorLib);
      } catch (err) {
        expect(err).toBeInstanceOf(FolioAbiError);
        expect((err as Error).message).toContain("Incompatible Folio ABI major version");
      }

      // Case B: missing required exported symbols
      const missingSymSrc = join(workDir, "missing_sym.c");
      const missingSymLib = join(workDir, `libfolio_missing_sym.${ext}`);
      writeFileSync(
        missingSymSrc,
        `
#include <stdint.h>
uint32_t folio_abi_major(void) { return 1u; }
uint32_t folio_abi_minor(void) { return 0u; }
`,
        "utf8"
      );
      const cc2 = runCmd(["clang", "-shared", "-fPIC", missingSymSrc, "-o", missingSymLib]);
      expect(cc2.exitCode).toBe(0);

      expect(() => new FolioLibrary(missingSymLib)).toThrow(FolioAbiError);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("ABI03: 1B, 256B, and 1MiB payloads resize cleanly and chunked reads commit only once", () => {
    const lib = new FolioLibrary();
    try {
      for (const size of [1, 256, 1024 * 1024]) {
        const value = "x".repeat(size);
        const scope = `abi03-${size}`;
        const inst = lib.open(scope);
        try {
          const op: Op = {
            scope,
            actor: "a",
            seq: 1,
            deps: {},
            key: "blob",
            kind: "put",
            value,
          };
          const { totalBytes } = inst.submitBatch([op]);
          expect(totalBytes).toBeGreaterThan(size);

          // Chunked read (forces multiple FOLIO_ERR_BUFFER_TOO_SMALL iterations on 256B & 1MiB)
          const chunkSize = size === 1 ? 16 : size === 256 ? 32 : 65536;
          const res1 = inst.readResult(chunkSize);
          const res2 = inst.readResult();
          expect(res1.bytes.byteLength).toBe(totalBytes);
          expect(res1.bytes).toEqual(res2.bytes);
          expect(res1.state?.heads["blob"]?.[0]?.value.length).toBe(size);

          inst.commit();
          const { progress } = inst.readProgress(32);
          expect(progress.committedBatches).toBe(1);
          expect(progress.vector).toEqual({ a: 1 });
        } finally {
          inst.close();
        }
      }
    } finally {
      lib.close();
    }
  });

  test("ABI04: closing active instance rejects stale handle and reopen recovers committed progress", () => {
    const lib = new FolioLibrary();
    try {
      const inst = lib.open("abi04-scope");
      const rawHandle = inst.rawHandle;

      inst.submitBatch([
        {
          scope: "abi04-scope",
          actor: "n1",
          seq: 1,
          deps: {},
          key: "k1",
          kind: "put",
          value: "committed-v1",
        },
      ]);
      inst.commit();
      const persisted = inst.readState(32).state;

      // Stage a second batch and close before committing
      inst.submitBatch([
        {
          scope: "abi04-scope",
          actor: "n1",
          seq: 2,
          deps: { n1: 1 },
          key: "k2",
          kind: "put",
          value: "uncommitted-v2",
        },
      ]);
      inst.close();

      // Raw handle must be rejected without trapping
      expect(lib.rawCommit(rawHandle)).toBe(FOLIO_STATUS.ERR_INVALID_HANDLE);
      expect(lib.rawCloseHandle(rawHandle)).toBe(FOLIO_STATUS.ERR_INVALID_HANDLE);
      expect(() => inst.readProgress()).toThrow(FolioError);

      // Reopen from persisted state recovers only committed state
      const reopened = lib.openWithState(persisted);
      try {
        const { state } = reopened.readState(32);
        expect(state.vector).toEqual({ n1: 1 });
        expect(state.heads["k1"]?.[0]?.value).toBe("committed-v1");
        expect(state.heads["k2"]).toBeUndefined();
      } finally {
        reopened.close();
      }
    } finally {
      lib.close();
    }
  });

  test("ABI05: Yuri Gateway Bun Worker executes batch + chunked snapshot without blocking main event loop", async () => {
    const worker = new Worker(new URL("./yuri_worker.ts", import.meta.url).href);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    worker.onmessage = (ev: MessageEvent<any>) => {
      const data = ev.data;
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.ok) entry.resolve(data);
      else entry.reject(new Error(data.error ?? "worker error"));
    };

    const callWorker = (payload: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, ...payload });
      });

    try {
      const opened = await callWorker({ type: "open", scope: "yuri-ws-1" });
      expect(opened.abiMajor).toBe(FOLIO_ABI_MAJOR);

      // Build 500 ops (~250 KiB+ snapshot) to exercise batched single-submit and chunked snapshot reads
      const ops: Op[] = [];
      const payloadPad = "p".repeat(512);
      for (let i = 1; i <= 500; i++) {
        ops.push({
          scope: "yuri-ws-1",
          actor: "gateway",
          seq: i,
          deps: i === 1 ? {} : { gateway: i - 1 },
          key: `item/${String(i).padStart(4, "0")}`,
          kind: "put",
          value: `${i}:${payloadPad}`,
        });
      }

      // Measure main event-loop responsiveness while Worker runs heavy batch + chunked snapshot
      const tickDeltas: number[] = [];
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        tickDeltas.push(now - lastTick);
        lastTick = now;
      }, 5);

      const submitRes = await callWorker({
        type: "submitAndCommit",
        ops,
        resultChunkSize: 32768,
      });
      const snapRes = await callWorker({
        type: "readSnapshot",
        chunkSize: 32768,
      });
      const progRes = await callWorker({ type: "readProgress" });
      clearInterval(timer);

      const maxLoopLagMs = tickDeltas.length > 0 ? Math.max(...tickDeltas) : 0;
      const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

      expect(submitRes.submitCalls).toBe(1);
      expect(snapRes.chunks).toBeGreaterThan(1);
      expect(snapRes.headKeys).toBe(500);
      expect(progRes.progress.committedBatches).toBe(1);
      expect(progRes.progress.vector).toEqual({ gateway: 500 });
      // Main event loop should stay well below 200ms even under load
      expect(maxLoopLagMs).toBeLessThan(200);

      console.info(
        `[ABI05] ops=500 submitCalls=${submitRes.submitCalls} snapshotBytes=${snapRes.bytesLen} ` +
          `snapshotChunks=${snapRes.chunks} totalFfiCalls=${progRes.ffiCalls} ` +
          `submitMs=${submitRes.elapsedMs.toFixed(2)} snapMs=${snapRes.elapsedMs.toFixed(2)} ` +
          `maxEventLoopTickMs=${maxLoopLagMs.toFixed(2)} rssMB=${rssMb}`
      );

      await callWorker({ type: "close" });
    } finally {
      worker.terminate();
    }
  });

  test("Packaging verification: iOS XCFramework and Android arm64-v8a JNI binaries contain expected symbols", () => {
    // Check iOS XCFramework if built on macOS
    if (process.platform === "darwin") {
      const xcfw = join(ROOT, "build", "bindings", "apple", "FolioCore.xcframework");
      if (existsSync(xcfw)) {
        expect(existsSync(join(xcfw, "Info.plist"))).toBe(true);
        expect(existsSync(join(xcfw, "ios-arm64", "libfolio.a"))).toBe(true);
        expect(existsSync(join(xcfw, "ios-arm64-simulator", "libfolio.a"))).toBe(true);
        expect(existsSync(join(xcfw, "macos-arm64", "libfolio.a"))).toBe(true);
        const nm = runCmd(["nm", "-gU", join(xcfw, "ios-arm64", "libfolio.a")]);
        expect(nm.exitCode).toBe(0);
        for (const sym of [
          "_folio_abi_major",
          "_folio_capabilities",
          "_folio_reduce_json",
          "_folio_open",
          "_folio_submit_batch",
          "_folio_read_result",
          "_folio_commit",
          "_folio_close",
          "_blood_last_trap_code",
        ]) {
          expect(nm.stdout).toContain(sym);
        }
      }
    }

    // Check Android arm64-v8a binaries if built
    const androidDir = join(ROOT, "build", "bindings", "android", "jniLibs", "arm64-v8a");
    if (existsSync(join(androidDir, "libfolio.so"))) {
      const coreFile = runCmd(["file", join(androidDir, "libfolio.so")]);
      const jniFile = runCmd(["file", join(androidDir, "libfolio_jni.so")]);
      expect(coreFile.stdout).toContain("ELF 64-bit LSB shared object, ARM aarch64");
      expect(jniFile.stdout).toContain("ELF 64-bit LSB shared object, ARM aarch64");
    }
  });
});
