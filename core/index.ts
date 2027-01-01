import { CString, FFIType, dlopen, ptr, type Pointer } from "bun:ffi";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Op, State } from "./types.ts";

export type { Op, State };

export const FOLIO_ABI_MAJOR = 1;
export const FOLIO_ABI_MINOR = 2;
export const FOLIO_CAP_PLANNER = 64n;
export const FOLIO_CAP_PART_READ = 128n;

export const FOLIO_CAP_JSON_REDUCE = 1n << 0n;
export const FOLIO_CAP_INSTANCE_TX = 1n << 1n;
export const FOLIO_CAP_CHUNKED_READ = 1n << 2n;
export const FOLIO_CAP_DELTA_TX = 1n << 3n;
export const FOLIO_CAP_CHECKPOINT_STREAM = 1n << 4n;
export const FOLIO_CAP_REPLICATION = 1n << 5n;

export const FOLIO_REQUIRED_CAPS =
  FOLIO_CAP_JSON_REDUCE | FOLIO_CAP_INSTANCE_TX | FOLIO_CAP_CHUNKED_READ;

export const FOLIO_REPLICATION_CAPS =
  FOLIO_REQUIRED_CAPS |
  FOLIO_CAP_DELTA_TX |
  FOLIO_CAP_CHECKPOINT_STREAM |
  FOLIO_CAP_REPLICATION;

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
  ERR_UNSUPPORTED: -13,
  ERR_STALE_BASE: -14,
  ERR_PRUNED_HISTORY: -15,
  ERR_UNAUTHORIZED: -16,
  ERR_CORRUPT_CHECKPOINT: -17,
  ERR_INCOMPARABLE: -18,
  ERR_CANCELLED: -19,
  ERR_FRAME_TOO_LARGE: -20,
} as const;

export type FolioStatusCode = (typeof FOLIO_STATUS)[keyof typeof FOLIO_STATUS];

export interface FolioProgress {
  scope: string;
  vector: Record<string, number>;
  headKeys: number;
  conflictKeys: number;
  pending: boolean;
  committedBatches: number;
  lastCommittedBatch?: string;
}

export class FolioError extends Error {
  readonly code: number;
  readonly details?: Record<string, unknown>;

