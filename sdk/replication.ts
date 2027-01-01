import { Database } from "bun:sqlite";
import { createHash } from 'node:crypto';
import {
  FOLIO_ABI_MAJOR,
  FOLIO_CAP_PART_READ,
  FOLIO_CAP_PLANNER,
  FOLIO_ABI_MINOR,
  FOLIO_CAP_CHECKPOINT_STREAM,
  FOLIO_CAP_CHUNKED_READ,
  FOLIO_CAP_DELTA_TX,
  FOLIO_CAP_INSTANCE_TX,
  FOLIO_CAP_JSON_REDUCE,
  FOLIO_CAP_REPLICATION,
  FOLIO_REPLICATION_CAPS,
  FOLIO_REQUIRED_CAPS,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioLibrary,
  FolioTrapError,
  getDefaultLibrary,
  loadFolioLibrary,
  type FolioProgress,
  type Op,
  type State,
} from "../core/index.ts";

export const FOLIO_CONTRACT_ID = "folio.replication/1";
export { FOLIO_CAP_PLANNER, FOLIO_CAP_PART_READ } from "../core/index.ts";
export * from "./planner.ts";

export {
  FOLIO_ABI_MAJOR,
  FOLIO_ABI_MINOR,
  FOLIO_CAP_CHECKPOINT_STREAM,
  FOLIO_CAP_CHUNKED_READ,
  FOLIO_CAP_DELTA_TX,
  FOLIO_CAP_INSTANCE_TX,
  FOLIO_CAP_JSON_REDUCE,
  FOLIO_CAP_REPLICATION,
  FOLIO_REPLICATION_CAPS,
  FOLIO_REQUIRED_CAPS,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  FolioLibrary,
  FolioTrapError,
  getDefaultLibrary,
  loadFolioLibrary,
  type FolioProgress,
  type Op,
  type State,
};

export type OpKind = Op["kind"];
export type Vector = Record<string, number>;
export type OpId = { actor: string; seq: number };
export type MissingRange = { actor: string; from: number; through: number };
export type ChangedKey = { key: string; heads: Op[] };
export type Mutation = { key: string; value: string | null };

export interface DeltaCandidate {
  txId: string;
  batchId: string;
  scope: string;
  baseVector: Vector;
  nextVector: Vector;
  changed: ChangedKey[];
  accepted: OpId[];
  duplicates: OpId[];
}

export interface DeltaProgress {
  scope: string;
  vector: Vector;
  headKeys: number;
  conflictKeys: number;
  pending: boolean;
  committedBatches: number;
  lastCommittedBatch: string;
}

export type Range = { actor: string; fromInclusive: number; throughInclusive: number };
export type Coverage = {
  scope: string;
  formatEpoch: number;
  applied: Vector;
  available: Range[];
  checkpointId?: string;
};

export interface CoversResult {
  covers: boolean;
  comparable: boolean;
  missing: MissingRange[];
  reason?: string;
}

export type GrantOperation = "read" | "write" | "forward" | "checkpoint";

export interface KeyPair {
  privateKey: string;
  publicKey: string;
  actor: string;
}

export interface GrantInput {
  grantId?: string;
  issuer: string;
  tenant: string;
  app: string;
  space: string;
  scopes: string[];
  actor: string;
  publicKey: string;
  deviceId?: string;
  operations: GrantOperation[];
  policyEpoch: number;
  expiresAt: number;
}

export interface SignedGrant extends GrantInput {
  grantId: string;
  signer: string;
  proof: string;
}

export interface SignedEnvelope {
  scope: string;
  formatEpoch: number;
  policyEpoch: number;
  actor: string;
  signer: string;
  grant: SignedGrant;
  op: Op;
  proof: string;
}

export interface AuthPolicy {
  issuer: string;
  tenant: string;
  app: string;
  space: string;
  scope: string;
  policyEpoch: number;
  nowMs?: number;
  trustedIssuers: string[];
  revokedActors?: string[];
  revokedGrantIds?: string[];
  requiredOperation?: GrantOperation;
}

export interface AuthVerifyResult {
  valid: boolean;
  code?: string;
  reason?: string;
}

export interface CheckpointPartMeta {
  partId: string;
  byteLength: number;
  digest: string;
}

export interface CheckpointManifest {
  scope: string;
  formatEpoch: number;
  policyEpoch: number;
  checkpointId: string;
  cut: Vector;
  parts: CheckpointPartMeta[];
  requiredBlocks: string[];
  signer: string;
  proof: string;
}

export interface CheckpointExportOptions {
  formatEpoch?: number;
  policyEpoch?: number;
  chunkBytes?: number;
  requiredBlocks?: string[];
  signer?: string;
  privateKey?: string;
}

export interface CheckpointImportOptions {
  scope: string;
  formatEpoch?: number;
  policyEpoch?: number;
  maxBytes?: number;
  trustedSigners?: string[];
  currentVector?: Vector;
  allowIncomparable?: boolean;
  lib?: FolioLibrary;
}

export interface OpenReplicaOptions {
  scope: string;
  formatEpoch?: number;
  binding?: string;
  checkpoint?: State;
  tail?: Op[];
  prunedFloor?: Vector;
  lib?: FolioLibrary;
  libPath?: string;
}

export interface ExchangeConfig {
  manualWant?: boolean;
  partRead?: boolean;
  scope: string;
  formatEpoch?: number;
  transferId: string;
  role: "initiator" | "responder";
  maxFrameBytes?: number;
  maxBatchBytes?: number;
  policyEpoch: number;
  grantRef: string;
  appliedVector?: Vector;
  availableRanges?: Range[];
  checkpointId?: string;
  prunedFloor?: Vector;
  readOnlyPartial?: boolean;
  authPolicy?: AuthPolicy;
  lib?: FolioLibrary;
}

export type PartRequest = {checkpointId:string; manifestDigest:string; partId:string; offset:number; byteBudget:number};
export type ExchangeAction =
  | ({action:'need_part'} & PartRequest)
  | ({action:'part'; bytes:Uint8Array} & PartRequest)
  | { action: "send"; frame: Uint8Array; envelopeType: string; byteLength: number }
  | { action: "need_local_ops"; ranges: Range[]; byteBudget: number }
  | { action: "need_checkpoint"; checkpointId: string }
  | { action: "apply_batch"; batchId: string; envelopes: SignedEnvelope[]; ranges: Range[] }
  | {
      action: "install_checkpoint";
      manifest: CheckpointManifest;
      parts: Array<{ partId: string; bytes: Uint8Array }>;
    }
  | { action: "gap"; missing: MissingRange[]; checkpointIds: string[]; reason: string }
  | { action: "cancelled"; reason: string }
  | { action: "error"; code: string; message: string; retryable: boolean; resumeHint?: string }
  | { action: "idle"; caughtUp: boolean; peerVector: Vector };

export interface ExchangeProgress {
  scope: string;
  transferId: string;
  saved: boolean;
  received: number;
  applied: number;
  caughtUp: boolean;
  independentlyRecoverable: boolean;
  gaps: MissingRange[];
  conflicts: number;
  itemsSent: number;
  itemsReceived: number;
  itemsApplied: number;
  bytesSent: number;
  bytesReceived: number;
  rateBytesPerSec: number | null;
  etaMs: number | null;
  cancelled: boolean;
}

export type CrashPoint =
  | "before_stage"
  | "during_read_candidate"
  | "during_db_tx"
  | "after_db_before_commit"
  | "after_commit_before_ack";

export interface SqliteHostOptions {
  dbPath: string;
  actor: string;
  privateKey?: string;
  grant?: SignedGrant;
  policy?: Omit<AuthPolicy, "scope">;
  formatEpoch?: number;
  lib?: FolioLibrary;
  libPath?: string;
  crashHook?: (point: CrashPoint) => void;
}

export interface WriteOptions {
  batchId?: string;
  resolve?: boolean;
  targets?: string[];
  expectedVector?: Vector;
  policyEpoch?: number;
}

export interface ApplyRemoteOptions {
  expectedVector?: Vector;
  readOnly?: boolean;
  forwardTargets?: string[];
  nowMs?: number;
}

export interface InstallCheckpointOptions {
  requiredBlocksPresent?: readonly string[];
  formatEpoch?: number;
  policyEpoch?: number;
  maxBytes?: number;
  trustedSigners?: string[];
  allowIncomparable?: boolean;
}

