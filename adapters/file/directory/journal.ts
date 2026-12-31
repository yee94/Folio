import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DirectoryAdapterError } from "./errors.ts";
import { isPathWithinRoot } from "./paths.ts";

export interface TrackedDocument {
  docId: string;
  path: string;
  sha256: string;
  size: number;
  dev: number | null;
  ino: number | null;
  mtimeMs: number;
  content: string;
}

export type ConflictReason =
  | "external-edit-conflict"
  | "same-name-create"
  | "rename-edit-conflict"
  | "post-crash-external-edit";

export interface ConflictRecord {
  id: string;
  key: string;
  conflictKey: string;
  reason: ConflictReason;
  baseContent: string | null;
  remoteContent: string;
  localContent: string;
  createdAt: number;
}

export type RecoveryReason =
  | "delete-vs-external-edit"
  | "post-crash-delete-conflict";

export interface RecoveryRecord {
  id: string;
  key: string;
  reason: RecoveryReason;
  sha256: string;
  content: string;
  createdAt: number;
}

export interface AdapterPersistedState {
  version: 1;
  hasScanned: boolean;
  documents: Record<string, TrackedDocument>;
  conflicts: ConflictRecord[];
  recovered: RecoveryRecord[];
}

export interface IntentPutOp {
  kind: "put";
  key: string;
  targetContent: string;
  targetHash: string;
  expectedBeforeHash: string | null;
  expectedBeforeContent: string | null;
  tmpPath: string;
  docId: string;
  caseRenameFrom?: string;
  backupTmpPath?: string;
}

export interface IntentDeleteOp {
  kind: "delete";
  key: string;
  expectedBeforeHash: string | null;
  expectedBeforeContent: string | null;
  recoveryRecord?: RecoveryRecord;
}

export interface IntentConflictCopyOp {
  kind: "conflict-copy";
  conflictKey: string;
  content: string;
  targetHash: string;
  tmpPath: string;
  record: ConflictRecord;
}

export type IntentOp = IntentPutOp | IntentDeleteOp | IntentConflictCopyOp;

export interface WriteIntent {
  version: 1;
  id: string;
  createdAt: number;
  ops: IntentOp[];
}

export const STATE_DIR_NAME = ".folio-file";
export const STATE_FILE_NAME = "state.json";
export const STATE_BACKUP_NAME = "state.json.bak";
export const INTENT_FILE_NAME = "intent.json";
export const RECOVERY_DIR_NAME = "recovery";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export const NOFOLLOW_FLAG =
  process.platform !== "win32" && typeof fs.constants.O_NOFOLLOW === "number"
    ? fs.constants.O_NOFOLLOW
    : 0;

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait only if SharedArrayBuffer unavailable
    }
  }
}

export function renameFileSync(srcPath: string, dstPath: string): void {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        process.platform === "win32" &&
        (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      sleepSyncMs(10 * attempt);
    }
  }
}

export function readAllFromFdSync(fd: number, sizeHint = 0): Uint8Array {
  let pos = 0;
  if (sizeHint > 0 && sizeHint <= 64 * 1024 * 1024) {
    const buf = Buffer.allocUnsafe(sizeHint);
    let offset = 0;
    while (offset < sizeHint) {
      const n = fs.readSync(fd, buf, offset, sizeHint - offset, pos);
      if (n === 0) {
        return buf.subarray(0, offset);
      }
      offset += n;
      pos += n;
    }
    // Drain any bytes appended after fstatSync
    const extraChunks: Uint8Array[] = [buf];
    const chunkSize = 16 * 1024;
    while (true) {
      const chunk = Buffer.allocUnsafe(chunkSize);
      const n = fs.readSync(fd, chunk, 0, chunkSize, pos);
      if (n === 0) break;
      pos += n;
      extraChunks.push(chunk.subarray(0, n));
    }
    return extraChunks.length === 1 ? buf : Buffer.concat(extraChunks);
  }

  const chunks: Uint8Array[] = [];
  const chunkSize = 16 * 1024;
  while (true) {
    const chunk = Buffer.allocUnsafe(chunkSize);
    const n = fs.readSync(fd, chunk, 0, chunkSize, pos);
    if (n === 0) break;
    pos += n;
    chunks.push(chunk.subarray(0, n));
  }
  return chunks.length === 0 ? new Uint8Array(0) : Buffer.concat(chunks);
}