  constructor(code: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FolioError";
    this.code = code;
    this.details = details;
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
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_open: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_open_with_state: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_submit_batch: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_read_result: {
    args: [
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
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
      FFIType.u64,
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
      FFIType.u64,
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

const DELTA_SYMBOLS = {
  folio_restore_delta: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_submit_delta: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_read_key: {
    args: [
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
} as const;

const CHECKPOINT_SYMBOLS = {
  folio_checkpoint_export_begin: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_checkpoint_export_manifest: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_checkpoint_export_part: {
    args: [FFIType.u64, FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_checkpoint_import_begin: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_checkpoint_import_part: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  folio_checkpoint_import_finish: {
    args: [FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_checkpoint_close: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
} as const;

const REPLICATION_SYMBOLS = {
  folio_covers: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_auth_sign: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_auth_verify: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_exchange_open: {
    args: [FFIType.ptr, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_exchange_receive: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  folio_exchange_next: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_exchange_provide: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  folio_exchange_cancel: {
    args: [FFIType.u64, FFIType.ptr, FFIType.u64],
    returns: FFIType.i32,
  },
  folio_exchange_progress: {
    args: [FFIType.u64, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  folio_exchange_close: {
    args: [FFIType.u64],
    returns: FFIType.i32,
  },
} as const;

const PLANNER_SYMBOLS = {
  folio_planner_open: REPLICATION_SYMBOLS.folio_exchange_open,
  folio_planner_submit: SYMBOLS.folio_submit_batch,
  folio_planner_read: SYMBOLS.folio_read_result,
  folio_planner_close: SYMBOLS.folio_close,
} as const;
type PlannerLib = ReturnType<typeof dlopen<typeof PLANNER_SYMBOLS>>;
type NativeLib = ReturnType<typeof dlopen<typeof SYMBOLS>>;
type DeltaLib = ReturnType<typeof dlopen<typeof DELTA_SYMBOLS>>;
type CheckpointLib = ReturnType<typeof dlopen<typeof CHECKPOINT_SYMBOLS>>;
type ReplicationLib = ReturnType<typeof dlopen<typeof REPLICATION_SYMBOLS>>;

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
    case FOLIO_STATUS.ERR_UNSUPPORTED:
      return `${fallback}: unsupported capability or version`;
    case FOLIO_STATUS.ERR_STALE_BASE:
      return `${fallback}: stale base vector`;
    case FOLIO_STATUS.ERR_PRUNED_HISTORY:
      return `${fallback}: pruned history cannot be re-verified`;
    case FOLIO_STATUS.ERR_UNAUTHORIZED:
      return `${fallback}: unauthorized`;
    case FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT:
      return `${fallback}: corrupt checkpoint`;
    case FOLIO_STATUS.ERR_INCOMPARABLE:
      return `${fallback}: incomparable checkpoint cut or binding`;
    case FOLIO_STATUS.ERR_CANCELLED:
      return `${fallback}: cancelled`;
    case FOLIO_STATUS.ERR_FRAME_TOO_LARGE:
      return `${fallback}: frame exceeds maxFrameBytes`;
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
  private deltaLib: DeltaLib | null = null;
  private checkpointLib: CheckpointLib | null = null;
  private replicationLib: ReplicationLib | null = null;
  private plannerLib: PlannerLib | null = null;
  private readonly planners = new Set<bigint>();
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

  hasCapability(capBit: bigint): boolean {
    return (this.capabilities & capBit) === capBit;
  }

  private requireDeltaLib(): DeltaLib {
    this.ensureOpen();
    if (!this.hasCapability(FOLIO_CAP_DELTA_TX)) {
      throw new FolioError(FOLIO_STATUS.ERR_UNSUPPORTED, "unsupported: native library lacks FOLIO_CAP_DELTA_TX");
    }
    if (this.deltaLib === null) {
      this.deltaLib = dlopen(this.path, DELTA_SYMBOLS);
    }
    return this.deltaLib;
  }

  private requireCheckpointLib(): CheckpointLib {
    this.ensureOpen();
    if (!this.hasCapability(FOLIO_CAP_CHECKPOINT_STREAM)) {
      throw new FolioError(
        FOLIO_STATUS.ERR_UNSUPPORTED,
        "unsupported: native library lacks FOLIO_CAP_CHECKPOINT_STREAM"
      );
    }
    if (this.checkpointLib === null) {
      this.checkpointLib = dlopen(this.path, CHECKPOINT_SYMBOLS);
    }
    return this.checkpointLib;
  }

  private plannerSymbols() {
    this.ensureOpen();
    if (!this.hasCapability(FOLIO_CAP_PLANNER)) {
      throw new FolioError(FOLIO_STATUS.ERR_UNSUPPORTED, 'planner/1 unsupported');
    }
    return (this.plannerLib ??= dlopen(this.path, PLANNER_SYMBOLS)).symbols;
  }

  private checkPlanner(rc: number, op: string) {
    this.checkTrap(op);
    if (rc !== FOLIO_STATUS.OK) throw new FolioError(rc, statusMessage(rc, op));
  }

  rawPlannerOpen(config: object): bigint {
    const bytes = encoder.encode(JSON.stringify(config));
    const out = new BigUint64Array(1);
    this.checkPlanner(this.plannerSymbols().folio_planner_open(ptr(bytes), bytes.length, ptr(out)), 'folio_planner_open');
    this.planners.add(out[0]!);
    return out[0]!;
  }

  rawPlannerCommand<T>(handle: bigint, command: object): T {
    const api = this.plannerSymbols();
    const bytes = encoder.encode(JSON.stringify(command));
    const total = new BigUint64Array(1);
    this.checkPlanner(api.folio_planner_submit(handle, ptr(bytes), bytes.length, ptr(total)), 'folio_planner_submit');
    if (!total[0]) return undefined as T;
    const out = new Uint8Array(u64ToSafeNumber(total[0], 'planner output'));
    const written = new BigUint64Array(1);
    this.checkPlanner(api.folio_planner_read(handle, 0n, ptr(out), out.length, ptr(written), ptr(total)), 'folio_planner_read');
    return JSON.parse(decoder.decode(out));
  }

  rawPlannerClose(handle: bigint) {
    if (!this.planners.has(handle)) return;
    this.checkPlanner(this.plannerSymbols().folio_planner_close(handle), 'folio_planner_close');
    this.planners.delete(handle);
  }

  private requireReplicationLib(): ReplicationLib {
    this.ensureOpen();
    if (!this.hasCapability(FOLIO_CAP_REPLICATION)) {
      throw new FolioError(
        FOLIO_STATUS.ERR_UNSUPPORTED,
        "unsupported: native library lacks FOLIO_CAP_REPLICATION"
      );
    }
    if (this.replicationLib === null) {
      this.replicationLib = dlopen(this.path, REPLICATION_SYMBOLS);
    }
    return this.replicationLib;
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

  /** @internal */
  rawRestoreDelta(reqJsonUtf8: Uint8Array): { status: number; handle: bigint } {
    const dlib = this.requireDeltaLib();
    const outHandle = new BigUint64Array(1);
    const status = dlib.symbols.folio_restore_delta(
      bufPtr(reqJsonUtf8),
      reqJsonUtf8.byteLength,
      ptr(outHandle)
    );
    this.checkTrap("folio_restore_delta");
    return { status, handle: outHandle[0]! };
  }

  /** @internal */
  rawSubmitDelta(handle: bigint, reqJsonUtf8: Uint8Array): { status: number; totalBytes: number } {
    const dlib = this.requireDeltaLib();
    const outTotal = new BigUint64Array(1);
    const status = dlib.symbols.folio_submit_delta(
      handle,
      bufPtr(reqJsonUtf8),
      reqJsonUtf8.byteLength,
      ptr(outTotal)
    );
    this.checkTrap("folio_submit_delta");
    return {
      status,
      totalBytes: u64ToSafeNumber(outTotal[0]!, "out_total_len"),
    };
  }

  /** @internal */
  rawReadKey(handle: bigint, keyUtf8: Uint8Array): { status: number; bytes: Uint8Array } {
    const dlib = this.requireDeltaLib();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(4096);
    let status = dlib.symbols.folio_read_key(
      handle,
      bufPtr(keyUtf8),
      keyUtf8.byteLength,
      0n,
      bufPtr(buf),
      buf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap("folio_read_key");
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, "out_total_len");
      buf = new Uint8Array(total);
      status = dlib.symbols.folio_read_key(
        handle,
        bufPtr(keyUtf8),
        keyUtf8.byteLength,
        0n,
        bufPtr(buf),
        buf.byteLength,
        ptr(outWritten),
        ptr(outTotal)
      );
      this.checkTrap("folio_read_key");
    }
    const written = u64ToSafeNumber(outWritten[0]!, "out_written");
    return { status, bytes: buf.subarray(0, written) };
  }

  private rawOneshot(
    fnName: "folio_covers" | "folio_auth_sign" | "folio_auth_verify",
    inputUtf8: Uint8Array,
    initialCap = 4096
  ): { status: number; bytes: Uint8Array } {
    const rlib = this.requireReplicationLib();
    const fn = rlib.symbols[fnName];
    const outNeeded = new BigUint64Array(1);
    let buf = new Uint8Array(Math.max(256, initialCap));
    let status = fn(
      bufPtr(inputUtf8),
      inputUtf8.byteLength,
      bufPtr(buf),
      buf.byteLength,
      ptr(outNeeded)
    );
    this.checkTrap(fnName);
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const needed = u64ToSafeNumber(outNeeded[0]!, "out_needed");
      buf = new Uint8Array(needed);
      status = fn(
        bufPtr(inputUtf8),
        inputUtf8.byteLength,
        bufPtr(buf),
        buf.byteLength,
        ptr(outNeeded)
      );
      this.checkTrap(fnName);
    }
    const finalLen = u64ToSafeNumber(outNeeded[0]!, "out_needed");
    return { status, bytes: buf.subarray(0, Math.min(finalLen, buf.byteLength)) };
  }

  /** @internal */
  rawCovers(reqJsonUtf8: Uint8Array): { status: number; bytes: Uint8Array } {
    return this.rawOneshot("folio_covers", reqJsonUtf8, 1024);
  }

  /** @internal */
  rawAuthSign(reqJsonUtf8: Uint8Array): { status: number; bytes: Uint8Array } {
    return this.rawOneshot("folio_auth_sign", reqJsonUtf8, 4096);
  }

  /** @internal */
  rawAuthVerify(reqJsonUtf8: Uint8Array): { status: number; bytes: Uint8Array } {
    return this.rawOneshot("folio_auth_verify", reqJsonUtf8, 1024);
  }

  /** @internal */
  rawCheckpointExportBegin(
    replicaHandle: bigint,
    optsJsonUtf8: Uint8Array
  ): { status: number; streamHandle: bigint; manifestLen: number } {
    const clib = this.requireCheckpointLib();
    const outStream = new BigUint64Array(1);
    const outLen = new BigUint64Array(1);
    const status = clib.symbols.folio_checkpoint_export_begin(
      replicaHandle,
      bufPtr(optsJsonUtf8),
      optsJsonUtf8.byteLength,
      ptr(outStream),
      ptr(outLen)
    );
    this.checkTrap("folio_checkpoint_export_begin");
    return {
      status,
      streamHandle: outStream[0]!,
      manifestLen: u64ToSafeNumber(outLen[0]!, "out_manifest_len"),
    };
  }

  /** @internal */
  rawCheckpointExportManifest(streamHandle: bigint): { status: number; bytes: Uint8Array } {
    const clib = this.requireCheckpointLib();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(8192);
    let status = clib.symbols.folio_checkpoint_export_manifest(
      streamHandle,
      0n,
      bufPtr(buf),
      buf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap("folio_checkpoint_export_manifest");
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, "out_total_len");
      buf = new Uint8Array(total);
      status = clib.symbols.folio_checkpoint_export_manifest(
        streamHandle,
        0n,
        bufPtr(buf),
        buf.byteLength,
        ptr(outWritten),
        ptr(outTotal)
      );
      this.checkTrap("folio_checkpoint_export_manifest");
    }
    const written = u64ToSafeNumber(outWritten[0]!, "out_written");
    return { status, bytes: buf.subarray(0, written) };
  }

  /** @internal */
  rawCheckpointExportPart(streamHandle: bigint, partIndex: number): { status: number; bytes: Uint8Array } {
    const clib = this.requireCheckpointLib();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(65536);
    let status = clib.symbols.folio_checkpoint_export_part(
      streamHandle,
      BigInt(partIndex),
      0n,
      bufPtr(buf),
      buf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap("folio_checkpoint_export_part");
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, "out_total_len");
      buf = new Uint8Array(total);
      status = clib.symbols.folio_checkpoint_export_part(
        streamHandle,
        BigInt(partIndex),
        0n,
        bufPtr(buf),
        buf.byteLength,
        ptr(outWritten),
        ptr(outTotal)
      );
      this.checkTrap("folio_checkpoint_export_part");
    }
    const written = u64ToSafeNumber(outWritten[0]!, "out_written");
    return { status, bytes: buf.subarray(0, written) };
  }

  /** @internal */
  rawCheckpointImportBegin(
    manifestJsonUtf8: Uint8Array,
    optsJsonUtf8: Uint8Array
  ): { status: number; streamHandle: bigint } {
    const clib = this.requireCheckpointLib();
    const outStream = new BigUint64Array(1);
    const status = clib.symbols.folio_checkpoint_import_begin(
      bufPtr(manifestJsonUtf8),
      manifestJsonUtf8.byteLength,
      bufPtr(optsJsonUtf8),
      optsJsonUtf8.byteLength,
      ptr(outStream)
    );
    this.checkTrap("folio_checkpoint_import_begin");
    return { status, streamHandle: outStream[0]! };
  }

  /** @internal */
  rawCheckpointImportPart(
    streamHandle: bigint,
    partIndex: number,
    partIdUtf8: Uint8Array,
    data: Uint8Array
  ): number {
    const clib = this.requireCheckpointLib();
    const status = clib.symbols.folio_checkpoint_import_part(
      streamHandle,
      BigInt(partIndex),
      bufPtr(partIdUtf8),
      partIdUtf8.byteLength,
      bufPtr(data),
      data.byteLength
    );
    this.checkTrap("folio_checkpoint_import_part");
    return status;
  }

  /** @internal */
  rawCheckpointImportFinish(streamHandle: bigint): { status: number; replicaHandle: bigint } {
    const clib = this.requireCheckpointLib();
    const outReplica = new BigUint64Array(1);
    const status = clib.symbols.folio_checkpoint_import_finish(streamHandle, ptr(outReplica));
    this.checkTrap("folio_checkpoint_import_finish");
    return { status, replicaHandle: outReplica[0]! };
  }

  /** @internal */
  rawCheckpointClose(streamHandle: bigint): number {
    const clib = this.requireCheckpointLib();
    const status = clib.symbols.folio_checkpoint_close(streamHandle);
    this.checkTrap("folio_checkpoint_close");
    return status;
  }

  /** @internal */
  rawExchangeOpen(cfgJsonUtf8: Uint8Array): { status: number; handle: bigint } {
    const rlib = this.requireReplicationLib();
    const outHandle = new BigUint64Array(1);
    const status = rlib.symbols.folio_exchange_open(
      bufPtr(cfgJsonUtf8),
      cfgJsonUtf8.byteLength,
      ptr(outHandle)
    );
    this.checkTrap("folio_exchange_open");
    return { status, handle: outHandle[0]! };
  }

  /** @internal */
  rawExchangeReceive(handle: bigint, bytes: Uint8Array): number {
    const rlib = this.requireReplicationLib();
    const status = rlib.symbols.folio_exchange_receive(handle, bufPtr(bytes), bytes.byteLength);
    this.checkTrap("folio_exchange_receive");
    return status;
  }

  /** @internal */
  rawExchangeNext(handle: bigint, maxBytes: number): { status: number; bytes: Uint8Array } {
    const rlib = this.requireReplicationLib();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(8192);
    let status = rlib.symbols.folio_exchange_next(
      handle,
      BigInt(maxBytes),
      bufPtr(buf),
      buf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap("folio_exchange_next");
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, "out_total_len");
      buf = new Uint8Array(total);
      status = rlib.symbols.folio_exchange_next(
        handle,
        BigInt(maxBytes),
        bufPtr(buf),
        buf.byteLength,
        ptr(outWritten),
        ptr(outTotal)
      );
      this.checkTrap("folio_exchange_next");
    }
    const written = u64ToSafeNumber(outWritten[0]!, "out_written");
    return { status, bytes: buf.subarray(0, written) };
  }

  /** @internal */
  rawExchangeProvide(handle: bigint, inputJsonUtf8: Uint8Array): number {
    const rlib = this.requireReplicationLib();
    const status = rlib.symbols.folio_exchange_provide(
      handle,
      bufPtr(inputJsonUtf8),
      inputJsonUtf8.byteLength
    );
    this.checkTrap("folio_exchange_provide");
    return status;
  }

  /** @internal */
  rawExchangeCancel(handle: bigint, reasonUtf8: Uint8Array): number {
    const rlib = this.requireReplicationLib();
    const status = rlib.symbols.folio_exchange_cancel(
      handle,
      bufPtr(reasonUtf8),
      reasonUtf8.byteLength
    );
    this.checkTrap("folio_exchange_cancel");
    return status;
  }

  /** @internal */
  rawExchangeProgress(handle: bigint): { status: number; bytes: Uint8Array } {
    const rlib = this.requireReplicationLib();
    const outWritten = new BigUint64Array(1);
    const outTotal = new BigUint64Array(1);
    let buf = new Uint8Array(4096);
    let status = rlib.symbols.folio_exchange_progress(
      handle,
      0n,
      bufPtr(buf),
      buf.byteLength,
      ptr(outWritten),
      ptr(outTotal)
    );
    this.checkTrap("folio_exchange_progress");
    if (status === FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
      const total = u64ToSafeNumber(outTotal[0]!, "out_total_len");
      buf = new Uint8Array(total);
      status = rlib.symbols.folio_exchange_progress(
        handle,
        0n,
        bufPtr(buf),
        buf.byteLength,
        ptr(outWritten),
        ptr(outTotal)
      );
      this.checkTrap("folio_exchange_progress");
    }
    const written = u64ToSafeNumber(outWritten[0]!, "out_written");
    return { status, bytes: buf.subarray(0, written) };
  }

  /** @internal */
  rawExchangeClose(handle: bigint): number {
    const rlib = this.requireReplicationLib();
    const status = rlib.symbols.folio_exchange_close(handle);
    this.checkTrap("folio_exchange_close");
    return status;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    for (const handle of this.planners) this.rawPlannerClose(handle);
    this.plannerLib?.close();
    this.closed = true;
    this.deltaLib?.close();
    this.checkpointLib?.close();
    this.replicationLib?.close();
    this.deltaLib = null;
    this.checkpointLib = null;
    this.replicationLib = null;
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