export interface PruneOptions {
  upToVector: Vector;
  replacementCheckpointId: string;
  confirmedRecoverySources: string[];
  requiredBlocksPresent?: string[];
}

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function resolveLib(lib?: FolioLibrary, libPath?: string): { lib: FolioLibrary; owned: boolean } {
  if (lib) return { lib, owned: false };
  if (libPath) return { lib: loadFolioLibrary(libPath), owned: true };
  return { lib: getDefaultLibrary(), owned: false };
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function parseErrorPayload(bytes: Uint8Array, fallback: string): { msg: string; details?: Record<string, unknown> } {
  if (bytes.byteLength === 0) return { msg: fallback };
  try {
    const parsed = JSON.parse(dec.decode(bytes)) as Record<string, unknown>;
    const msg = typeof parsed.error === "string" && parsed.error.length > 0 ? parsed.error : fallback;
    return { msg, details: parsed };
  } catch {
    return { msg: fallback };
  }
}

/* --------------------------------------------------------------------------
 * F1: Single-Partition Incremental Replica
 * -------------------------------------------------------------------------- */

export interface PendingDeltaTx {
  readonly txId: string;
  readonly batchId: string;
  readonly candidate: DeltaCandidate;
  readonly totalBytes: number;
  read(offset: number, capacity: number): { bytes: Uint8Array; nextOffset?: number; totalBytes: number };
  commit(): void;
  abort(): void;
}

export class DeltaReplica {
  readonly scope: string;
  readonly formatEpoch: number;
  private readonly lib: FolioLibrary;
  private readonly ownedLib: boolean;
  private readonly handle: bigint;
  private closed = false;

  /** @internal */
  constructor(scope: string, formatEpoch: number, lib: FolioLibrary, ownedLib: boolean, handle: bigint) {
    this.scope = scope;
    this.formatEpoch = formatEpoch;
    this.lib = lib;
    this.ownedLib = ownedLib;
    this.handle = handle;
  }

  get rawHandle(): bigint {
    return this.handle;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "DeltaReplica is closed");
    }
  }

  private readAllResult(chunkSize = 65536): Uint8Array {
    const parts: Uint8Array[] = [];
    let offset = 0;
    let total = 0;
    const scratch = new Uint8Array(Math.max(1, chunkSize));
    while (true) {
      const res = this.lib.rawReadChunk("result", this.handle, offset, scratch);
      total = res.totalBytes;
      if (res.status !== FOLIO_STATUS.OK && res.status !== FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
        throw new FolioError(res.status, `folio_read_result failed (${res.status})`);
      }
      if (res.written > 0) {
        parts.push(scratch.slice(0, res.written));
        offset += res.written;
      }
      if (res.status === FOLIO_STATUS.OK) break;
      if (res.written === 0) {
        throw new FolioError(FOLIO_STATUS.ERR_INTERNAL, "folio_read_result stalled");
      }
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  stage(batchId: string, expectedVector: Vector | null, ops: readonly Op[]): PendingDeltaTx {
    this.ensureOpen();
    const payloadObj: Record<string, unknown> = { batchId, ops };
    if (expectedVector !== null) {
      payloadObj.expectedVector = expectedVector;
    }
    const reqBytes = enc.encode(JSON.stringify(payloadObj));
    const res = this.lib.rawSubmitDelta(this.handle, reqBytes);
    if (res.status !== FOLIO_STATUS.OK) {
      let errBytes: Uint8Array = new Uint8Array(0);
      if (res.totalBytes > 0) {
        try {
          errBytes = this.readAllResult(Math.max(1024, res.totalBytes));
        } catch {
          // ignore
        }
      }
      const { msg, details } = parseErrorPayload(errBytes, `folio_submit_delta failed (${res.status})`);
      throw new FolioError(res.status, msg, details);
    }

    const candBytes = this.readAllResult(Math.max(1024, res.totalBytes));
    const candidate = JSON.parse(dec.decode(candBytes)) as DeltaCandidate;
    const self = this;
    let settled = false;

    return {
      txId: candidate.txId,
      batchId: candidate.batchId,
      candidate,
      totalBytes: res.totalBytes,
      read(offset: number, capacity: number) {
        self.ensureOpen();
        const cap = Math.max(1, Math.floor(capacity));
        const buf = new Uint8Array(cap);
        const r = self.lib.rawReadChunk("result", self.handle, offset, buf);
        if (r.status !== FOLIO_STATUS.OK && r.status !== FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
          throw new FolioError(r.status, `pending.read failed (${r.status})`);
        }
        const nextOffset = offset + r.written < r.totalBytes ? offset + r.written : undefined;
        return {
          bytes: buf.slice(0, r.written),
          nextOffset,
          totalBytes: r.totalBytes,
        };
      },
      commit() {
        if (settled) {
          throw new FolioError(FOLIO_STATUS.ERR_NO_PENDING, "pending delta already settled");
        }
        self.ensureOpen();
        const rc = self.lib.rawCommit(self.handle);
        if (rc !== FOLIO_STATUS.OK) {
          throw new FolioError(rc, `folio_commit failed (${rc})`);
        }
        settled = true;
      },
      abort() {
        if (settled) return;
        if (!self.closed) {
          const rc = self.lib.rawAbort(self.handle);
          if (rc !== FOLIO_STATUS.OK && rc !== FOLIO_STATUS.ERR_INVALID_HANDLE) {
            throw new FolioError(rc, `folio_abort failed (${rc})`);
          }
        }
        settled = true;
      },
    };
  }

  get(key: string): Op[] {
    this.ensureOpen();
    const res = this.lib.rawReadKey(this.handle, enc.encode(key));
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_read_key failed (${res.status})`);
    }
    const parsed = JSON.parse(dec.decode(res.bytes)) as { found: boolean; heads: Op[] };
    return parsed.heads;
  }

  progress(): DeltaProgress {
    this.ensureOpen();
    const parts: Uint8Array[] = [];
    let offset = 0;
    let total = 0;
    const scratch = new Uint8Array(4096);
    while (true) {
      const r = this.lib.rawReadChunk("progress", this.handle, offset, scratch);
      total = r.totalBytes;
      if (r.status !== FOLIO_STATUS.OK && r.status !== FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
        throw new FolioError(r.status, `folio_read_progress failed (${r.status})`);
      }
      if (r.written > 0) {
        parts.push(scratch.slice(0, r.written));
        offset += r.written;
      }
      if (r.status === FOLIO_STATUS.OK) break;
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    const raw = JSON.parse(dec.decode(out)) as DeltaProgress;
    return {
      ...raw,
      lastCommittedBatch: raw.lastCommittedBatch ?? "",
    };
  }

  readState(chunkSize = 65536): State {
    this.ensureOpen();
    const parts: Uint8Array[] = [];
    let offset = 0;
    let total = 0;
    const scratch = new Uint8Array(Math.max(1, chunkSize));
    while (true) {
      const r = this.lib.rawReadChunk("state", this.handle, offset, scratch);
      total = r.totalBytes;
      if (r.status !== FOLIO_STATUS.OK && r.status !== FOLIO_STATUS.ERR_BUFFER_TOO_SMALL) {
        throw new FolioError(r.status, `folio_read_state failed (${r.status})`);
      }
      if (r.written > 0) {
        parts.push(scratch.slice(0, r.written));
        offset += r.written;
      }
      if (r.status === FOLIO_STATUS.OK) break;
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return JSON.parse(dec.decode(out)) as State;
  }

  exportCheckpoint(options?: CheckpointExportOptions): CheckpointExportStream {
    this.ensureOpen();
    const optsBytes = enc.encode(
      JSON.stringify({
        formatEpoch: options?.formatEpoch ?? this.formatEpoch,
        policyEpoch: options?.policyEpoch ?? 1,
        chunkBytes: options?.chunkBytes ?? 65536,
        requiredBlocks: options?.requiredBlocks ?? [],
        signer: options?.signer ?? "",
        privateKey: options?.privateKey ?? "",
      })
    );
    const res = this.lib.rawCheckpointExportBegin(this.handle, optsBytes);
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_checkpoint_export_begin failed (${res.status})`);
    }
    const manRes = this.lib.rawCheckpointExportManifest(res.streamHandle);
    if (manRes.status !== FOLIO_STATUS.OK) {
      this.lib.rawCheckpointClose(res.streamHandle);
      throw new FolioError(manRes.status, `folio_checkpoint_export_manifest failed (${manRes.status})`);
    }
    const manifest = JSON.parse(dec.decode(manRes.bytes)) as CheckpointManifest;
    return new CheckpointExportStream(this.lib, res.streamHandle, manifest);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.lib.rawCloseHandle(this.handle);
    } finally {
      if (this.ownedLib) {
        this.lib.close();
      }
    }
  }
}

