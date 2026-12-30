import { CString, FFIType, dlopen, ptr, type Pointer } from "bun:ffi";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Op, State } from "../sdk/types.ts";

export type { Op, State };

export const FOLIO_ABI_MAJOR = 1;
export const FOLIO_ABI_MINOR = 0;

export const FOLIO_CAP_JSON_REDUCE = 1n << 0n;
export const FOLIO_CAP_INSTANCE_TX = 1n << 1n;
export const FOLIO_CAP_CHUNKED_READ = 1n << 2n;

export const FOLIO_REQUIRED_CAPS =
  FOLIO_CAP_JSON_REDUCE | FOLIO_CAP_INSTANCE_TX | FOLIO_CAP_CHUNKED_READ;

export const FOLIO_STATUS = {
  OK: 0,
  ERR_INVALID_ARG: -1,
  ERR_BUFFER_TOO_SMALL: -2,
  ERR_INVALID_HANDLE: -3,
  ERR_BUSY: -4,
  ERR_MALFORMED_JSON: -5,
  ERR_SCOPE_MISMATCH: -6,
  ERR_MISSING_DEPS: -7,
  ERR_INVALID_STATE: -8,
  ERR_NO_PENDING: -9,
  ERR_PENDING_EXISTS: -10,
  ERR_CONFLICT_DUP: -11,
  ERR_INTERNAL: -12,
} as const;

export type FolioStatusCode = (typeof FOLIO_STATUS)[keyof typeof FOLIO_STATUS];

export interface FolioProgress {
  scope: string;
  vector: Record<string, number>;
  headKeys: number;
  conflictKeys: number;
  pending: boolean;
  committedBatches: number;
}

export class FolioError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "FolioError";
    this.code = code;
  }
}

export class FolioAbiError extends FolioError {
  constructor(message: string) {
    super(FOLIO_STATUS.ERR_INTERNAL, message);
    this.name = "FolioAbiError";
  }
}

export class FolioTrapError extends FolioError {
  readonly trapCode: number;

  constructor(trapCode: number, message: string) {
    super(FOLIO_STATUS.ERR_INTERNAL, `Blood runtime trap (${trapCode}): ${message}`);
    this.name = "FolioTrapError";
    this.trapCode = trapCode;
  }
}