export function sha256Utf8(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function generateDocId(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function makeDeterministicId(parts: readonly string[]): string {
  const hash = crypto.createHash("sha256");
  for (const part of parts) {
    hash.update(String(Buffer.byteLength(part, "utf8")));
    hash.update(":");
    hash.update(part, "utf8");
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 16);
}

export function createEmptyState(): AdapterPersistedState {
  return {
    version: 1,
    hasScanned: false,
    documents: Object.create(null),
    conflicts: [],
    recovered: [],
  };
}

export function fsyncDirBestEffort(dirPath: string): void {
  if (process.platform === "win32") return;
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems/platforms do not support fsync on directory fds
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function readRegularFileUtf8Strict(
  fullPath: string,
  key: string,
  encode?: (bytes: Buffer, key: string) => string,
): { content: string; stat: fs.Stats } {
  const openFlags = fs.constants.O_RDONLY | NOFOLLOW_FLAG;
  let fd: number;
  try {
    fd = fs.openSync(fullPath, openFlags);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new DirectoryAdapterError("SYMLINK_FORBIDDEN", `Refusing to follow symlink file: ${key}`, {
        key,
        cause: err,
      });
    }
    throw new DirectoryAdapterError("SCAN_IO_ERROR", `Failed to open file: ${key}`, {
      key,
      cause: err,
    });
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new DirectoryAdapterError("PATH_CONFLICT", `Path is not a regular file: ${key}`, { key });
    }
    const buf = readAllFromFdSync(fd, stat.size);
    let content: string;
    try {
      content = encode ? encode(buf, key) : utf8Decoder.decode(buf);
    } catch (err) {
      throw new DirectoryAdapterError("INVALID_UTF8", `File is not valid UTF-8: ${key}`, {
        key,
        cause: err,
      });
    }
    return { content, stat };
  } catch (err) {
    if (err instanceof DirectoryAdapterError) throw err;
    throw new DirectoryAdapterError("SCAN_IO_ERROR", `Failed to read file: ${key}`, {
      key,
      cause: err,
    });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

export function writeTempFileSync(
  tmpPath: string,
  content: string | Buffer,
  mode = 0o644,
): void {
  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    NOFOLLOW_FLAG;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, flags, mode);
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
      fd = null;
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function atomicWriteFileSync(
  parentDir: string,
  targetPath: string,
  content: string | Buffer,
  options?: {
    tmpPath?: string;
    mode?: number;
    onAfterTempWrite?: () => void;
  },
): void {
  const tmpPath =
    options?.tmpPath ??
    path.join(
      parentDir,
      `.folio-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
    );

  // Remove stale temp file at explicit tmpPath only if it's a regular file (never follow symlink)
  if (options?.tmpPath) {
    try {
      const st = fs.lstatSync(tmpPath);
      if (st.isSymbolicLink()) {
        throw new DirectoryAdapterError(
          "SYMLINK_FORBIDDEN",
          `Temp file path is a symlink: ${tmpPath}`,
        );
      }
      if (st.isFile()) {
        fs.unlinkSync(tmpPath);
      }
    } catch (err: unknown) {
      if (err instanceof DirectoryAdapterError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }

  writeTempFileSync(tmpPath, content, options?.mode ?? 0o644);
  try {
    options?.onAfterTempWrite?.();
    renameFileSync(tmpPath, targetPath);
    fsyncDirBestEffort(parentDir);
  } catch (err) {
    // Only remove temp file if error was NOT an intentional test crash leaving temp file intact?
    // Actually if rename fails we clean up unless hook threw before rename — let caller inspect tmpPath if crash simulated!
    throw err;
  }
}

export function ensureSafeStateDir(stateDir: string, expectedInsideRoot?: string): string {
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(stateDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new DirectoryAdapterError("APPLY_IO_ERROR", `Unable to inspect state dir: ${stateDir}`, {
        cause: err,
      });
    }
  }

  if (!st) {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    st = fs.lstatSync(stateDir);
  }

  if (st.isSymbolicLink()) {
    throw new DirectoryAdapterError(
      "SYMLINK_FORBIDDEN",
      `Adapter state directory must not be a symlink: ${stateDir}`,
    );
  }
  if (!st.isDirectory()) {
    throw new DirectoryAdapterError(
      "PATH_CONFLICT",
      `Adapter state path exists and is not a directory: ${stateDir}`,
    );
  }

  const realStateDir = fs.realpathSync(stateDir);
  if (expectedInsideRoot && !isPathWithinRoot(expectedInsideRoot, realStateDir)) {
    throw new DirectoryAdapterError(
      "PATH_TRAVERSAL",
      `Adapter state directory escapes root: ${stateDir}`,
    );
  }
  return realStateDir;
}

export function inspectSafeStateDirIfExists(stateDir: string, expectedInsideRoot?: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(stateDir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new DirectoryAdapterError("SCAN_IO_ERROR", `Unable to inspect state dir: ${stateDir}`, {
      cause: err,
    });
  }

  if (st.isSymbolicLink()) {
    throw new DirectoryAdapterError(
      "SYMLINK_FORBIDDEN",
      `Adapter state directory must not be a symlink: ${stateDir}`,
    );
  }
  if (!st.isDirectory()) {
    throw new DirectoryAdapterError(
      "PATH_CONFLICT",
      `Adapter state path exists and is not a directory: ${stateDir}`,
    );
  }

  const realStateDir = fs.realpathSync(stateDir);
  if (expectedInsideRoot && !isPathWithinRoot(expectedInsideRoot, realStateDir)) {
    throw new DirectoryAdapterError(
      "PATH_TRAVERSAL",
      `Adapter state directory escapes root: ${stateDir}`,
    );
  }
  return realStateDir;
}

function parseStateJson(raw: string): AdapterPersistedState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AdapterPersistedState>;
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return null;
    const docs: Record<string, TrackedDocument> = Object.create(null);
    if (parsed.documents && typeof parsed.documents === "object") {
      for (const [k, v] of Object.entries(parsed.documents)) {
        if (
          v &&
          typeof v === "object" &&
          typeof v.docId === "string" &&
          typeof v.path === "string" &&
          typeof v.sha256 === "string" &&
          typeof v.content === "string"
        ) {
          docs[k] = {
            docId: v.docId,
            path: v.path,
            sha256: v.sha256,
            size: typeof v.size === "number" ? v.size : Buffer.byteLength(v.content, "utf8"),
            dev: typeof v.dev === "number" ? v.dev : null,
            ino: typeof v.ino === "number" ? v.ino : null,
            mtimeMs: typeof v.mtimeMs === "number" ? v.mtimeMs : 0,
            content: v.content,
          };
        }
      }
    }
    return {
      version: 1,
      hasScanned: Boolean(parsed.hasScanned),
      documents: docs,
      conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
      recovered: Array.isArray(parsed.recovered) ? parsed.recovered : [],
    };
  } catch {
    return null;
  }
}

export function loadPersistedState(
  stateDir: string,
  expectedInsideRoot?: string,
): { state: AdapterPersistedState; restoredFromBackup: boolean; stateCorrupted: boolean } {
  const realDir = inspectSafeStateDirIfExists(stateDir, expectedInsideRoot);
  if (!realDir) {
    return { state: createEmptyState(), restoredFromBackup: false, stateCorrupted: false };
  }

  const statePath = path.join(realDir, STATE_FILE_NAME);
  const backupPath = path.join(realDir, STATE_BACKUP_NAME);

  const tryRead = (filePath: string): { exists: boolean; state: AdapterPersistedState | null } => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { exists: false, state: null };
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new DirectoryAdapterError("SYMLINK_FORBIDDEN", `State file must not be a symlink: ${filePath}`);
    }
    const { content } = readRegularFileUtf8Strict(filePath, path.basename(filePath));
    return { exists: true, state: parseStateJson(content) };
  };

  let primaryCorrupt = false;
  try {
    const primary = tryRead(statePath);
    if (primary.state) {
      return { state: primary.state, restoredFromBackup: false, stateCorrupted: false };
    }
    if (primary.exists) {
      primaryCorrupt = true;
    }
  } catch (err) {
    if (err instanceof DirectoryAdapterError && err.code === "SYMLINK_FORBIDDEN") throw err;
    primaryCorrupt = true;
  }

  try {
    const backup = tryRead(backupPath);
    if (backup.state) {
      return { state: backup.state, restoredFromBackup: true, stateCorrupted: primaryCorrupt };
    }
  } catch (err) {
    if (err instanceof DirectoryAdapterError && err.code === "SYMLINK_FORBIDDEN") throw err;
  }

  return { state: createEmptyState(), restoredFromBackup: false, stateCorrupted: primaryCorrupt };
}

export function savePersistedState(
  stateDir: string,
  state: AdapterPersistedState,
  expectedInsideRoot?: string,
): void {
  const realDir = ensureSafeStateDir(stateDir, expectedInsideRoot);
  const statePath = path.join(realDir, STATE_FILE_NAME);
  const backupPath = path.join(realDir, STATE_BACKUP_NAME);

  // Preserve previous valid state as backup before replacing state.json
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink()) {
      throw new DirectoryAdapterError("SYMLINK_FORBIDDEN", `State file must not be a symlink: ${statePath}`);
    }
    if (st.isFile()) {
      const prevRaw = fs.readFileSync(statePath, "utf8");
      if (parseStateJson(prevRaw) !== null) {
        atomicWriteFileSync(realDir, backupPath, prevRaw, { mode: 0o600 });
      }
    }
  } catch (err: unknown) {
    if (err instanceof DirectoryAdapterError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  const serialized = JSON.stringify(
    {
      version: 1,
      hasScanned: state.hasScanned,
      documents: state.documents,
      conflicts: state.conflicts,
      recovered: state.recovered,
    },
    null,
    2,
  );
  atomicWriteFileSync(realDir, statePath, serialized, { mode: 0o600 });
}

export function saveRecoveryArtifact(
  stateDir: string,
  record: RecoveryRecord,
  expectedInsideRoot?: string,
): void {
  const realDir = ensureSafeStateDir(stateDir, expectedInsideRoot);
  const recoveryDir = path.join(realDir, RECOVERY_DIR_NAME);
  ensureSafeStateDir(recoveryDir, expectedInsideRoot);
  const filePath = path.join(recoveryDir, `${record.id}.json`);
  atomicWriteFileSync(recoveryDir, filePath, JSON.stringify(record, null, 2), { mode: 0o600 });
}

export function removeRecoveryArtifact(
  stateDir: string,
  id: string,
  expectedInsideRoot?: string,
): void {
  const realDir = inspectSafeStateDirIfExists(stateDir, expectedInsideRoot);
  if (!realDir) return;
  const filePath = path.join(realDir, RECOVERY_DIR_NAME, `${id}.json`);
  try {
    const st = fs.lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore missing
  }
}

export function writeIntentSync(
  stateDir: string,
  intent: WriteIntent,
  expectedInsideRoot?: string,
): void {
  const realDir = ensureSafeStateDir(stateDir, expectedInsideRoot);
  const intentPath = path.join(realDir, INTENT_FILE_NAME);
  atomicWriteFileSync(realDir, intentPath, JSON.stringify(intent), { mode: 0o600 });
}

export function readIntentSync(
  stateDir: string,
  expectedInsideRoot?: string,
): { intent: WriteIntent | null; corruptedPath?: string } {
  const realDir = inspectSafeStateDirIfExists(stateDir, expectedInsideRoot);
  if (!realDir) return { intent: null };

  // Clean up any orphaned intent temp files from a crash before intent rename
  try {
    for (const name of fs.readdirSync(realDir)) {
      if (name.startsWith(".folio-tmp-")) {
        const p = path.join(realDir, name);
        try {
          const st = fs.lstatSync(p);
          if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(p);
        } catch {}
      }
    }
  } catch {}

  const intentPath = path.join(realDir, INTENT_FILE_NAME);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(intentPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { intent: null };
    throw new DirectoryAdapterError("RECOVERY_ERROR", `Failed to inspect intent journal: ${intentPath}`, {
      cause: err,
    });
  }

  if (st.isSymbolicLink()) {
    throw new DirectoryAdapterError("SYMLINK_FORBIDDEN", `Intent file must not be a symlink: ${intentPath}`);
  }

  try {
    const { content } = readRegularFileUtf8Strict(intentPath, INTENT_FILE_NAME);
    const parsed = JSON.parse(content) as Partial<WriteIntent>;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === 1 &&
      typeof parsed.id === "string" &&
      Array.isArray(parsed.ops)
    ) {
      return { intent: parsed as WriteIntent };
    }
  } catch {
    // fall through to quarantine corrupt intent
  }

  const corruptName = `intent.corrupt-${Date.now()}.json`;
  const corruptPath = path.join(realDir, corruptName);
  try {
    renameFileSync(intentPath, corruptPath);
    fsyncDirBestEffort(realDir);
  } catch {}
  return { intent: null, corruptedPath: corruptPath };
}

export function clearIntentSync(stateDir: string, expectedInsideRoot?: string): void {
  const realDir = inspectSafeStateDirIfExists(stateDir, expectedInsideRoot);
  if (!realDir) return;
  const intentPath = path.join(realDir, INTENT_FILE_NAME);
  try {
    const st = fs.lstatSync(intentPath);
    if (st.isSymbolicLink()) {
      throw new DirectoryAdapterError("SYMLINK_FORBIDDEN", `Intent file must not be a symlink: ${intentPath}`);
    }
    if (st.isFile()) {
      fs.unlinkSync(intentPath);
      fsyncDirBestEffort(realDir);
    }
  } catch (err: unknown) {
    if (err instanceof DirectoryAdapterError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}