export function openReplica(options: OpenReplicaOptions): DeltaReplica {
  const { lib, owned } = resolveLib(options.lib, options.libPath);
  try {
    const reqObj: Record<string, unknown> = {
      scope: options.scope,
      formatEpoch: options.formatEpoch ?? 1,
    };
    if (options.checkpoint) reqObj.state = options.checkpoint;
    if (options.prunedFloor) reqObj.prunedFloor = options.prunedFloor;
    if (options.tail && options.tail.length > 0) reqObj.tail = options.tail;
    const res = lib.rawRestoreDelta(enc.encode(JSON.stringify(reqObj)));
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_restore_delta failed (${res.status})`);
    }
    return new DeltaReplica(options.scope, options.formatEpoch ?? 1, lib, owned, res.handle);
  } catch (err) {
    if (owned) lib.close();
    throw err;
  }
}

export function restoreReplica(options: OpenReplicaOptions): DeltaReplica {
  return openReplica(options);
}

/* --------------------------------------------------------------------------
 * F5: Streaming Checkpoints
 * -------------------------------------------------------------------------- */

export class CheckpointExportStream {
  readonly manifest: CheckpointManifest;
  private readonly lib: FolioLibrary;
  private readonly handle: bigint;
  private closed = false;

  /** @internal */
  constructor(lib: FolioLibrary, handle: bigint, manifest: CheckpointManifest) {
    this.lib = lib;
    this.handle = handle;
    this.manifest = manifest;
  }

  readPart(partIndex: number): Uint8Array {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "CheckpointExportStream is closed");
    }
    const res = this.lib.rawCheckpointExportPart(this.handle, partIndex);
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_checkpoint_export_part failed (${res.status})`);
    }
    return res.bytes.slice();
  }

  readAllParts(): Map<string, Uint8Array> {
    const map = new Map<string, Uint8Array>();
    for (let i = 0; i < this.manifest.parts.length; i++) {
      map.set(this.manifest.parts[i]!.partId, this.readPart(i));
    }
    return map;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lib.rawCheckpointClose(this.handle);
  }
}

export class CheckpointImportStream {
  readonly manifest: CheckpointManifest;
  private readonly lib: FolioLibrary;
  private readonly handle: bigint;
  private closed = false;

  /** @internal */
  constructor(lib: FolioLibrary, handle: bigint, manifest: CheckpointManifest) {
    this.lib = lib;
    this.handle = handle;
    this.manifest = manifest;
  }

  addPart(partIndex: number, partId: string, bytes: Uint8Array): void {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "CheckpointImportStream is closed");
    }
    const rc = this.lib.rawCheckpointImportPart(this.handle, partIndex, enc.encode(partId), bytes);
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_checkpoint_import_part failed (${rc})`);
    }
  }

  finish(): DeltaReplica {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "CheckpointImportStream is closed");
    }
    const res = this.lib.rawCheckpointImportFinish(this.handle);
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_checkpoint_import_finish failed (${res.status})`);
    }
    this.close();
    return new DeltaReplica(
      this.manifest.scope,
      this.manifest.formatEpoch,
      this.lib,
      false,
      res.replicaHandle
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lib.rawCheckpointClose(this.handle);
  }
}

export function importCheckpoint(
  manifest: CheckpointManifest,
  options: CheckpointImportOptions
): CheckpointImportStream {
  const { lib } = resolveLib(options.lib);
  const manBytes = enc.encode(JSON.stringify(manifest));
  const optsObj: Record<string, unknown> = {
    scope: options.scope,
    allowIncomparable: options.allowIncomparable ?? false,
  };
  if (options.formatEpoch !== undefined) optsObj.formatEpoch = options.formatEpoch;
  if (options.policyEpoch !== undefined) optsObj.policyEpoch = options.policyEpoch;
  if (options.maxBytes !== undefined) optsObj.maxBytes = options.maxBytes;
  if (options.trustedSigners !== undefined) optsObj.trustedSigners = options.trustedSigners;
  if (options.currentVector !== undefined) optsObj.currentVector = options.currentVector;

  const res = lib.rawCheckpointImportBegin(manBytes, enc.encode(JSON.stringify(optsObj)));
  if (res.status !== FOLIO_STATUS.OK) {
    throw new FolioError(res.status, `folio_checkpoint_import_begin failed (${res.status})`);
  }
  return new CheckpointImportStream(lib, res.streamHandle, manifest);
}