const SYMBOLS = {
  folio_abi_major: { args: [], returns: FFIType.u32 },
  folio_abi_minor: { args: [], returns: FFIType.u32 },
  folio_capabilities: { args: [], returns: FFIType.u64 },
  folio_reduce_json: {
    args: [FFIType.ptr, FFIType.usize, FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_open: {
    args: [FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_open_with_state: {
    args: [FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_submit_batch: {
    args: [FFIType.u64, FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_read_result: {
    args: [
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.usize,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  folio_commit: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
  folio_abort: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
  folio_read_state: {
    args: [
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.usize,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  folio_read_progress: {
    args: [
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.usize,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  folio_close: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
  blood_thread_enter: { args: [], returns: FFIType.i32 },
  blood_thread_leave: { args: [], returns: FFIType.void },
  blood_last_trap_code: { args: [], returns: FFIType.i32 },
  blood_last_trap_msg: { args: [], returns: FFIType.ptr },
  blood_cdylib_last_trap: { args: [], returns: FFIType.i32 },
} as const;

type NativeLib = ReturnType<typeof dlopen<typeof SYMBOLS>>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function bufPtr(buf: Uint8Array): Pointer | null {
  return buf.byteLength === 0 ? null : ptr(buf);
}

function u64ToSafeNumber(v: bigint, label: string): number {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FolioError(
      FOLIO_STATUS.ERR_INTERNAL,
      `native ${label} out of JS safe integer range: ${v.toString()}`
    );
  }
  return Number(v);
}

function statusMessage(code: number, fallback: string): string {
  switch (code) {
    case FOLIO_STATUS.ERR_INVALID_ARG:
      return `${fallback}: invalid argument`;
    case FOLIO_STATUS.ERR_BUFFER_TOO_SMALL:
      return `${fallback}: output buffer too small`;
    case FOLIO_STATUS.ERR_INVALID_HANDLE:
      return `${fallback}: invalid or closed handle`;
    case FOLIO_STATUS.ERR_BUSY:
      return `${fallback}: instance handle is busy`;
    case FOLIO_STATUS.ERR_MALFORMED_JSON:
      return `${fallback}: malformed JSON`;
    case FOLIO_STATUS.ERR_SCOPE_MISMATCH:
      return `${fallback}: scope mismatch`;
    case FOLIO_STATUS.ERR_MISSING_DEPS:
      return `${fallback}: missing causal dependencies`;
    case FOLIO_STATUS.ERR_INVALID_STATE:
      return `${fallback}: invalid state or operation`;
    case FOLIO_STATUS.ERR_NO_PENDING:
      return `${fallback}: no pending batch`;
    case FOLIO_STATUS.ERR_PENDING_EXISTS:
      return `${fallback}: pending batch already exists`;
    case FOLIO_STATUS.ERR_CONFLICT_DUP:
      return `${fallback}: conflicting duplicate operation`;
    default:
      return `${fallback}: error code ${code}`;
  }
}

export function defaultLibraryFilename(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "libfolio.dylib";
    case "linux":
      return "libfolio.so";
    case "win32":
      return "folio.dll";
    default:
      throw new FolioAbiError(`Unsupported platform for native Folio library: ${platform}`);
  }
}

export function resolveLibraryPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.length > 0) {
    return explicitPath;
  }
  const envPath = process.env.FOLIO_LIB_PATH;
  if (envPath && envPath.length > 0) {
    return envPath;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "build", defaultLibraryFilename());
}

export interface AbiCheckInput {
  abiMajor: number;
  abiMinor: number;
  capabilities: bigint;
}

export function verifyAbiHandshake(
  info: AbiCheckInput,
  requiredMajor: number = FOLIO_ABI_MAJOR,
  requiredCaps: bigint = FOLIO_REQUIRED_CAPS
): void {
  if (info.abiMajor !== requiredMajor) {
    throw new FolioAbiError(
      `Incompatible Folio ABI major version: expected ${requiredMajor}, got ${info.abiMajor}.${info.abiMinor}`
    );
  }
  const missing = requiredCaps & ~info.capabilities;
  if (missing !== 0n) {
    throw new FolioAbiError(
      `Folio library is missing required capabilities mask 0x${missing.toString(16)} (has 0x${info.capabilities.toString(16)})`
    );
  }
}

export class FolioLibrary {
  readonly path: string;
  readonly abiMajor: number;
  readonly abiMinor: number;
  readonly capabilities: bigint;

  private readonly lib: NativeLib;
  private closed = false;

  constructor(libPath?: string) {
    this.path = resolveLibraryPath(libPath);
    let opened: NativeLib;
    try {
      opened = dlopen(this.path, SYMBOLS);
    } catch (err) {
      throw new FolioAbiError(
        `Failed to load Folio native library at '${this.path}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
    this.lib = opened;

    try {
      this.lib.symbols.blood_thread_enter();
      this.checkTrap("blood_thread_enter");

      const major = this.lib.symbols.folio_abi_major();
      this.checkTrap("folio_abi_major");

      const minor = this.lib.symbols.folio_abi_minor();
      this.checkTrap("folio_abi_minor");

      const caps = BigInt(this.lib.symbols.folio_capabilities());
      this.checkTrap("folio_capabilities");

      verifyAbiHandshake({ abiMajor: major, abiMinor: minor, capabilities: caps });

      this.abiMajor = major;
      this.abiMinor = minor;
      this.capabilities = caps;
    } catch (err) {
      this.closed = true;
      try {
        this.lib.close();
      } catch {
        // ignore close error during failed load
      }
      throw err;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new FolioAbiError("FolioLibrary has been closed");
    }
  }

  checkTrap(context: string): void {
    const trapCode = this.lib.symbols.blood_last_trap_code();
    if (trapCode !== 0) {
      const msgPtr = this.lib.symbols.blood_last_trap_msg();
      let msg = `trap during ${context}`;
      if (msgPtr !== null && msgPtr !== 0) {
        try {
          msg = new CString(msgPtr).toString();
        } catch {
          // keep fallback message
        }
      }
      throw new FolioTrapError(trapCode, msg);
    }
  }

  /**
   * Low-level stateless JSON reducer roundtrip.
   * Returns raw UTF-8 JSON bytes (`{"state":...}` or `{"error":...}`) and the
   * number of native FFI calls made (1 on initial fit, 2 if resized).
   */
  reduceRaw(
    inputUtf8: Uint8Array,
    initialBufSize?: number
  ): { bytes: Uint8Array; calls: number } {
    this.ensureOpen();
    const outNeeded = new BigUint64Array(1);
    const outNeededPtr = ptr(outNeeded);
    const inPtr = bufPtr(inputUtf8);
    const inLen = inputUtf8.byteLength;

    const firstCap =
      initialBufSize !== undefined
        ? Math.max(0, Math.floor(initialBufSize))
        : Math.max(4096, inLen * 2);

    let outBuf = new Uint8Array(firstCap);
    let calls = 1;
    let status = this.lib.symbols.folio_reduce_json(
      inPtr,
      inLen,
      bufPtr(outBuf),
      outBuf.byteLength,
      outNeededPtr
    );
    this.checkTrap("folio_reduce_json");

    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const needed = u64ToSafeNumber(outNeeded[0]!, "out_needed");
      outBuf = new Uint8Array(needed);
      calls += 1;
      status = this.lib.symbols.folio_reduce_json(
        inPtr,
        inLen,
        bufPtr(outBuf),
        outBuf.byteLength,
        outNeededPtr
      );
      this.checkTrap("folio_reduce_json");
    }

    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_reduce_json"));
    }

    const finalLen = u64ToSafeNumber(outNeeded[0]!, "out_needed");
    return {
      bytes: outBuf.subarray(0, finalLen),
      calls,
    };
  }

  reduce(state: State, ops: Op[], initialBufSize?: number): State {
    const payload = encoder.encode(JSON.stringify({ state, ops }));
    const { bytes } = this.reduceRaw(payload, initialBufSize);
    const parsed = JSON.parse(decoder.decode(bytes)) as { state?: State; error?: string };
    if (Object.prototype.hasOwnProperty.call(parsed, "error") && typeof parsed.error === "string") {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_STATE, parsed.error);
    }
    if (!Object.prototype.hasOwnProperty.call(parsed, "state") || parsed.state === undefined) {
      throw new FolioError(FOLIO_STATUS.ERR_INTERNAL, "Invalid response from Folio reducer");
    }
    return parsed.state;
  }

  open(scope: string): FolioInstance {
    this.ensureOpen();
    const scopeBytes = encoder.encode(scope);
    const outHandle = new BigUint64Array(1);
    const status = this.lib.symbols.folio_open(
      bufPtr(scopeBytes),
      scopeBytes.byteLength,
      ptr(outHandle)
    );
    this.checkTrap("folio_open");
    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_open"));
    }
    return new FolioInstance(this, outHandle[0]!);
  }

  openWithStateRaw(stateJsonUtf8: Uint8Array): FolioInstance {
    this.ensureOpen();
    const outHandle = new BigUint64Array(1);
    const status = this.lib.symbols.folio_open_with_state(
      bufPtr(stateJsonUtf8),
      stateJsonUtf8.byteLength,
      ptr(outHandle)
    );
    this.checkTrap("folio_open_with_state");
    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_open_with_state"));
    }
    return new FolioInstance(this, outHandle[0]!);
  }

  openWithState(state: State): FolioInstance {
    return this.openWithStateRaw(encoder.encode(JSON.stringify(state)));
  }

  /** @internal Low-level handle primitives used by FolioInstance and ABI tests. */
  rawSubmitBatch(handle: bigint, opsJsonUtf8: Uint8Array): { status: number; totalBytes: number } {
    this.ensureOpen();
    const outTotal = new BigUint64Array(1);
    const status = this.lib.symbols.folio_submit_batch(
      handle,
      bufPtr(opsJsonUtf8),
      opsJsonUtf8.byteLength,
      ptr(outTotal)
    );
    this.checkTrap("folio_submit_batch");
    return {
      status,
      totalBytes: u64ToSafeNumber(outTotal[0]!, "out_total_len"),
    };
  }

  /** @internal */
  rawReadChunk(
    kind: "result" | "state" | "progress",
    handle: bigint,
    offset: number,
    outBuf: Uint8Array
  ): { status: number; written: number; totalBytes: number } {
    this.ensureOpen();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    const fn =
      kind === "result"
        ? this.lib.symbols.folio_read_result
        : kind === "state"
          ? this.lib.symbols.folio_read_state
          : this.lib.symbols.folio_read_progress;

    const status = fn(
      handle,
      BigInt(offset),
      bufPtr(outBuf),
      outBuf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap(`folio_read_${kind}`);
    return {
      status,
      written: u64ToSafeNumber(outWritten[0]!, "out_written"),
      totalBytes: u64ToSafeNumber(outTotal[0]!, "out_total_len"),
    };
  }

  /** @internal */
  rawCommit(handle: bigint): number {
    this.ensureOpen();
    const status = this.lib.symbols.folio_commit(handle);
    this.checkTrap("folio_commit");
    return status;
  }

  /** @internal */
  rawAbort(handle: bigint): number {
    this.ensureOpen();
    const status = this.lib.symbols.folio_abort(handle);
    this.checkTrap("folio_abort");
    return status;
  }

  /** @internal */
  rawCloseHandle(handle: bigint): number {
    this.ensureOpen();
    const status = this.lib.symbols.folio_close(handle);
    this.checkTrap("folio_close");
    return status;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.lib.close();
  }
}

export class FolioInstance {
  private readonly lib: FolioLibrary;
  private readonly handle: bigint;
  private closed = false;

  constructor(lib: FolioLibrary, handle: bigint) {
    this.lib = lib;
    this.handle = handle;
  }

  get rawHandle(): bigint {
    return this.handle;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private readAll(
    kind: "result" | "state" | "progress",
    chunkSize?: number
  ): { bytes: Uint8Array; chunks: number } {
    if (chunkSize !== undefined) {
      const cap = Math.max(1, Math.floor(chunkSize));
      const scratch = new Uint8Array(cap);
      const parts: Uint8Array[] = [];
      let offset = 0;
      let chunks = 0;
      let total = 0;

      while (true) {
        const res = this.lib.rawReadChunk(kind, this.handle, offset, scratch);
        chunks += 1;
        total = res.totalBytes;

        if (
          res.status !== FOLIO_STATUS.OK &&
          res.status !== FOLIO_STATUS.ERR_BUFFER_TOO_SMALL
        ) {
          throw new FolioError(res.status, statusMessage(res.status, `folio_read_${kind}`));
        }
        if (res.written > 0) {
          parts.push(scratch.slice(0, res.written));
          offset += res.written;
        }
        if (res.status === FOLIO_STATUS.OK) {
          break;
        }
        if (res.written === 0) {
          throw new FolioError(
            FOLIO_STATUS.ERR_INTERNAL,
            `folio_read_${kind} made no progress while reading chunk`
          );
        }
      }

      const combined = new Uint8Array(total);
      let pos = 0;
      for (const p of parts) {
        combined.set(p, pos);
        pos += p.byteLength;
      }
      return { bytes: combined, chunks };
    }

    // Default single-shot with resize-on-short-buffer (never re-executes)
    let buf = new Uint8Array(4096);
    let chunks = 1;
    let res = this.lib.rawReadChunk(kind, this.handle, 0, buf);
    if (res.status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      buf = new Uint8Array(res.totalBytes);
      chunks += 1;
      res = this.lib.rawReadChunk(kind, this.handle, 0, buf);
    }
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, statusMessage(res.status, `folio_read_${kind}`));
    }
    return { bytes: buf.subarray(0, res.written), chunks };
  }

  submitBatchRaw(opsJsonUtf8: Uint8Array): { status: number; totalBytes: number } {
    return this.lib.rawSubmitBatch(this.handle, opsJsonUtf8);
  }

  submitBatch(ops: Op[]): { totalBytes: number } {
    const payload = encoder.encode(JSON.stringify(ops));
    const res = this.lib.rawSubmitBatch(this.handle, payload);
    if (res.status !== FOLIO_STATUS.OK) {
      let detail = statusMessage(res.status, "folio_submit_batch");
      if (res.totalBytes > 0) {
        try {
          const { bytes } = this.readAll("result");
          const parsed = JSON.parse(decoder.decode(bytes)) as { error?: string };
          if (typeof parsed.error === "string" && parsed.error.length > 0) {
            detail = parsed.error;
          }
        } catch {
          // keep fallback detail
        }
      }
      throw new FolioError(res.status, detail);
    }
    return { totalBytes: res.totalBytes };
  }

  readResult(chunkSize?: number): {
    state?: State;
    error?: string;
    bytes: Uint8Array;
    chunks: number;
  } {
    const { bytes, chunks } = this.readAll("result", chunkSize);
    const parsed = JSON.parse(decoder.decode(bytes)) as { state?: State; error?: string };
    return {
      state: parsed.state,
      error: parsed.error,
      bytes,
      chunks,
    };
  }

  commit(): void {
    const status = this.lib.rawCommit(this.handle);
    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_commit"));
    }
  }

  abort(): void {
    const status = this.lib.rawAbort(this.handle);
    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_abort"));
    }
  }

  readState(chunkSize?: number): { state: State; bytes: Uint8Array; chunks: number } {
    const { bytes, chunks } = this.readAll("state", chunkSize);
    const state = JSON.parse(decoder.decode(bytes)) as State;
    return { state, bytes, chunks };
  }

  readProgress(chunkSize?: number): {
    progress: FolioProgress;
    bytes: Uint8Array;
    chunks: number;
  } {
    const { bytes, chunks } = this.readAll("progress", chunkSize);
    const progress = JSON.parse(decoder.decode(bytes)) as FolioProgress;
    return { progress, bytes, chunks };
  }

  close(): void {
    const status = this.lib.rawCloseHandle(this.handle);
    this.closed = true;
    if (status !== FOLIO_STATUS.OK) {
      throw new FolioError(status, statusMessage(status, "folio_close"));
    }
  }
}

let defaultLib: FolioLibrary | null = null;

export function getDefaultLibrary(): FolioLibrary {
  if (defaultLib === null || defaultLib.isClosed) {
    defaultLib = new FolioLibrary();
  }
  return defaultLib;
}

export function loadFolioLibrary(libPath?: string): FolioLibrary {
  return new FolioLibrary(libPath);
}

export function openFolio(scope: string): FolioInstance {
  return getDefaultLibrary().open(scope);
}

export function openFolioWithState(state: State): FolioInstance {
  return getDefaultLibrary().openWithState(state);
}

export function reduce(state: State, ops: Op[]): State {
  return getDefaultLibrary().reduce(state, ops);
}