export function checkpointDigest(manifest: CheckpointManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

/** Offline sources can use the same requests as negotiated partRead/1 peers. */
export function readCheckpointPart(manifest: CheckpointManifest, request: PartRequest, data: Uint8Array) {
  const meta = manifest.parts.find(p => p.partId === request.partId);
  if (!meta || request.checkpointId !== manifest.checkpointId || request.manifestDigest !== checkpointDigest(manifest)
      || meta.byteLength !== data.length || !Number.isSafeInteger(request.offset) || request.offset < 0
      || !Number.isSafeInteger(request.byteBudget) || request.byteBudget <= 0 || request.offset >= data.length) {
    throw new FolioError(FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT, 'part request outside manifest');
  }
  return data.subarray(request.offset, request.offset + request.byteBudget);
}

export function openCheckpointRecovery(input: CheckpointManifest, options: CheckpointImportOptions & {
  trustedSigners:string[]; policyEpoch:number; cache?:Map<string,Uint8Array>;
}) {
  const manifest: CheckpointManifest = structuredClone(input);
  const digest = checkpointDigest(manifest);
  const cache = options.cache ?? new Map<string,Uint8Array>();
  const opts = {...options, formatEpoch:options.formatEpoch ?? 1, trustedSigners:[...options.trustedSigners], allowIncomparable:true};
  const verifier = importCheckpoint(manifest, opts);
  const complete = new Map<string,Uint8Array>();
  const partial = new Map<string,{bytes:Uint8Array;offset:number}>();
  const index = new Map(manifest.parts.map((m,i)=>[m.partId,i]));
  let closed = false;
  function check() {
    if (closed) throw new FolioError(FOLIO_STATUS.ERR_CANCELLED, 'checkpoint recovery closed');
  }
  for (const [i,m] of manifest.parts.entries()) {
    const key = `${digest}:${m.partId}`;
    const data = cache.get(key);
    if (!data) continue;
    try {
      verifier.addPart(i,m.partId,data);
      complete.set(m.partId,data);
    } catch (error) {
      if (!(error instanceof FolioError) || error.code !== FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT) {
        verifier.close();throw error;
      }
      cache.delete(key);
    }
  }
  const pending = new Map<string,PartRequest & {sourceRef:string}>();
  return {
    next(sources:readonly {ref:string;partIds:readonly string[]}[], limit=32768) {
      check();
      if (!Number.isSafeInteger(limit) || limit < 1) throw new FolioError(FOLIO_STATUS.ERR_INVALID_ARG,'invalid budget');
      for (const [id,r] of pending) {
        if (!sources.some(s=>s.ref===r.sourceRef && s.partIds.includes(id))) pending.delete(id);
      }
      const busy = new Set([...pending.values()].map(r=>r.sourceRef));
      for (const m of manifest.parts) {
        if (complete.has(m.partId) || pending.has(m.partId)) continue;
        const source = sources.find(s=>!busy.has(s.ref) && s.partIds.includes(m.partId));
        if (!source) continue;
        const offset = partial.get(m.partId)?.offset ?? 0;
        const request = {sourceRef:source.ref, checkpointId:manifest.checkpointId, manifestDigest:digest,
          partId:m.partId,offset,byteBudget:Math.min(limit,m.byteLength-offset)};
        pending.set(m.partId,request);
        return {...request};
      }
      return null;
    },
    receive(request:PartRequest & {sourceRef:string}, bytes:Uint8Array) {
      check();
      const {partId}=request;
      const r=pending.get(partId);
      if (!r || r.sourceRef!==request.sourceRef || request.checkpointId!==manifest.checkpointId || request.manifestDigest!==digest
          || request.offset!==r.offset || request.byteBudget!==r.byteBudget || !bytes.length || bytes.length>r.byteBudget) {
        throw new FolioError(FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT,'unrequested checkpoint fragment');
      }
      const i=index.get(partId)!;
      const part=partial.get(partId) ?? {bytes:new Uint8Array(manifest.parts[i]!.byteLength),offset:0};
      part.bytes.set(bytes,r.offset);
      part.offset+=bytes.length;
      if (part.offset===part.bytes.length) {
        partial.delete(partId);
        try { verifier.addPart(i,partId,part.bytes); }
        catch(error) { if(r.offset>0) pending.delete(partId); throw error; }
        cache.set(`${digest}:${partId}`,part.bytes);
        complete.set(partId,part.bytes);
      } else partial.set(partId,part);
      pending.delete(partId);
    },
    install(host:SqliteReplicationHost,requiredBlocksPresent:readonly string[]=[]) {
      check();
      host.installCheckpoint(opts.scope,manifest,complete,{...opts,requiredBlocksPresent});
    },
    close() { closed=true;verifier.close();partial.clear();complete.clear();pending.clear(); },
  };
}

/* --------------------------------------------------------------------------
 * F3 + F4: Coverage, Native Ed25519 Auth & Sans-I/O Partition Exchange
 * -------------------------------------------------------------------------- */

export function covers(
  have: { scope: string; formatEpoch?: number; vector: Vector },
  need: { scope: string; formatEpoch?: number; vector: Vector },
  lib?: FolioLibrary
): CoversResult {
  const eff = lib ?? getDefaultLibrary();
  const payload = enc.encode(
    JSON.stringify({
      have: { scope: have.scope, formatEpoch: have.formatEpoch ?? 1, vector: have.vector },
      need: { scope: need.scope, formatEpoch: need.formatEpoch ?? 1, vector: need.vector },
    })
  );
  const res = eff.rawCovers(payload);
  if (res.status !== FOLIO_STATUS.OK) {
    const { msg, details } = parseErrorPayload(res.bytes, `folio_covers failed (${res.status})`);
    throw new FolioError(res.status, msg, details);
  }
  return JSON.parse(dec.decode(res.bytes)) as CoversResult;
}

export function generateKeyPair(lib?: FolioLibrary): KeyPair {
  const eff = lib ?? getDefaultLibrary();
  const res = eff.rawAuthSign(enc.encode(JSON.stringify({ kind: "keygen" })));
  if (res.status !== FOLIO_STATUS.OK) {
    const { msg } = parseErrorPayload(res.bytes, `folio_auth_sign(keygen) failed (${res.status})`);
    throw new FolioError(res.status, msg);
  }
  return JSON.parse(dec.decode(res.bytes)) as KeyPair;
}

export function issueGrant(input: GrantInput, issuerPrivateKey: string, lib?: FolioLibrary): SignedGrant {
  const eff = lib ?? getDefaultLibrary();
  const res = eff.rawAuthSign(
    enc.encode(JSON.stringify({ kind: "grant", privateKey: issuerPrivateKey, grant: input }))
  );
  if (res.status !== FOLIO_STATUS.OK) {
    const { msg } = parseErrorPayload(res.bytes, `folio_auth_sign(grant) failed (${res.status})`);
    throw new FolioError(res.status, msg);
  }
  return JSON.parse(dec.decode(res.bytes)) as SignedGrant;
}

export function signEnvelope(
  params: { scope: string; formatEpoch?: number; policyEpoch: number; grant: SignedGrant; op: Op },
  actorPrivateKey: string,
  lib?: FolioLibrary
): SignedEnvelope {
  const eff = lib ?? getDefaultLibrary();
  const res = eff.rawAuthSign(
    enc.encode(
      JSON.stringify({
        kind: "envelope",
        privateKey: actorPrivateKey,
        envelope: {
          scope: params.scope,
          formatEpoch: params.formatEpoch ?? 1,
          policyEpoch: params.policyEpoch,
          grant: params.grant,
          op: params.op,
        },
      })
    )
  );
  if (res.status !== FOLIO_STATUS.OK) {
    const { msg } = parseErrorPayload(res.bytes, `folio_auth_sign(envelope) failed (${res.status})`);
    throw new FolioError(res.status, msg);
  }
  return JSON.parse(dec.decode(res.bytes)) as SignedEnvelope;
}

export function verifyGrant(grant: SignedGrant, policy: AuthPolicy, lib?: FolioLibrary): AuthVerifyResult {
  const eff = lib ?? getDefaultLibrary();
  const res = eff.rawAuthVerify(enc.encode(JSON.stringify({ kind: "grant", grant, policy })));
  if (res.status === FOLIO_STATUS.OK || res.status === FOLIO_STATUS.ERR_UNAUTHORIZED) {
    return JSON.parse(dec.decode(res.bytes)) as AuthVerifyResult;
  }
  const { msg } = parseErrorPayload(res.bytes, `folio_auth_verify(grant) failed (${res.status})`);
  throw new FolioError(res.status, msg);
}

export function verifyEnvelope(
  envelope: SignedEnvelope,
  policy: AuthPolicy,
  lib?: FolioLibrary
): AuthVerifyResult {
  const eff = lib ?? getDefaultLibrary();
  const res = eff.rawAuthVerify(enc.encode(JSON.stringify({ kind: "envelope", envelope, policy })));
  if (res.status === FOLIO_STATUS.OK || res.status === FOLIO_STATUS.ERR_UNAUTHORIZED) {
    return JSON.parse(dec.decode(res.bytes)) as AuthVerifyResult;
  }
  const { msg } = parseErrorPayload(res.bytes, `folio_auth_verify(envelope) failed (${res.status})`);
  throw new FolioError(res.status, msg);
}

export class PartitionExchange {
  private readonly lib: FolioLibrary;
  private readonly handle: bigint;
  private readonly startedAtMs: number;
  private closed = false;

  /** @internal */
  constructor(lib: FolioLibrary, handle: bigint) {
    this.lib = lib;
    this.handle = handle;
    this.startedAtMs = performance.now();
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "PartitionExchange is closed");
    }
  }

  receive(bytes: Uint8Array): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeReceive(this.handle, bytes);
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_receive failed (${rc})`);
    }
  }

  next(maxBytes = 65536): ExchangeAction {
    this.ensureOpen();
    const res = this.lib.rawExchangeNext(this.handle, maxBytes);
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_exchange_next failed (${res.status})`);
    }
    const raw = JSON.parse(dec.decode(res.bytes)) as Record<string, unknown>;
    if (raw.action === "send") {
      return {
        action: "send",
        frame: decodeBase64(String(raw.frameBase64 ?? "")),
        envelopeType: String(raw.envelopeType ?? ""),
        byteLength: Number(raw.byteLength ?? 0),
      };
    }
    if (raw.action === 'part') {
      const {bytesBase64,...part} = raw;
      return {...part, bytes:decodeBase64(String(bytesBase64))} as ExchangeAction;
    }
    if (raw.action === "install_checkpoint") {
      const parts = Array.isArray(raw.parts)
        ? (raw.parts as Array<{ partId: string; bytesBase64: string }>).map((p) => ({
            partId: p.partId,
            bytes: decodeBase64(p.bytesBase64),
          }))
        : [];
      return {
        action: "install_checkpoint",
        manifest: raw.manifest as CheckpointManifest,
        parts,
      };
    }
    return raw as unknown as ExchangeAction;
  }

  private request(input:object) {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(this.handle,enc.encode(JSON.stringify(input)));
    if (rc !== FOLIO_STATUS.OK) throw new FolioError(rc,`exchange request failed (${rc})`);
  }

  want(ranges: Range[], byteBudget: number) { this.request({kind:'want',ranges,byteBudget}); }
  wantPart(request: PartRequest) { this.request({...request,kind:'want_part'}); }
  providePart(request: PartRequest, bytes: Uint8Array) {
    this.request({...request,kind:'part',bytesBase64:encodeBase64(bytes)});
  }

  provideLocalOps(batchId: string, envelopes: SignedEnvelope[], ranges: Range[], more = false): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(JSON.stringify({ kind: "local_ops", batchId, envelopes, ranges, more }))
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(local_ops) failed (${rc})`);
    }
  }

  provideApplied(
    batchId: string,
    vector: Vector,
    opts?: { conflicts?: number; independentlyRecoverable?: boolean }
  ): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(
        JSON.stringify({
          kind: "applied",
          batchId,
          vector,
          conflicts: opts?.conflicts,
          independentlyRecoverable: opts?.independentlyRecoverable,
        })
      )
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(applied) failed (${rc})`);
    }
  }

  provideGap(
    missing: MissingRange[],
    checkpointIds: string[],
    reason: "missing_predecessor" | "pruned" | "stale_base"
  ): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(JSON.stringify({ kind: "gap", missing, checkpointIds, reason }))
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(gap) failed (${rc})`);
    }
  }

  provideCheckpointManifest(manifest: CheckpointManifest): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(JSON.stringify({ kind: "checkpoint_manifest", manifest }))
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(checkpoint_manifest) failed (${rc})`);
    }
  }

  provideCheckpointChunk(partId: string, offset: number, bytes: Uint8Array): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(
        JSON.stringify({
          kind: "checkpoint_chunk",
          partId,
          offset,
          bytesBase64: encodeBase64(bytes),
        })
      )
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(checkpoint_chunk) failed (${rc})`);
    }
  }

  updatePolicy(policyEpoch: number, revokedActors?: string[]): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeProvide(
      this.handle,
      enc.encode(JSON.stringify({ kind: "policy_update", policyEpoch, revokedActors: revokedActors ?? [] }))
    );
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_provide(policy_update) failed (${rc})`);
    }
  }

  cancel(reason = "cancelled"): void {
    this.ensureOpen();
    const rc = this.lib.rawExchangeCancel(this.handle, enc.encode(reason));
    if (rc !== FOLIO_STATUS.OK) {
      throw new FolioError(rc, `folio_exchange_cancel failed (${rc})`);
    }
  }

  progress(): ExchangeProgress {
    this.ensureOpen();
    const res = this.lib.rawExchangeProgress(this.handle);
    if (res.status !== FOLIO_STATUS.OK) {
      throw new FolioError(res.status, `folio_exchange_progress failed (${res.status})`);
    }
    const prog = JSON.parse(dec.decode(res.bytes)) as ExchangeProgress;
    const elapsedSec = (performance.now() - this.startedAtMs) / 1000;
    const totalBytes = prog.bytesSent + prog.bytesReceived;
    if (elapsedSec > 0.05 && totalBytes > 0) {
      prog.rateBytesPerSec = Math.round(totalBytes / elapsedSec);
    } else {
      prog.rateBytesPerSec = null;
    }
    prog.etaMs = null;
    return prog;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lib.rawExchangeClose(this.handle);
  }
}

export function createExchange(config: ExchangeConfig): PartitionExchange {
  const { lib } = resolveLib(config.lib);
  if (config.manualWant && !lib.hasCapability(FOLIO_CAP_PLANNER)) {
    throw new FolioError(FOLIO_STATUS.ERR_UNSUPPORTED, 'bounded want unavailable');
  }
  const cfgBytes = enc.encode(
    JSON.stringify({
      scope: config.scope,
      manualWant: config.manualWant ?? false,
      partRead: !!config.partRead && lib.hasCapability(FOLIO_CAP_PART_READ),
      formatEpoch: config.formatEpoch ?? 1,
      transferId: config.transferId,
      role: config.role,
      maxFrameBytes: config.maxFrameBytes ?? 65536,
      maxBatchBytes: config.maxBatchBytes ?? 262144,
      policyEpoch: config.policyEpoch,
      grantRef: config.grantRef,
      appliedVector: config.appliedVector ?? {},
      availableRanges: config.availableRanges ?? [],
      checkpointId: config.checkpointId ?? "",
      prunedFloor: config.prunedFloor ?? {},
      readOnlyPartial: config.readOnlyPartial ?? false,
    })
  );
  const res = lib.rawExchangeOpen(cfgBytes);
  if (res.status !== FOLIO_STATUS.OK) {
    throw new FolioError(res.status, `folio_exchange_open failed (${res.status})`);
  }
  return new PartitionExchange(lib, res.handle);
}

/* --------------------------------------------------------------------------
 * F3: Link-level Rate Cap & Interactive-Priority Scheduler
 * -------------------------------------------------------------------------- */

export type TransferPriority = "interactive" | "background";

interface ScheduledItem<T> {
  partition: string;
  bytes: number;
  priority: TransferPriority;
  run: () => T;
}

export class ExchangeLinkScheduler {
  private readonly maxBytesPerSec: number;
  private tokens: number;
  private lastRefillMs: number;
  private readonly interactiveQueue: ScheduledItem<unknown>[] = [];
  private readonly backgroundQueue: ScheduledItem<unknown>[] = [];

  constructor(opts: { maxBytesPerSec: number; burstBytes?: number }) {
    this.maxBytesPerSec = Math.max(1, opts.maxBytesPerSec);
    this.tokens = opts.burstBytes ?? this.maxBytesPerSec;
    this.lastRefillMs = performance.now();
  }

  enqueue<T>(partition: string, bytes: number, priority: TransferPriority, run: () => T): void {
    const item: ScheduledItem<unknown> = { partition, bytes, priority, run };
    if (priority === "interactive") {
      this.interactiveQueue.push(item);
    } else {
      this.backgroundQueue.push(item);
    }
  }

  private refill(nowMs: number): void {
    const dt = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    this.lastRefillMs = nowMs;
    this.tokens = Math.min(this.maxBytesPerSec, this.tokens + dt * this.maxBytesPerSec);
  }

  drainNext(nowMs = performance.now()): { partition: string; bytes: number; result: unknown } | null {
    this.refill(nowMs);
    const queue = this.interactiveQueue.length > 0 ? this.interactiveQueue : this.backgroundQueue;
    if (queue.length === 0) return null;
    const head = queue[0]!;
    if (head.bytes > this.tokens && head.priority !== "interactive") {
      return null;
    }
    queue.shift();
    this.tokens = Math.max(0, this.tokens - head.bytes);
    return { partition: head.partition, bytes: head.bytes, result: head.run() };
  }

  get pendingCount(): number {
    return this.interactiveQueue.length + this.backgroundQueue.length;
  }
}

/* --------------------------------------------------------------------------
 * F2: Reference Transactional SQLite Host (Atomic Disk Tx + Recovery + YR Replica)
 * -------------------------------------------------------------------------- */

function headsToValues(heads: readonly Op[]): readonly (string | null)[] {
  return heads.map((h) => (h.kind === "delete" ? null : h.value));
}

export interface OutboxEntry {
  target: string;
  opId: string;
  scope: string;
  actor: string;
  seq: number;
  envelope: SignedEnvelope;
}

export interface QuarantinedEntry {
  scope: string;
  actor: string;
  seq: number;
  reason: string;
  op: Op;
}

export class SqliteReplicationHost {
  private readonly db: Database;
  private readonly lib: FolioLibrary;
  private readonly ownedLib: boolean;
  private readonly actor: string;
  private readonly privateKey?: string;
  private readonly grant?: SignedGrant;
  private policy?: Omit<AuthPolicy, "scope">;
  private readonly formatEpoch: number;
  private readonly crashHook?: (point: CrashPoint) => void;
  private readonly replicas = new Map<string, DeltaReplica>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  private batchCounter = 0;
  private closed = false;

  constructor(options: SqliteHostOptions) {
    const { lib, owned } = resolveLib(options.lib, options.libPath);
    this.lib = lib;
    this.ownedLib = owned;
    this.actor = options.actor;
    this.privateKey = options.privateKey;
    this.grant = options.grant;
    this.policy = options.policy ? { ...options.policy } : undefined;
    this.formatEpoch = options.formatEpoch ?? 1;
    this.crashHook = options.crashHook;

    this.db = new Database(options.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS heads (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        heads_json TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE IF NOT EXISTS vectors (
        scope TEXT NOT NULL,
        actor TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (scope, actor)
      );
      CREATE TABLE IF NOT EXISTS pruned_floor (
        scope TEXT NOT NULL,
        actor TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (scope, actor)
      );
      CREATE TABLE IF NOT EXISTS journal (
        scope TEXT NOT NULL,
        actor TEXT NOT NULL,
        seq INTEGER NOT NULL,
        op_json TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        PRIMARY KEY (scope, actor, seq)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        target TEXT NOT NULL,
        op_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        actor TEXT NOT NULL,
        seq INTEGER NOT NULL,
        envelope_json TEXT NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (target, op_id)
      );
      CREATE TABLE IF NOT EXISTS cursors (
        scope TEXT NOT NULL,
        consumer_id TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        PRIMARY KEY (scope, consumer_id)
      );
      CREATE TABLE IF NOT EXISTS projections (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        values_json TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE IF NOT EXISTS checkpoints (
        scope TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, checkpoint_id)
      );
      CREATE TABLE IF NOT EXISTS quarantine (
        scope TEXT NOT NULL,
        actor TEXT NOT NULL,
        seq INTEGER NOT NULL,
        reason TEXT NOT NULL,
        op_json TEXT NOT NULL,
        PRIMARY KEY (scope, actor, seq)
      );
    `);
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_HANDLE, "SqliteReplicationHost is closed");
    }
  }

  private loadScopeFromDb(scope: string): { state: State; prunedFloor: Vector } {
    const vector: Vector = Object.create(null);
    const vecRows = this.db
      .query<{ actor: string; seq: number }, [string]>("SELECT actor, seq FROM vectors WHERE scope = ?")
      .all(scope);
    for (const r of vecRows) {
      if (r.seq > 0) vector[r.actor] = r.seq;
    }

    const prunedFloor: Vector = Object.create(null);
    const pfRows = this.db
      .query<{ actor: string; seq: number }, [string]>("SELECT actor, seq FROM pruned_floor WHERE scope = ?")
      .all(scope);
    for (const r of pfRows) {
      if (r.seq > 0) prunedFloor[r.actor] = r.seq;
    }

    const heads: Record<string, Op[]> = Object.create(null);
    const headRows = this.db
      .query<{ key: string; heads_json: string }, [string]>("SELECT key, heads_json FROM heads WHERE scope = ?")
      .all(scope);
    for (const r of headRows) {
      heads[r.key] = JSON.parse(r.heads_json) as Op[];
    }
    return { state: { scope, vector, heads }, prunedFloor };
  }

  private ensureReplica(scope: string): DeltaReplica {
    this.ensureOpen();
    let rep = this.replicas.get(scope);
    if (!rep || rep.isClosed) {
      const { state, prunedFloor } = this.loadScopeFromDb(scope);
      rep = openReplica({
        scope,
        formatEpoch: this.formatEpoch,
        checkpoint: state,
        prunedFloor,
        lib: this.lib,
      });
      this.replicas.set(scope, rep);
    }
    return rep;
  }

  private invalidateReplica(scope: string): void {
    const rep = this.replicas.get(scope);
    if (rep) {
      this.replicas.delete(scope);
      if (!rep.isClosed) rep.close();
    }
  }

  private notify(scope: string, keys: readonly string[]): void {
    if (keys.length === 0) return;
    for (const listener of this.listeners) {
      listener(scope, keys);
    }
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  updatePolicy(patch: Partial<Omit<AuthPolicy, "scope">>): void {
    this.ensureOpen();
    if (!this.policy) {
      throw new FolioError(FOLIO_STATUS.ERR_INVALID_STATE, "host policy not initialized");
    }
    this.policy = { ...this.policy, ...patch };
  }

  vector(scope: string): Record<string, number> {
    this.ensureOpen();
    const out: Record<string, number> = Object.create(null);
    const rows = this.db
      .query<{ actor: string; seq: number }, [string]>("SELECT actor, seq FROM vectors WHERE scope = ?")
      .all(scope);
    for (const r of rows) {
      if (r.seq > 0) out[r.actor] = r.seq;
    }
    return out;
  }

  get(scope: string, key: string): readonly (string | null)[] {
    this.ensureOpen();
    const row = this.db
      .query<{ values_json: string }, [string, string]>(
        "SELECT values_json FROM projections WHERE scope = ? AND key = ?"
      )
      .get(scope, key);
    if (!row) return [];
    return JSON.parse(row.values_json) as (string | null)[];
  }

  getHeads(scope: string, key: string): readonly Op[] {
    this.ensureOpen();
    const row = this.db
      .query<{ heads_json: string }, [string, string]>(
        "SELECT heads_json FROM heads WHERE scope = ? AND key = ?"
      )
      .get(scope, key);
    if (!row) return [];
    return JSON.parse(row.heads_json) as Op[];
  }

  *scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    this.ensureOpen();
    const rows = this.db
      .query<{ key: string; values_json: string }, [string]>(
        "SELECT key, values_json FROM projections WHERE scope = ? ORDER BY key ASC"
      )
      .all(scope);
    for (const row of rows) {
      if (row.key.startsWith(prefix)) {
        yield [row.key, JSON.parse(row.values_json) as (string | null)[]];
      }
    }
  }

  availableRanges(scope: string): Range[] {
    this.ensureOpen();
    const rows = this.db
      .query<{ actor: string; min_seq: number; max_seq: number }, [string]>(
        "SELECT actor, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM journal WHERE scope = ? GROUP BY actor ORDER BY actor ASC"
      )
      .all(scope);
    return rows.map((r) => ({
      actor: r.actor,
      fromInclusive: r.min_seq,
      throughInclusive: r.max_seq,
    }));
  }

  async write(
    scope: string,
    changes: readonly Mutation[],
    opts?: WriteOptions
  ): Promise<DeltaCandidate> {
    this.ensureOpen();
    const rep = this.ensureReplica(scope);
    const baseVec = this.vector(scope);
    const expectedVec = opts?.expectedVector ?? baseVec;

    // Enforce F4 write authorization when policy is configured
    if (this.policy) {
      if (this.policy.revokedActors?.includes(this.actor)) {
        throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, `local actor '${this.actor}' is revoked`);
      }
      if (this.grant) {
        const res = verifyGrant(
          this.grant,
          { ...this.policy, scope, nowMs: Date.now(), requiredOperation: "write" },
          this.lib
        );
        if (!res.valid) {
          throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, res.reason ?? res.code ?? "unauthorized");
        }
      }
    }

    this.crashHook?.("before_stage");

    const workDeps: Vector = { ...baseVec };
    const ops: Op[] = [];
    const envelopes: SignedEnvelope[] = [];
    const policyEpoch = opts?.policyEpoch ?? this.policy?.policyEpoch ?? 1;

    for (const ch of changes) {
      const nextSeq = (workDeps[this.actor] ?? 0) + 1;
      const kind: OpKind = ch.value === null ? "delete" : opts?.resolve ? "resolve" : "put";
      const op: Op = {
        scope,
        actor: this.actor,
        seq: nextSeq,
        deps: { ...workDeps },
        key: ch.key,
        kind,
        value: ch.value === null ? "" : ch.value,
      };
      workDeps[this.actor] = nextSeq;
      ops.push(op);

      if (this.privateKey && this.grant) {
        envelopes.push(
          signEnvelope(
            { scope, formatEpoch: this.formatEpoch, policyEpoch, grant: this.grant, op },
            this.privateKey,
            this.lib
          )
        );
      } else {
        envelopes.push({
          scope,
          formatEpoch: this.formatEpoch,
          policyEpoch,
          actor: this.actor,
          signer: "",
          grant: this.grant ?? ({} as SignedGrant),
          op,
          proof: "",
        });
      }
    }

    const batchId = opts?.batchId ?? `local-${++this.batchCounter}`;
    const pending = rep.stage(batchId, expectedVec, ops);

    try {
      this.crashHook?.("during_read_candidate");
      const cand = pending.candidate;

      const persistTx = this.db.transaction(() => {
        // Re-verify baseline vector inside SQLite IMMEDIATE transaction
        const dbVec = this.vector(scope);
        for (const k of new Set([...Object.keys(dbVec), ...Object.keys(cand.baseVector)])) {
          if ((dbVec[k] ?? 0) !== (cand.baseVector[k] ?? 0)) {
            throw new FolioError(FOLIO_STATUS.ERR_STALE_BASE, "concurrent SQLite baseline vector conflict");
          }
        }

        const upsertHead = this.db.query(
          "INSERT INTO heads(scope, key, heads_json) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET heads_json = excluded.heads_json"
        );
        const upsertProj = this.db.query(
          "INSERT INTO projections(scope, key, values_json) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET values_json = excluded.values_json"
        );
        for (const ch of cand.changed) {
          upsertHead.run(scope, ch.key, JSON.stringify(ch.heads));
          upsertProj.run(scope, ch.key, JSON.stringify(headsToValues(ch.heads)));
        }

        const upsertVec = this.db.query(
          "INSERT INTO vectors(scope, actor, seq) VALUES (?, ?, ?) ON CONFLICT(scope, actor) DO UPDATE SET seq = excluded.seq"
        );
        for (const [actor, seq] of Object.entries(cand.nextVector)) {
          upsertVec.run(scope, actor, seq);
        }

        const insertJournal = this.db.query(
          "INSERT OR IGNORE INTO journal(scope, actor, seq, op_json, envelope_json) VALUES (?, ?, ?, ?, ?)"
        );
        const insertOutbox = this.db.query(
          "INSERT OR IGNORE INTO outbox(target, op_id, scope, actor, seq, envelope_json, acked) VALUES (?, ?, ?, ?, ?, ?, 0)"
        );
        const targets = opts?.targets ?? [];
        for (let i = 0; i < ops.length; i++) {
          const op = ops[i]!;
          const env = envelopes[i]!;
          const envJson = JSON.stringify(env);
          insertJournal.run(scope, op.actor, op.seq, JSON.stringify(op), envJson);
          const opId = `${op.actor}:${op.seq}`;
          for (const target of targets) {
            insertOutbox.run(target, opId, scope, op.actor, op.seq, envJson);
          }
        }

        const upsertCursor = this.db.query(
          "INSERT INTO cursors(scope, consumer_id, vector_json) VALUES (?, ?, ?) ON CONFLICT(scope, consumer_id) DO UPDATE SET vector_json = excluded.vector_json"
        );
        upsertCursor.run(scope, "local", JSON.stringify(cand.nextVector));

        this.crashHook?.("during_db_tx");
      });

      persistTx.immediate();
    } catch (err) {
      pending.abort();
      throw err;
    }

    // Disk transaction succeeded! If a crash occurs before in-memory commit, invalidate handle so reopen restores cleanly.
    try {
      this.crashHook?.("after_db_before_commit");
      pending.commit();
    } catch (err) {
      this.invalidateReplica(scope);
      throw err;
    }

    this.crashHook?.("after_commit_before_ack");
    this.notify(
      scope,
      pending.candidate.changed.map((c) => c.key)
    );
    return pending.candidate;
  }

  private requireBase(scope: string, expected: Vector): void {
    const current = this.vector(scope);
    for (const actor of new Set([...Object.keys(expected), ...Object.keys(current)])) {
      if ((expected[actor] ?? 0) !== (current[actor] ?? 0)) {
        throw new FolioError(FOLIO_STATUS.ERR_STALE_BASE, 'concurrent SQLite baseline vector conflict');
      }
    }
  }

  async applyRemoteBatch(
    scope: string,
    batchId: string,
    envelopes: readonly SignedEnvelope[],
    opts?: ApplyRemoteOptions
  ): Promise<DeltaCandidate> {
    this.ensureOpen();
    const rep = this.ensureReplica(scope);

    // F4 pre-receive verification before staging!
    if (this.policy) {
      const pol: AuthPolicy = {
        ...this.policy,
        scope,
        nowMs: opts?.nowMs ?? Date.now(),
        requiredOperation: "write",
      };
      for (const env of envelopes) {
        const v = verifyEnvelope(env, pol, this.lib);
        if (!v.valid) {
          if (v.code === "revoked" || v.code === "expired" || v.code === "policy_epoch_mismatch") {
            this.db
              .query(
                "INSERT OR REPLACE INTO quarantine(scope, actor, seq, reason, op_json) VALUES (?, ?, ?, ?, ?)"
              )
              .run(scope, env.op.actor, env.op.seq, v.code ?? "unauthorized", JSON.stringify(env.op));
          }
          throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, v.reason ?? v.code ?? "unauthorized", {
            code: v.code,
          });
        }
      }
    }

    this.crashHook?.('before_stage');
    const ops = envelopes.map((e) => e.op);
    const pending = rep.stage(batchId, opts?.expectedVector ?? null, ops);

    try {
      const cand = pending.candidate;
      this.crashHook?.('during_read_candidate');
      const acceptedSet = new Set(cand.accepted.map((a) => `${a.actor}:${a.seq}`));
      const persistTx = this.db.transaction(() => {
        this.requireBase(scope, cand.baseVector);
        if (this.policy) {
          const policy: AuthPolicy = {...this.policy, scope, nowMs: opts?.nowMs ?? Date.now(), requiredOperation:'write'};
          for (const env of envelopes) {
            if (env.formatEpoch !== this.formatEpoch || !verifyEnvelope(env, policy, this.lib).valid) {
              throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, 'authorization changed before commit');
            }
          }
        }
        const upsertHead = this.db.query(
          "INSERT INTO heads(scope, key, heads_json) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET heads_json = excluded.heads_json"
        );
        const upsertProj = this.db.query(
          "INSERT INTO projections(scope, key, values_json) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET values_json = excluded.values_json"
        );
        for (const ch of cand.changed) {
          upsertHead.run(scope, ch.key, JSON.stringify(ch.heads));
          upsertProj.run(scope, ch.key, JSON.stringify(headsToValues(ch.heads)));
        }
        const upsertVec = this.db.query(
          "INSERT INTO vectors(scope, actor, seq) VALUES (?, ?, ?) ON CONFLICT(scope, actor) DO UPDATE SET seq = excluded.seq"
        );
        for (const [actor, seq] of Object.entries(cand.nextVector)) {
          upsertVec.run(scope, actor, seq);
        }
        const insertJournal = this.db.query(
          "INSERT OR IGNORE INTO journal(scope, actor, seq, op_json, envelope_json) VALUES (?, ?, ?, ?, ?)"
        );
        const insertOutbox = this.db.query(
          "INSERT OR IGNORE INTO outbox(target, op_id, scope, actor, seq, envelope_json, acked) VALUES (?, ?, ?, ?, ?, ?, 0)"
        );
        // Forwarders preserve ORIGINAL signed envelopes verbatim (never rewriting actor/signer!)
        const forwardTargets = opts?.readOnly ? [] : (opts?.forwardTargets ?? []);
        for (const env of envelopes) {
          const opId = `${env.op.actor}:${env.op.seq}`;
          if (!acceptedSet.has(opId)) continue;
          const envJson = JSON.stringify(env);
          insertJournal.run(scope, env.op.actor, env.op.seq, JSON.stringify(env.op), envJson);
          for (const target of forwardTargets) {
            insertOutbox.run(target, opId, scope, env.op.actor, env.op.seq, envJson);
          }
        }
        this.crashHook?.('during_db_tx');
      });
      persistTx.immediate();
    } catch (err) {
      pending.abort();
      if (err instanceof FolioError && err.code === FOLIO_STATUS.ERR_STALE_BASE) this.invalidateReplica(scope);
      throw err;
    }

    try {
      this.crashHook?.('after_db_before_commit');
      pending.commit();
    } catch (err) {
      this.invalidateReplica(scope);
      throw err;
    }
    this.crashHook?.('after_commit_before_ack');
    this.notify(
      scope,
      pending.candidate.changed.map((c) => c.key)
    );
    return pending.candidate;
  }

  listOutbox(scope: string, target?: string): OutboxEntry[] {
    this.ensureOpen();
    const rows = target
      ? this.db
          .query<
            { target: string; op_id: string; scope: string; actor: string; seq: number; envelope_json: string },
            [string, string]
          >(
            "SELECT target, op_id, scope, actor, seq, envelope_json FROM outbox WHERE scope = ? AND target = ? AND acked = 0 ORDER BY actor ASC, seq ASC"
          )
          .all(scope, target)
      : this.db
          .query<
            { target: string; op_id: string; scope: string; actor: string; seq: number; envelope_json: string },
            [string]
          >(
            "SELECT target, op_id, scope, actor, seq, envelope_json FROM outbox WHERE scope = ? AND acked = 0 ORDER BY target ASC, actor ASC, seq ASC"
          )
          .all(scope);
    return rows.map((r) => ({
      target: r.target,
      opId: r.op_id,
      scope: r.scope,
      actor: r.actor,
      seq: r.seq,
      envelope: JSON.parse(r.envelope_json) as SignedEnvelope,
    }));
  }

  ackOutbox(scope: string, target: string, upToVector: Vector): void {
    this.ensureOpen();
    const stmt = this.db.query(
      "UPDATE outbox SET acked = 1 WHERE scope = ? AND target = ? AND actor = ? AND seq <= ?"
    );
    const tx = this.db.transaction(() => {
      for (const [actor, seq] of Object.entries(upToVector)) {
        stmt.run(scope, target, actor, seq);
      }
    });
    tx.immediate();
  }

  readJournalRanges(
    scope: string,
    ranges: readonly Range[],
    maxBytes = 262144
  ): { envelopes: SignedEnvelope[]; ranges: Range[]; more: boolean } {
    this.ensureOpen();
    const envelopes: SignedEnvelope[] = [];
    const outRanges: Range[] = [];
    let usedBytes = 0;
    let more = false;

    for (const r of ranges) {
      const rows = this.db
        .query<{ seq: number; envelope_json: string }, [string, string, number, number]>(
          "SELECT seq, envelope_json FROM journal WHERE scope = ? AND actor = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC"
        )
        .iterate(scope, r.actor, r.fromInclusive, r.throughInclusive);

      let firstSeq = 0;
      let lastSeq = 0;
      for (const row of rows) {
        const len = Buffer.byteLength(row.envelope_json);
        if (usedBytes + len > maxBytes) {
          more = true;
          break;
        }
        envelopes.push(JSON.parse(row.envelope_json) as SignedEnvelope);
        usedBytes += len;
        if (firstSeq === 0) firstSeq = row.seq;
        lastSeq = row.seq;
      }
      if (firstSeq > 0) {
        outRanges.push({ actor: r.actor, fromInclusive: firstSeq, throughInclusive: lastSeq });
      }
      if (more) break;
    }

    return { envelopes, ranges: outRanges, more };
  }

  exportCheckpoint(
    scope: string,
    opts?: CheckpointExportOptions
  ): { manifest: CheckpointManifest; parts: Map<string, Uint8Array> } {
    this.ensureOpen();
    const rep = this.ensureReplica(scope);
    const stream = rep.exportCheckpoint(opts);
    try {
      const parts = stream.readAllParts();
      const manifest = stream.manifest;
      // Record exported checkpoint metadata so pruneJournal can verify it later
      const maxGenRow = this.db
        .query<{ g: number | null }, [string]>("SELECT MAX(generation) AS g FROM checkpoints WHERE scope = ?")
        .get(scope);
      const nextGen = (maxGenRow?.g ?? 0) + 1;
      this.db
        .query(
          "INSERT OR REPLACE INTO checkpoints(scope, checkpoint_id, generation, manifest_json, active) VALUES (?, ?, ?, ?, 1)"
        )
        .run(scope, manifest.checkpointId, nextGen, JSON.stringify(manifest));
      return { manifest, parts };
    } finally {
      stream.close();
    }
  }

  installCheckpoint(
    scope: string,
    manifest: CheckpointManifest,
    parts: Map<string, Uint8Array> | Array<{ partId: string; bytes: Uint8Array }>,
    opts?: InstallCheckpointOptions
  ): void {
    this.ensureOpen();
    const partMap = parts instanceof Map ? parts : new Map(parts.map((p) => [p.partId, p.bytes]));
    const currentVec = this.vector(scope);
    if (manifest.requiredBlocks.some(id => !opts?.requiredBlocksPresent?.includes(id))) {
      throw new FolioError(FOLIO_STATUS.ERR_MISSING_DEPS, 'checkpoint required block missing');
    }
    if (this.policy && manifest.policyEpoch !== this.policy.policyEpoch) {
      throw new FolioError(FOLIO_STATUS.ERR_UNAUTHORIZED, 'checkpoint policy changed');
    }

    // Pre-verify binding, policyEpoch, signer, quota, and cut coverage against current local vector!
    const imp = importCheckpoint(manifest, {
      scope,
      formatEpoch: opts?.formatEpoch ?? this.formatEpoch,
      policyEpoch: opts?.policyEpoch ?? this.policy?.policyEpoch,
      maxBytes: opts?.maxBytes,
      trustedSigners: opts?.trustedSigners,
      currentVector: currentVec,
      allowIncomparable: opts?.allowIncomparable ?? false,
      lib: this.lib,
    });

    let newReplica: DeltaReplica;
    try {
      for (let i = 0; i < manifest.parts.length; i++) {
        const meta = manifest.parts[i]!;
        const data = partMap.get(meta.partId);
        if (!data) {
          throw new FolioError(
            FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT,
            `missing checkpoint part '${meta.partId}'`
          );
        }
        imp.addPart(i, meta.partId, data);
      }
      newReplica = imp.finish();
    } catch (err) {
      imp.close();
      throw err;
    }

    let newState: State;
    try {
      // Replay every surviving local branch on the isolated candidate in journal order.
      // Never advance the pruning floor beyond the signed checkpoint cut.
      if (opts?.allowIncomparable) {
        const rows = this.db.query<{op_json:string}, [string,string]>(
          `SELECT j.op_json FROM journal AS j LEFT JOIN json_each(?) AS cut ON cut.key = j.actor
           WHERE j.scope = ? AND j.seq > COALESCE(cut.value, 0) ORDER BY j.rowid`
        ).iterate(JSON.stringify(manifest.cut), scope);
        let tail: Op[] = [];
        let size = 0;
        for (const row of rows) {
          const bytes = Buffer.byteLength(row.op_json);
          if (tail.length && size + bytes > 262144) {
            newReplica.stage('checkpoint-tail', null, tail).commit();
            tail = [];
            size = 0;
          }
          tail.push(JSON.parse(row.op_json) as Op);
          size += bytes;
        }
        if (tail.length) newReplica.stage('checkpoint-tail', null, tail).commit();
      }
      newState = newReplica.readState();
      if (!covers({scope, vector:newState.vector}, {scope, vector:currentVec}, this.lib).covers) {
        throw new FolioError(FOLIO_STATUS.ERR_INCOMPARABLE, 'local tail incomplete');
      }
    } catch (error) {
      newReplica.close();
      throw error;
    }
    const maxGenRow = this.db
      .query<{ g: number | null }, [string]>("SELECT MAX(generation) AS g FROM checkpoints WHERE scope = ?")
      .get(scope);
    const nextGen = (maxGenRow?.g ?? 0) + 1;

    // Atomic single-transaction generation switch in SQLite (previous view stays intact on any error)
    const switchTx = this.db.transaction(() => {
      this.requireBase(scope, currentVec);
      this.db.query("DELETE FROM heads WHERE scope = ?").run(scope);
      this.db.query("DELETE FROM projections WHERE scope = ?").run(scope);
      this.db.query("DELETE FROM vectors WHERE scope = ?").run(scope);

      const insHead = this.db.query("INSERT INTO heads(scope, key, heads_json) VALUES (?, ?, ?)");
      const insProj = this.db.query("INSERT INTO projections(scope, key, values_json) VALUES (?, ?, ?)");
      for (const [k, tips] of Object.entries(newState.heads)) {
        insHead.run(scope, k, JSON.stringify(tips));
        insProj.run(scope, k, JSON.stringify(headsToValues(tips)));
      }

      const insVec = this.db.query("INSERT INTO vectors(scope, actor, seq) VALUES (?, ?, ?)");
      const upsertPf = this.db.query(
        "INSERT INTO pruned_floor(scope, actor, seq) VALUES (?, ?, ?) ON CONFLICT(scope, actor) DO UPDATE SET seq = MAX(seq, excluded.seq)"
      );
      for (const [actor, seq] of Object.entries(newState.vector)) {
        insVec.run(scope, actor, seq);
        if (manifest.cut[actor]) upsertPf.run(scope, actor, manifest.cut[actor]);
      }

      this.db.query("UPDATE checkpoints SET active = 0 WHERE scope = ?").run(scope);
      this.db
        .query(
          "INSERT OR REPLACE INTO checkpoints(scope, checkpoint_id, generation, manifest_json, active) VALUES (?, ?, ?, ?, 1)"
        )
        .run(scope, manifest.checkpointId, nextGen, JSON.stringify(manifest));
      this.crashHook?.('during_db_tx');
    });
    try {
      switchTx.immediate();
      this.crashHook?.('after_db_before_commit');
    } catch (error) {
      newReplica.close();
      this.invalidateReplica(scope);
      throw error;
    }

    const oldRep = this.replicas.get(scope);
    this.replicas.set(scope, newReplica);
    if (oldRep && !oldRep.isClosed) {
      oldRep.close();
    }
    this.notify(scope, Object.keys(newState.heads));
  }

  pruneJournal(scope: string, opts: PruneOptions): { prunedCount: number; prunedFloor: Vector } {
    this.ensureOpen();
    if (!opts.confirmedRecoverySources || opts.confirmedRecoverySources.length === 0) {
      throw new FolioError(
        FOLIO_STATUS.ERR_INVALID_STATE,
        "cannot prune journal without confirmed recovery sources"
      );
    }
    const cpRow = this.db
      .query<{ manifest_json: string }, [string, string]>(
        "SELECT manifest_json FROM checkpoints WHERE scope = ? AND checkpoint_id = ?"
      )
      .get(scope, opts.replacementCheckpointId);
    if (!cpRow) {
      throw new FolioError(
        FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT,
        `replacement checkpoint '${opts.replacementCheckpointId}' not verified locally`
      );
    }
    const manifest = JSON.parse(cpRow.manifest_json) as CheckpointManifest;
    // Verify replacement checkpoint covers upToVector
    const cov = covers(
      { scope, formatEpoch: this.formatEpoch, vector: manifest.cut },
      { scope, formatEpoch: this.formatEpoch, vector: opts.upToVector },
      this.lib
    );
    if (!cov.covers) {
      throw new FolioError(
        FOLIO_STATUS.ERR_INCOMPARABLE,
        "replacement checkpoint cut does not cover prune target vector"
      );
    }
    // Verify requiredBlocks present if declared
    if (manifest.requiredBlocks.length > 0) {
      const present = new Set(opts.requiredBlocksPresent ?? []);
      for (const blk of manifest.requiredBlocks) {
        if (!present.has(blk)) {
          throw new FolioError(
            FOLIO_STATUS.ERR_CORRUPT_CHECKPOINT,
            `missing required block '${blk}' before pruning`
          );
        }
      }
    }

    let prunedCount = 0;
    const tx = this.db.transaction(() => {
      const delStmt = this.db.query("DELETE FROM journal WHERE scope = ? AND actor = ? AND seq <= ?");
      const upsertPf = this.db.query(
        "INSERT INTO pruned_floor(scope, actor, seq) VALUES (?, ?, ?) ON CONFLICT(scope, actor) DO UPDATE SET seq = MAX(seq, excluded.seq)"
      );
      for (const [actor, seq] of Object.entries(opts.upToVector)) {
        if (seq <= 0) continue;
        const info = delStmt.run(scope, actor, seq);
        prunedCount += info.changes;
        upsertPf.run(scope, actor, seq);
      }
    });
    tx.immediate();

    // Note: heads table (including deletion tombstone barriers!) is NEVER deleted by journal pruning!
    this.invalidateReplica(scope);
    const { prunedFloor } = this.loadScopeFromDb(scope);
    return { prunedCount, prunedFloor };
  }

  quarantineActor(scope: string, actor: string, reason: string): number {
    this.ensureOpen();
    const rows = this.db
      .query<{ seq: number; op_json: string }, [string, string]>(
        "SELECT seq, op_json FROM journal WHERE scope = ? AND actor = ? ORDER BY seq ASC"
      )
      .all(scope, actor);
    const ins = this.db.query(
      "INSERT OR REPLACE INTO quarantine(scope, actor, seq, reason, op_json) VALUES (?, ?, ?, ?, ?)"
    );
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        ins.run(scope, actor, r.seq, reason, r.op_json);
      }
    });
    tx.immediate();
    return rows.length;
  }

  listQuarantined(scope: string): QuarantinedEntry[] {
    this.ensureOpen();
    const rows = this.db
      .query<{ scope: string; actor: string; seq: number; reason: string; op_json: string }, [string]>(
        "SELECT scope, actor, seq, reason, op_json FROM quarantine WHERE scope = ? ORDER BY actor ASC, seq ASC"
      )
      .all(scope);
    return rows.map((r) => ({
      scope: r.scope,
      actor: r.actor,
      seq: r.seq,
      reason: r.reason,
      op: JSON.parse(r.op_json) as Op,
    }));
  }

  async resubmitQuarantined(
    scope: string,
    fromActor: string,
    opts?: WriteOptions
  ): Promise<DeltaCandidate | null> {
    this.ensureOpen();
    const entries = this.listQuarantined(scope).filter((e) => e.actor === fromActor);
    if (entries.length === 0) return null;
    const changes: Mutation[] = entries.map((e) => ({
      key: e.op.key,
      value: e.op.kind === "delete" ? null : e.op.value,
    }));
    const cand = await this.write(scope, changes, opts);
    this.db.query("DELETE FROM quarantine WHERE scope = ? AND actor = ?").run(scope, fromActor);
    return cand;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const rep of this.replicas.values()) {
      if (!rep.isClosed) rep.close();
    }
    this.replicas.clear();
    // Strict close finalizes all cached queries and immediately releases OS file/WAL handles (critical on Windows).
    this.db.close(true);
    if (this.ownedLib) {
      this.lib.close();
    }
  }
}

export function openSqliteHost(options: SqliteHostOptions): SqliteReplicationHost {
  return new SqliteReplicationHost(options);
}
