import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Adapter, Change } from "../../sdk/types.ts";
import { MarkdownAdapterError } from "./errors.ts";
import { mergeThreeWay, computeLineSimilarity } from "./merge.ts";
import {
  DEFAULT_MARKDOWN_EXTENSIONS,
  assertNoBatchPathCollisions,
  assertSafeSegments,
  buildConflictKey,
  detectCaseInsensitiveFs,
  ensureSafeParentDirs,
  extractIcloudPlaceholderTarget,
  excludedFile,
  findActualEntryName,
  hasExactDiskCasing,
  isHiddenSegment,
  isPathWithinRoot,
  isSamePath,
  isSelectedFileName,
  normalizeExtensions,
  resolveCanonicalRoot,
  validateMarkdownKey,
} from "./paths.ts";
import {
  type AdapterPersistedState,
  type ConflictRecord,
  type IntentConflictCopyOp,
  type IntentDeleteOp,
  type IntentOp,
  type IntentPutOp,
  NOFOLLOW_FLAG,
  type RecoveryRecord,
  STATE_DIR_NAME,
  type TrackedDocument,
  type WriteIntent,
  atomicWriteFileSync,
  clearIntentSync,
  createEmptyState,
  fsyncDirBestEffort,
  generateDocId,
  loadPersistedState,
  makeDeterministicId,
  readAllFromFdSync,
  readIntentSync,
  readRegularFileUtf8Strict,
  removeRecoveryArtifact,
  renameFileSync,
  savePersistedState,
  saveRecoveryArtifact,
  sha256Utf8,
  writeIntentSync,
  writeTempFileSync,
} from "./journal.ts";

export { MarkdownAdapterError, type MarkdownAdapterErrorCode } from "./errors.ts";
export { mergeThreeWay, diffLines, splitLinesPreservingEndings, computeLineSimilarity, type LineEdit } from "./merge.ts";
export { validateMarkdownKey, buildConflictKey, DEFAULT_MARKDOWN_EXTENSIONS } from "./paths.ts";
export type {
  TrackedDocument,
  ConflictRecord,
  ConflictReason,
  RecoveryRecord,
  RecoveryReason,
} from "./journal.ts";

export type CrashHookPhase = "after-intent" | "after-temp-write" | "after-rename";

export interface MarkdownAdapterOptions {
  /** Selected Markdown extensions (case-insensitive). Defaults to `[".md", ".markdown"]`. */
  extensions?: readonly string[];
  /** Optional external directory for adapter metadata/journal/recovery. Defaults to `<directory>/.folio-md`. */
  stateDir?: string;
  /** Detect POSIX dataless/cloud-evicted files (`size > 0 && blocks === 0`). Defaults to `true`. */
  detectDatalessPlaceholders?: boolean;
  /** Optional custom predicate to flag cloud placeholder files during scan. */
  isCloudPlaceholder?: (key: string, fullPath: string, stat: fs.Stats) => boolean;
  /** Optional deterministic fault-injection hook for crash recovery tests. */
  onCrashHook?: (phase: CrashHookPhase, target: string) => void;
}

export interface RenameDetection {
  docId: string;
  from: string;
  to: string;
  via: "inode" | "content-hash";
}

export interface ScanReport {
  renames: RenameDetection[];
  skippedSymlinks: string[];
  preservedPlaceholders: string[];
  skippedUndownloadedPlaceholders: string[];
  recoveredFromIntent: boolean;
  warnings: string[];
}

export interface RecoveryReport {
  recovered: boolean;
  replayedOps: number;
  confirmedAlreadyApplied: number;
  conflictsCreated: number;
  recoveredEditsSaved: number;
  restoredStateFromBackup: boolean;
  corruptedIntentQuarantined?: string;
}

export interface DocumentSnapshot {
  docId: string;
  path: string;
  content: string;
}

export interface MergedDocumentResult {
  docId: string;
  path: string;
  content: string;
  pathConflict?: {
    leftPath: string;
    rightPath: string;
  };
  contentConflict?: {
    baseContent: string;
    leftContent: string;
    rightContent: string;
    conflictKey: string;
  };
}

/**
 * Deterministic, symmetric three-way merge for stable-docId Markdown documents where
 * path renames and body edits merge independently.
 */
export function mergeDocumentState(
  base: DocumentSnapshot,
  left: DocumentSnapshot,
  right: DocumentSnapshot,
  extensions: readonly string[] = DEFAULT_MARKDOWN_EXTENSIONS,
): MergedDocumentResult {
  const normalizedExts = normalizeExtensions(extensions);
  validateMarkdownKey(base.path, normalizedExts);
  validateMarkdownKey(left.path, normalizedExts);
  validateMarkdownKey(right.path, normalizedExts);

  // 1. Merge path independently of content
  let mergedPath: string;
  let pathConflict: MergedDocumentResult["pathConflict"];
  if (left.path === right.path) {
    mergedPath = left.path;
  } else if (left.path === base.path) {
    mergedPath = right.path;
  } else if (right.path === base.path) {
    mergedPath = left.path;
  } else {
    // Both renamed to different paths: deterministic lexicographical primary + conflict metadata
    mergedPath = left.path < right.path ? left.path : right.path;
    pathConflict = {
      leftPath: left.path < right.path ? left.path : right.path,
      rightPath: left.path < right.path ? right.path : left.path,
    };
  }

  // 2. Merge content independently of path via deterministic 3-way line merge
  const mergedContent = mergeThreeWay(base.content, left.content, right.content);
  if (mergedContent !== null) {
    return {
      docId: base.docId,
      path: mergedPath,
      content: mergedContent,
      ...(pathConflict ? { pathConflict } : {}),
    };
  }

  // Symmetric deterministic ordering for conflicting content
  const [primaryContent, secondaryContent] =
    left.content <= right.content ? [left.content, right.content] : [right.content, left.content];

  return {
    docId: base.docId,
    path: mergedPath,
    content: primaryContent,
    ...(pathConflict ? { pathConflict } : {}),
    contentConflict: {
      baseContent: base.content,
      leftContent: primaryContent,
      rightContent: secondaryContent,
      conflictKey: buildConflictKey(mergedPath, secondaryContent, normalizedExts),
    },
  };
}

function makeTempPath(parentDir: string): string {
  return path.join(
    parentDir,
    `.folio-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
}

function unlinkIfRegularFile(filePath: string): void {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isFile() && !st.isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore missing or inaccessible temp cleanup
  }
}

function cleanupEmptyParentDirs(canonicalRoot: string, filePath: string): void {
  let current = path.dirname(filePath);
  while (!isSamePath(canonicalRoot, current) && isPathWithinRoot(canonicalRoot, current)) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      break;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) break;
    let entries: string[];
    try {
      entries = fs.readdirSync(current);
    } catch {
      break;
    }
    if (entries.length > 0) break;
    try {
      fs.rmdirSync(current);
    } catch {
      break;
    }
    current = path.dirname(current);
  }
}

export function isDatalessPlaceholderStat(
  stat: Pick<fs.Stats, "size" | "blocks">,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // On Windows, NTFS/Win32 does not populate POSIX st_blocks (libuv/Bun reports blocks === 0 for all regular files).
  if (platform === "win32") return false;
  return typeof stat.blocks === "number" && stat.size > 0 && stat.blocks === 0;
}

function isDatalessPlaceholder(stat: fs.Stats): boolean {
  return isDatalessPlaceholderStat(stat);
}

function upsertConflict(state: AdapterPersistedState, record: ConflictRecord): boolean {
  const idx = state.conflicts.findIndex((c) => c.id === record.id);
  if (idx >= 0) {
    state.conflicts[idx] = record;
    return false;
  }
  state.conflicts.push(record);
  return true;
}

function upsertRecovered(state: AdapterPersistedState, record: RecoveryRecord): boolean {
  const idx = state.recovered.findIndex((r) => r.id === record.id);
  if (idx >= 0) {
    state.recovered[idx] = record;
    return false;
  }
  state.recovered.push(record);
  return true;
}

function statToTrackedDoc(
  key: string,
  docId: string,
  content: string,
  sha256: string,
  stat: fs.Stats,
): TrackedDocument {
  return {
    docId,
    path: key,
    sha256,
    size: stat.size,
    dev: typeof stat.dev === "number" ? stat.dev : null,
    ino: typeof stat.ino === "number" ? stat.ino : null,
    mtimeMs: stat.mtimeMs,
    content,
  };
}

export class MarkdownAdapter implements Adapter {
  readonly adapterKind: 'file' | 'markdown';
  private readonly directory: string;
  private readonly extensions: string[];
  private readonly customStateDir?: string;
  private readonly detectDatalessPlaceholders: boolean;
  private readonly isCloudPlaceholderHook?: (key: string, fullPath: string, stat: fs.Stats) => boolean;
  private readonly onCrashHook?: (phase: CrashHookPhase, target: string) => void;

  private closed = false;
  private cachedCaseInsensitive: boolean | null = null;
  private memoryState: AdapterPersistedState | null = null;
  private lastScanReport: ScanReport = {
    renames: [],
    skippedSymlinks: [],
    preservedPlaceholders: [],
    skippedUndownloadedPlaceholders: [],
    recoveredFromIntent: false,
    warnings: [],
  };

  constructor(directory: string, options?: MarkdownAdapterOptions, private readonly codec?: {
    encode(bytes: Buffer, key: string): string;
    decode(value: string): Buffer;
  }) {
    this.adapterKind = codec ? 'file' : 'markdown';
    if (typeof directory !== "string" || directory.trim().length === 0) {
      throw new MarkdownAdapterError("ROOT_UNAVAILABLE", "Markdown directory must be a non-empty path");
    }
    this.directory = directory;
    this.extensions = codec ? ['*'] : normalizeExtensions(options?.extensions);
    this.customStateDir = options?.stateDir;
    this.detectDatalessPlaceholders = options?.detectDatalessPlaceholders ?? true;
    this.isCloudPlaceholderHook = options?.isCloudPlaceholder;
    this.onCrashHook = options?.onCrashHook;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new MarkdownAdapterError("ADAPTER_CLOSED", "MarkdownAdapter has been closed");
    }
  }

  private resolveContext(): {
    canonicalRoot: string;
    stateDir: string;
    expectedInsideRoot?: string;
    caseInsensitive: boolean;
  } {
    this.assertOpen();
    const canonicalRoot = resolveCanonicalRoot(this.directory);
    const stateDir = this.customStateDir
      ? path.resolve(this.customStateDir)
      : path.join(canonicalRoot, this.codec ? '.folio-file' : STATE_DIR_NAME);
    const expectedInsideRoot = this.customStateDir ? undefined : canonicalRoot;
    if (this.cachedCaseInsensitive === null) {
      this.cachedCaseInsensitive = detectCaseInsensitiveFs(canonicalRoot);
    }
    return {
      canonicalRoot,
      stateDir,
      expectedInsideRoot,
      caseInsensitive: this.cachedCaseInsensitive,
    };
  }

  private loadCurrentState(stateDir: string, expectedInsideRoot?: string): {
    state: AdapterPersistedState;
    restoredFromBackup: boolean;
    stateCorrupted: boolean;
  } {
    const loaded = loadPersistedState(stateDir, expectedInsideRoot);
    if (
      !loaded.state.hasScanned &&
      Object.keys(loaded.state.documents).length === 0 &&
      this.memoryState !== null
    ) {
      return { state: this.memoryState, restoredFromBackup: false, stateCorrupted: false };
    }
    this.memoryState = loaded.state;
    return loaded;
  }

  private saveCurrentState(
    stateDir: string,
    state: AdapterPersistedState,
    expectedInsideRoot?: string,
    allowReadOnlyFallback = false,
  ): string | null {
    this.memoryState = state;
    try {
      savePersistedState(stateDir, state, expectedInsideRoot);
      return null;
    } catch (err) {
      if (err instanceof MarkdownAdapterError && err.code === "SYMLINK_FORBIDDEN") {
        throw err;
      }
      if (allowReadOnlyFallback) {
        return `Unable to persist adapter metadata (read-only fallback): ${String(err)}`;
      }
      throw err;
    }
  }

  /**
   * Recover any uncommitted write-ahead intent left behind by an interrupted `apply()`.
   * Safe to call repeatedly (idempotent) and invoked automatically by `scan()` and `apply()`.
   */
  recover(): RecoveryReport {
    const { canonicalRoot, stateDir, expectedInsideRoot, caseInsensitive } = this.resolveContext();
    const { state, restoredFromBackup } = this.loadCurrentState(stateDir, expectedInsideRoot);
    const { intent, corruptedPath } = readIntentSync(stateDir, expectedInsideRoot);

    const report: RecoveryReport = {
      recovered: false,
      replayedOps: 0,
      confirmedAlreadyApplied: 0,
      conflictsCreated: 0,
      recoveredEditsSaved: 0,
      restoredStateFromBackup: restoredFromBackup,
      ...(corruptedPath ? { corruptedIntentQuarantined: corruptedPath } : {}),
    };

    if (!intent) {
      if (restoredFromBackup) {
        this.saveCurrentState(stateDir, state, expectedInsideRoot, true);
      }
      return report;
    }

    report.recovered = true;

    for (const op of intent.ops) {
      if (op.kind === "conflict-copy") {
        this.recoverConflictCopyOp(canonicalRoot, state, op, report);
      } else if (op.kind === "put") {
        this.recoverPutOp(canonicalRoot, state, op, caseInsensitive, report);
      } else if (op.kind === "delete") {
        this.recoverDeleteOp(canonicalRoot, stateDir, expectedInsideRoot, state, op, caseInsensitive, report);
      }
    }

    this.saveCurrentState(stateDir, state, expectedInsideRoot, false);
    clearIntentSync(stateDir, expectedInsideRoot);
    return report;
  }

  private recoverConflictCopyOp(
    canonicalRoot: string,
    state: AdapterPersistedState,
    op: IntentConflictCopyOp,
    report: RecoveryReport,
  ): void {
    unlinkIfRegularFile(op.tmpPath);
    const segments = validateMarkdownKey(op.conflictKey, this.extensions);
    const { fullPath, targetStat } = assertSafeSegments(canonicalRoot, segments, op.conflictKey);

    if (targetStat) {
      const existing = readRegularFileUtf8Strict(fullPath, op.conflictKey, this.codec?.encode);
      if (sha256Utf8(existing.content) === op.targetHash) {
        // Conflict copy already atomically committed before crash
        const existingDoc = state.documents[op.conflictKey];
        state.documents[op.conflictKey] = statToTrackedDoc(
          op.conflictKey,
          existingDoc?.docId ?? generateDocId(),
          op.content,
          op.targetHash,
          existing.stat,
        );
        upsertConflict(state, op.record);
        report.confirmedAlreadyApplied++;
        return;
      }
    }

    const parentDir = ensureSafeParentDirs(canonicalRoot, segments, op.conflictKey);
    atomicWriteFileSync(parentDir, fullPath, this.codec?.decode(op.content) ?? op.content);
    const st = fs.lstatSync(fullPath);
    state.documents[op.conflictKey] = statToTrackedDoc(
      op.conflictKey,
      generateDocId(),
      op.content,
      op.targetHash,
      st,
    );
    upsertConflict(state, op.record);
    report.replayedOps++;
    report.conflictsCreated++;
  }

  private recoverPutOp(
    canonicalRoot: string,
    state: AdapterPersistedState,
    op: IntentPutOp,
    caseInsensitive: boolean,
    report: RecoveryReport,
  ): void {
    unlinkIfRegularFile(op.tmpPath);
    const segments = validateMarkdownKey(op.key, this.extensions);
    const { fullPath, targetStat } = assertSafeSegments(canonicalRoot, segments, op.key);
    const parentDir = path.dirname(fullPath);

    // Handle interrupted case-only rename
    if (op.caseRenameFrom && caseInsensitive) {
      const actualName = targetStat ? findActualEntryName(parentDir, path.basename(fullPath)) : null;
      const expectedBase = path.basename(fullPath);

      if (targetStat && actualName === expectedBase) {
        if (op.backupTmpPath) unlinkIfRegularFile(op.backupTmpPath);
        delete state.documents[op.caseRenameFrom];
        const disk = readRegularFileUtf8Strict(fullPath, op.key, this.codec?.encode);
        if (sha256Utf8(disk.content) === op.targetHash) {
          state.documents[op.key] = statToTrackedDoc(op.key, op.docId, op.targetContent, op.targetHash, disk.stat);
          report.confirmedAlreadyApplied++;
          return;
        }
        // Target already has final casing but was modified externally post-crash:
        // fall through to standard post-crash external-edit merge/conflict handling below.
      } else {
        // Finish the interrupted case-only rename
        const safeParent = ensureSafeParentDirs(canonicalRoot, segments, op.key);
        const oldFullPath = path.join(canonicalRoot, ...validateMarkdownKey(op.caseRenameFrom, this.extensions));
        const backupPath = op.backupTmpPath ?? makeTempPath(safeParent);
        if (targetStat && actualName !== expectedBase) {
          const actualOldPath = path.join(safeParent, actualName ?? path.basename(oldFullPath));
          try {
            if (fs.lstatSync(actualOldPath).isFile()) {
              renameFileSync(actualOldPath, backupPath);
            }
          } catch {}
        }
        atomicWriteFileSync(safeParent, fullPath, this.codec?.decode(op.targetContent) ?? op.targetContent);
        unlinkIfRegularFile(backupPath);
        fsyncDirBestEffort(safeParent);

        const st = fs.lstatSync(fullPath);
        delete state.documents[op.caseRenameFrom];
        state.documents[op.key] = statToTrackedDoc(op.key, op.docId, op.targetContent, op.targetHash, st);
        report.replayedOps++;
        return;
      }
    }

    if (targetStat) {
      const disk = readRegularFileUtf8Strict(fullPath, op.key, this.codec?.encode);
      const diskHash = sha256Utf8(disk.content);

      // Post-rename crash: target already matches desired hash -> confirm without rewriting!
      if (diskHash === op.targetHash) {
        state.documents[op.key] = statToTrackedDoc(op.key, op.docId, op.targetContent, op.targetHash, disk.stat);
        report.confirmedAlreadyApplied++;
        return;
      }

      // Pre-rename crash: file still matches expected pre-apply hash -> replay atomic write
      if (op.expectedBeforeHash !== null && diskHash === op.expectedBeforeHash) {
        const safeParent = ensureSafeParentDirs(canonicalRoot, segments, op.key);
        atomicWriteFileSync(safeParent, fullPath, this.codec?.decode(op.targetContent) ?? op.targetContent);
        const st = fs.lstatSync(fullPath);
        state.documents[op.key] = statToTrackedDoc(op.key, op.docId, op.targetContent, op.targetHash, st);
        report.replayedOps++;
        return;
      }

      // External edit occurred AFTER the crash: merge or preserve conflict copy
      const safeParent = ensureSafeParentDirs(canonicalRoot, segments, op.key);
      const merged =
        op.expectedBeforeContent !== null
          ? this.merge(op.expectedBeforeContent, disk.content, op.targetContent)
          : null;

      if (merged !== null) {
        const mergedHash = sha256Utf8(merged);
        atomicWriteFileSync(safeParent, fullPath, this.codec?.decode(merged) ?? merged);
        const st = fs.lstatSync(fullPath);
        state.documents[op.key] = statToTrackedDoc(op.key, op.docId, merged, mergedHash, st);
        report.replayedOps++;
        return;
      }

      // Unmergeable post-crash external edit: write remote target and keep conflict copy of disk content
      const conflictKey = buildConflictKey(op.key, disk.content, this.extensions);
      const conflictSegs = validateMarkdownKey(conflictKey, this.extensions);
      const { fullPath: conflictFullPath } = assertSafeSegments(canonicalRoot, conflictSegs, conflictKey);
      const conflictParent = ensureSafeParentDirs(canonicalRoot, conflictSegs, conflictKey);
      atomicWriteFileSync(conflictParent, conflictFullPath, this.codec?.decode(disk.content) ?? disk.content);
      const conflictStat = fs.lstatSync(conflictFullPath);

      atomicWriteFileSync(safeParent, fullPath, this.codec?.decode(op.targetContent) ?? op.targetContent);
      const targetNewStat = fs.lstatSync(fullPath);

      const record: ConflictRecord = {
        id: makeDeterministicId(["post-crash-external-edit", op.key, conflictKey, diskHash, op.targetHash]),
        key: op.key,
        conflictKey,
        reason: "post-crash-external-edit",
        baseContent: op.expectedBeforeContent,
        remoteContent: op.targetContent,
        localContent: disk.content,
        createdAt: Date.now(),
      };
      upsertConflict(state, record);
      state.documents[conflictKey] = statToTrackedDoc(
        conflictKey,
        generateDocId(),
        disk.content,
        diskHash,
        conflictStat,
      );
      state.documents[op.key] = statToTrackedDoc(
        op.key,
        op.docId,
        op.targetContent,
        op.targetHash,
        targetNewStat,
      );
      report.replayedOps++;
      report.conflictsCreated++;
      return;
    }

    // Target file does not exist yet: replay atomic write
    const safeParent = ensureSafeParentDirs(canonicalRoot, segments, op.key);
    atomicWriteFileSync(safeParent, fullPath, this.codec?.decode(op.targetContent) ?? op.targetContent);
    const st = fs.lstatSync(fullPath);
    state.documents[op.key] = statToTrackedDoc(op.key, op.docId, op.targetContent, op.targetHash, st);
    report.replayedOps++;
  }

  private recoverDeleteOp(
    canonicalRoot: string,
    stateDir: string,
    expectedInsideRoot: string | undefined,
    state: AdapterPersistedState,
    op: IntentDeleteOp,
    caseInsensitive: boolean,
    report: RecoveryReport,
  ): void {
    if (op.recoveryRecord) {
      saveRecoveryArtifact(stateDir, op.recoveryRecord, expectedInsideRoot);
      if (upsertRecovered(state, op.recoveryRecord)) {
        report.recoveredEditsSaved++;
      }
    }

    const segments = validateMarkdownKey(op.key, this.extensions);
    const { fullPath, targetStat } = assertSafeSegments(canonicalRoot, segments, op.key);

    if (!targetStat) {
      delete state.documents[op.key];
      report.confirmedAlreadyApplied++;
      return;
    }

    if (caseInsensitive && !hasExactDiskCasing(canonicalRoot, segments).exactMatch) {
      // Different-cased file on disk: do not delete an unrelated case-variant file
      delete state.documents[op.key];
      report.confirmedAlreadyApplied++;
      return;
    }

    const placeholder =
      (this.isCloudPlaceholderHook?.(op.key, fullPath, targetStat) ?? false) ||
      (this.detectDatalessPlaceholders && isDatalessPlaceholder(targetStat));

    if (!placeholder) {
      const disk = readRegularFileUtf8Strict(fullPath, op.key, this.codec?.encode);
      const diskHash = sha256Utf8(disk.content);

      if (op.expectedBeforeHash !== null && diskHash !== op.expectedBeforeHash && !op.recoveryRecord) {
        const rec: RecoveryRecord = {
          id: makeDeterministicId(["post-crash-delete-conflict", op.key, diskHash]),
          key: op.key,
          reason: "post-crash-delete-conflict",
          sha256: diskHash,
          content: disk.content,
          createdAt: Date.now(),
        };
        saveRecoveryArtifact(stateDir, rec, expectedInsideRoot);
        if (upsertRecovered(state, rec)) {
          report.recoveredEditsSaved++;
        }
      }
    }

    fs.unlinkSync(fullPath);
    fsyncDirBestEffort(path.dirname(fullPath));
    cleanupEmptyParentDirs(canonicalRoot, fullPath);
    delete state.documents[op.key];
    report.replayedOps++;
  }

  /**
   * Scan selected Markdown files under `directory` and return relative POSIX path -> UTF-8 content.
   *
   * Safety guarantees:
   * - Never follows symlinks (directory or file) and never exposes files outside root.
   * - Ignores unselected files (non-Markdown, dotfiles, dotdirs like `.git`, `.folio-md`).
   * - Throws on directory/file scan errors or invalid UTF-8 so host never generates false deletes.
   * - Preserves last known baseline for detected cloud placeholders (`.icloud` / dataless files)
   *   so evicted cloud files never trigger deletes.
   */
  scan(): Record<string, string> {
    const recoveryReport = this.recover();
    const { canonicalRoot, stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);

    const skippedSymlinks: string[] = [];
    const preservedPlaceholders: string[] = [];
    const skippedUndownloadedPlaceholders: string[] = [];
    const warnings: string[] = [];

    const scannedFiles = new Map<
      string,
      { content: string; sha256: string; stat: fs.Stats }
    >();
    const placeholderKeys = new Set<string>();

    const walk = (absDir: string, relPrefix: string): void => {
      const realDir = fs.realpathSync(absDir);
      if (!isPathWithinRoot(canonicalRoot, realDir)) {
        throw new MarkdownAdapterError(
          "PATH_TRAVERSAL",
          `Directory escapes root during scan: ${relPrefix || "."}`,
        );
      }

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch (err) {
        throw new MarkdownAdapterError(
          "SCAN_IO_ERROR",
          `Failed to read directory during scan: ${relPrefix || "."}`,
          { cause: err },
        );
      }

      // Deterministic traversal order
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const entry of entries) {
        const name = entry.name;
        const relKey = relPrefix ? `${relPrefix}/${name}` : name;
        const fullPath = path.join(absDir, name);

        // Check macOS iCloud evicted sibling `.foo.md.icloud` BEFORE skipping hidden entries
        const icloudTarget = extractIcloudPlaceholderTarget(name, this.extensions);
        if (icloudTarget !== null) {
          const targetKey = relPrefix ? `${relPrefix}/${icloudTarget}` : icloudTarget;
          placeholderKeys.add(targetKey);
          continue;
        }

        if (isHiddenSegment(name) || (this.codec && excludedFile(name))) {
          continue;
        }

        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
        } catch (err) {
          throw new MarkdownAdapterError("SCAN_IO_ERROR", `Failed to lstat path during scan: ${relKey}`, {
            key: relKey,
            cause: err,
          });
        }

        if (st.isSymbolicLink()) {
          skippedSymlinks.push(relKey);
          continue;
        }

        if (st.isDirectory()) {
          walk(fullPath, relKey);
          continue;
        }

        if (!st.isFile()) {
          // Ignore FIFOs, sockets, device nodes
          continue;
        }

        if (!isSelectedFileName(name, this.extensions)) {
          // Never read or disturb unselected files
          continue;
        }

        // Open with O_NOFOLLOW on POSIX to prevent symlink-swap TOCTOU
        const openFlags = fs.constants.O_RDONLY | NOFOLLOW_FLAG;
        let fd: number;
        try {
          fd = fs.openSync(fullPath, openFlags);
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ELOOP") {
            skippedSymlinks.push(relKey);
            continue;
          }
          throw new MarkdownAdapterError("SCAN_IO_ERROR", `Failed to open Markdown file during scan: ${relKey}`, {
            key: relKey,
            cause: err,
          });
        }

        try {
          const fstat = fs.fstatSync(fd);
          if (!fstat.isFile()) continue;

          const flaggedByHook = this.isCloudPlaceholderHook
            ? this.isCloudPlaceholderHook(relKey, fullPath, fstat)
            : false;
          const flaggedDataless = this.detectDatalessPlaceholders && isDatalessPlaceholder(fstat);
          if (flaggedByHook || flaggedDataless) {
            placeholderKeys.add(relKey);
            continue;
          }

          const buf = readAllFromFdSync(fd, fstat.size);
          let content: string;
          try {
            content = this.codec ? this.codec.encode(buf, relKey) : new TextDecoder("utf-8", { fatal: true }).decode(buf);
          } catch (err) {
            throw new MarkdownAdapterError("INVALID_UTF8", `Markdown file contains invalid UTF-8: ${relKey}`, {
              key: relKey,
              cause: err,
            });
          }

          scannedFiles.set(relKey, {
            content,
            sha256: sha256Utf8(content),
            stat: fstat,
          });
        } finally {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
    };

    walk(canonicalRoot, "");

    // Resolve cloud placeholders without emitting false deletes
    const nextDocuments: Record<string, TrackedDocument> = Object.create(null);
    const result: Record<string, string> = {};

    for (const pKey of [...placeholderKeys].sort()) {
      if (scannedFiles.has(pKey)) {
        // Real file exists alongside stale .icloud marker -> real file wins
        continue;
      }
      const prev = state.documents[pKey];
      if (prev) {
        preservedPlaceholders.push(pKey);
        nextDocuments[pKey] = prev;
      } else {
        skippedUndownloadedPlaceholders.push(pKey);
      }
    }

    // Track local renames & preserve stable docId
    const renames: RenameDetection[] = [];
    const oldDocs = state.documents;
    const disappeared: TrackedDocument[] = [];
    for (const [oldKey, doc] of Object.entries(oldDocs)) {
      if (!scannedFiles.has(oldKey) && !nextDocuments[oldKey]) {
        disappeared.push(doc);
      }
    }

    const appearedKeys: string[] = [];
    for (const key of scannedFiles.keys()) {
      if (!oldDocs[key]) {
        appearedKeys.push(key);
      }
    }
    appearedKeys.sort();
    disappeared.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const matchedNewDocIds = new Map<string, string>();
    const consumedOld = new Set<string>();

    // Pass 1: Match renames by (dev, ino) when filesystem provides non-zero inodes
    const oldByInode = new Map<string, TrackedDocument>();
    for (const doc of disappeared) {
      if (doc.dev !== null && doc.ino !== null && doc.ino > 0) {
        const inodeKey = `${doc.dev}:${doc.ino}`;
        if (!oldByInode.has(inodeKey)) {
          oldByInode.set(inodeKey, doc);
        }
      }
    }
    for (const newKey of appearedKeys) {
      const info = scannedFiles.get(newKey)!;
      if (typeof info.stat.ino !== "number" || info.stat.ino <= 0) continue;
      const inodeKey = `${info.stat.dev}:${info.stat.ino}`;
      const match = oldByInode.get(inodeKey);
      if (match && !consumedOld.has(match.path)) {
        consumedOld.add(match.path);
        matchedNewDocIds.set(newKey, match.docId);
        renames.push({ docId: match.docId, from: match.path, to: newKey, via: "inode" });
      }
    }

    // Pass 2: Match remaining renames by unique exact content hash
    const oldByHash = new Map<string, TrackedDocument[]>();
    for (const doc of disappeared) {
      if (consumedOld.has(doc.path)) continue;
      const list = oldByHash.get(doc.sha256) ?? [];
      list.push(doc);
      oldByHash.set(doc.sha256, list);
    }
    const newByHash = new Map<string, string[]>();
    for (const newKey of appearedKeys) {
      if (matchedNewDocIds.has(newKey)) continue;
      const info = scannedFiles.get(newKey)!;
      const list = newByHash.get(info.sha256) ?? [];
      list.push(newKey);
      newByHash.set(info.sha256, list);
    }
    for (const [hash, newList] of newByHash.entries()) {
      const oldList = oldByHash.get(hash);
      if (newList.length === 1 && oldList && oldList.length === 1) {
        const oldDoc = oldList[0]!;
        const newKey = newList[0]!;
        consumedOld.add(oldDoc.path);
        matchedNewDocIds.set(newKey, oldDoc.docId);
        renames.push({ docId: oldDoc.docId, from: oldDoc.path, to: newKey, via: "content-hash" });
      }
    }

    for (const [key, info] of scannedFiles.entries()) {
      const existing = oldDocs[key];
      const docId = existing?.docId ?? matchedNewDocIds.get(key) ?? generateDocId();
      nextDocuments[key] = statToTrackedDoc(key, docId, info.content, info.sha256, info.stat);
    }

    // Build deterministic sorted key->content map
    const sortedKeys = Object.keys(nextDocuments).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of sortedKeys) {
      Object.defineProperty(result, key, {
        value: nextDocuments[key]!.content,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    const nextState: AdapterPersistedState = {
      version: 1,
      hasScanned: true,
      documents: nextDocuments,
      conflicts: state.conflicts,
      recovered: state.recovered,
    };

    const persistWarn = this.saveCurrentState(stateDir, nextState, expectedInsideRoot, true);
    if (persistWarn) warnings.push(persistWarn);

    this.lastScanReport = {
      renames,
      skippedSymlinks,
      preservedPlaceholders,
      skippedUndownloadedPlaceholders,
      recoveredFromIntent: recoveryReport.recovered,
      warnings,
    };

    return result;
  }

  /**
   * Atomically apply a batch of Markdown puts and deletes.
   *
   * Safety guarantees:
   * - Validates entire batch (paths, extensions, symlinks, collisions) before touching disk.
   * - Persists write-ahead intent journal before writing temp files or renaming.
   * - Executes puts before deletes (and safely handles case-only renames on case-insensitive FS).
   * - Checks on-disk content against baseline before replacing/deleting:
   *   - Auto-merges non-overlapping external concurrent edits via 3-way merge.
   *   - Preserves deterministic conflict copies on unmergeable edits or same-name concurrent creation.
   *   - Correlates remote renames with local external edits on the old path.
   *   - Preserves externally edited files in durable recovery storage when deleted remotely.
   * - Suppresses no-op writes to prevent writeback loops and unnecessary mtime churn.
   */
  apply(changes: Change[]): void {
    this.recover();
    const { canonicalRoot, stateDir, expectedInsideRoot, caseInsensitive } = this.resolveContext();
    if (!Array.isArray(changes)) {
      throw new MarkdownAdapterError("INVALID_KEY", "changes must be an array");
    }
    if (changes.length === 0) return;

    // 1. Validate all keys & values up front and coalesce duplicate keys (last write wins)
    const effective = new Map<string, string | null>();
    for (const change of changes) {
      if (!change || typeof change !== "object") {
        throw new MarkdownAdapterError("INVALID_KEY", "Each change must be an object");
      }
      validateMarkdownKey(change.key, this.extensions);
      if (change.value !== null && typeof change.value !== "string") {
        throw new MarkdownAdapterError(
          "INVALID_KEY",
          `Change value for '${change.key}' must be string or null`,
          { key: change.key },
        );
      }
      if (change.value !== null) this.codec?.decode(change.value);
      effective.set(change.key, change.value);
    }

    const putKeys: string[] = [];
    const deleteKeys: string[] = [];
    for (const [key, value] of effective.entries()) {
      if (value === null) deleteKeys.push(key);
      else putKeys.push(key);
    }
    putKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    deleteKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // Reject path prefix and case collisions among puts
    assertNoBatchPathCollisions(putKeys, caseInsensitive);

    // Validate all segments (no symlinks, no file-vs-dir collisions) before mutating anything
    const inspected = new Map<string, { segments: string[]; fullPath: string; targetStat: fs.Stats | null }>();
    for (const key of [...putKeys, ...deleteKeys]) {
      const segments = validateMarkdownKey(key, this.extensions);
      const { fullPath, targetStat } = assertSafeSegments(canonicalRoot, segments, key);
      inspected.set(key, { segments, fullPath, targetStat });
    }

    // Detect case-only renames on case-insensitive filesystems and reject unintended case collisions
    const deleteKeyByLower = new Map<string, string>();
    for (const dk of deleteKeys) {
      deleteKeyByLower.set(dk.toLowerCase(), dk);
    }

    const caseRenameMap = new Map<string, string>(); // putKey -> oldDeleteKey
    const absorbedCaseDeletes = new Set<string>();

    if (caseInsensitive) {
      for (const pk of putKeys) {
        const info = inspected.get(pk)!;
        const lower = pk.toLowerCase();
        const matchingDelete = deleteKeyByLower.get(lower);
        if (
          matchingDelete &&
          matchingDelete !== pk &&
          path.posix.dirname(matchingDelete) === path.posix.dirname(pk)
        ) {
          caseRenameMap.set(pk, matchingDelete);
          absorbedCaseDeletes.add(matchingDelete);
          continue;
        }
        // Check if a different-cased file already exists on disk without being deleted
        if (info.targetStat) {
          const casing = hasExactDiskCasing(canonicalRoot, info.segments);
          if (!casing.exactMatch && casing.actualRelativePath !== null) {
            throw new MarkdownAdapterError(
              "CASE_COLLISION",
              `Target key '${pk}' collides case-insensitively with existing path '${casing.actualRelativePath}'`,
              { key: pk },
            );
          }
        }
      }
    }

    // 2. Load persisted state & inspect current on-disk contents
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);

    interface DiskSnapshot {
      exists: boolean;
      isPlaceholder: boolean;
      content: string | null;
      hash: string | null;
      stat: fs.Stats | null;
    }

    const diskSnapshots = new Map<string, DiskSnapshot>();
    const readDisk = (key: string): DiskSnapshot => {
      const cached = diskSnapshots.get(key);
      if (cached) return cached;
      const info = inspected.get(key)!;
      if (!info.targetStat) {
        const snap: DiskSnapshot = { exists: false, isPlaceholder: false, content: null, hash: null, stat: null };
        diskSnapshots.set(key, snap);
        return snap;
      }
      // On case-insensitive FS, treat a file with different actual casing as absent for this key
      if (caseInsensitive && !hasExactDiskCasing(canonicalRoot, info.segments).exactMatch) {
        const snap: DiskSnapshot = { exists: false, isPlaceholder: false, content: null, hash: null, stat: null };
        diskSnapshots.set(key, snap);
        return snap;
      }
      const placeholder =
        (this.isCloudPlaceholderHook?.(key, info.fullPath, info.targetStat) ?? false) ||
        (this.detectDatalessPlaceholders && isDatalessPlaceholder(info.targetStat));
      if (placeholder) {
        const baseline = state.documents[key];
        const snap: DiskSnapshot = {
          exists: true,
          isPlaceholder: true,
          content: baseline?.content ?? null,
          hash: baseline?.sha256 ?? null,
          stat: info.targetStat,
        };
        diskSnapshots.set(key, snap);
        return snap;
      }
      const { content, stat } = readRegularFileUtf8Strict(info.fullPath, key, this.codec?.encode);
      const snap: DiskSnapshot = { exists: true, isPlaceholder: false, content, hash: sha256Utf8(content), stat };
      diskSnapshots.set(key, snap);
      return snap;
    };

    // 3. Correlate remote renames (delete oldKey with baseline + put newKey without baseline)
    const renamePutToOld = new Map<string, string>();
    const renameOldToPut = new Map<string, string>();

    // Case-only renames are always 1-to-1 rename pairs
    for (const [pk, dk] of caseRenameMap.entries()) {
      renamePutToOld.set(pk, dk);
      renameOldToPut.set(dk, pk);
    }

    // Score remaining (deleted with baseline, created without baseline) pairs deterministically
    interface RenameCandidate {
      oldKey: string;
      newKey: string;
      score: number;
    }
    const candidates: RenameCandidate[] = [];
    for (const dk of deleteKeys) {
      if (renameOldToPut.has(dk)) continue;
      const oldBaseline = state.documents[dk];
      if (!oldBaseline) continue;
      for (const pk of putKeys) {
        if (renamePutToOld.has(pk)) continue;
        if (state.documents[pk]) continue; // already an existing tracked file
        const targetVal = effective.get(pk)!;
        if (targetVal === oldBaseline.content) {
          candidates.push({ oldKey: dk, newKey: pk, score: 1.0 });
        } else {
          const sim = computeLineSimilarity(oldBaseline.content, targetVal);
          if (sim >= 0.5) {
            candidates.push({ oldKey: dk, newKey: pk, score: sim });
          }
        }
      }
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.oldKey !== b.oldKey) return a.oldKey < b.oldKey ? -1 : 1;
      return a.newKey < b.newKey ? -1 : a.newKey > b.newKey ? 1 : 0;
    });

    for (const cand of candidates) {
      if (renameOldToPut.has(cand.oldKey) || renamePutToOld.has(cand.newKey)) continue;
      renameOldToPut.set(cand.oldKey, cand.newKey);
      renamePutToOld.set(cand.newKey, cand.oldKey);
    }

    // 4. Plan write-ahead intent operations (conflict-copies + puts first, deletes second)
    const conflictOps: IntentConflictCopyOp[] = [];
    const putOps: IntentPutOp[] = [];
    const deleteOps: IntentDeleteOp[] = [];
    const stateOnlyUpdates: Array<{ key: string; doc: TrackedDocument | null }> = [];
    const plannedConflictKeys = new Set<string>();

    const enqueueConflictCopy = (
      key: string,
      reason: ConflictRecord["reason"],
      baseContent: string | null,
      remoteContent: string,
      localContent: string,
    ): void => {
      const conflictKey = buildConflictKey(key, localContent, this.extensions);
      const conflictSegs = validateMarkdownKey(conflictKey, this.extensions);
      const { fullPath: conflictFullPath } = assertSafeSegments(canonicalRoot, conflictSegs, conflictKey);
      const localHash = sha256Utf8(localContent);
      const remoteHash = sha256Utf8(remoteContent);
      const record: ConflictRecord = {
        id: makeDeterministicId([reason, key, conflictKey, localHash, remoteHash]),
        key,
        conflictKey,
        reason,
        baseContent,
        remoteContent,
        localContent,
        createdAt: Date.now(),
      };
      if (!plannedConflictKeys.has(conflictKey)) {
        plannedConflictKeys.add(conflictKey);
        conflictOps.push({
          kind: "conflict-copy",
          conflictKey,
          content: localContent,
          targetHash: localHash,
          tmpPath: makeTempPath(path.dirname(conflictFullPath)),
          record,
        });
      }
    };

    for (const pk of putKeys) {
      const rawTargetValue = effective.get(pk)!;
      const info = inspected.get(pk)!;
      const renameFrom = renamePutToOld.get(pk);
      const isCaseRename = caseRenameMap.get(pk) === renameFrom && renameFrom !== undefined;

      if (renameFrom !== undefined) {
        const oldBaseline = state.documents[renameFrom];
        const oldDisk = readDisk(renameFrom);
        const docId = oldBaseline?.docId ?? generateDocId();

        let finalContent = rawTargetValue;

        // Check if old path was externally edited since baseline
        if (
          oldBaseline &&
          oldDisk.exists &&
          !oldDisk.isPlaceholder &&
          oldDisk.hash !== oldBaseline.sha256 &&
          oldDisk.content !== null
        ) {
          if (oldDisk.content === rawTargetValue) {
            finalContent = rawTargetValue;
          } else {
            const merged = this.merge(oldBaseline.content, oldDisk.content, rawTargetValue);
            if (merged !== null) {
              finalContent = merged;
            } else {
              finalContent = rawTargetValue;
              enqueueConflictCopy(pk, "rename-edit-conflict", oldBaseline.content, rawTargetValue, oldDisk.content);
            }
          }
        }

        // Also check if new path (when not a case-only rename) was concurrently created on disk
        if (!isCaseRename) {
          const newDisk = readDisk(pk);
          const finalHash = sha256Utf8(finalContent);
          if (state.hasScanned && newDisk.exists && newDisk.content !== null && newDisk.hash !== finalHash) {
            enqueueConflictCopy(pk, "same-name-create", null, finalContent, newDisk.content);
          }
        }

        const finalHash = sha256Utf8(finalContent);
        const existingNewDisk = isCaseRename ? oldDisk : readDisk(pk);
        putOps.push({
          kind: "put",
          key: pk,
          targetContent: finalContent,
          targetHash: finalHash,
          expectedBeforeHash: existingNewDisk.hash,
          expectedBeforeContent: existingNewDisk.content,
          tmpPath: makeTempPath(path.dirname(info.fullPath)),
          docId,
          ...(isCaseRename
            ? {
                caseRenameFrom: renameFrom,
                backupTmpPath: makeTempPath(path.dirname(info.fullPath)),
              }
            : {}),
        });
        continue;
      }

      // Standard non-rename PUT
      const disk = readDisk(pk);
      const baseline = state.documents[pk];
      const rawTargetHash = sha256Utf8(rawTargetValue);

      // No-op suppression: real file already has exact desired content -> avoid rewriting / mtime churn
      if (disk.exists && !disk.isPlaceholder && disk.hash === rawTargetHash && disk.stat) {
        const docId = baseline?.docId ?? generateDocId();
        stateOnlyUpdates.push({
          key: pk,
          doc: statToTrackedDoc(pk, docId, rawTargetValue, rawTargetHash, disk.stat),
        });
        continue;
      }

      let finalContent = rawTargetValue;
      const docId = baseline?.docId ?? generateDocId();

      if (disk.exists && !disk.isPlaceholder && disk.content !== null && disk.hash !== null) {
        if (baseline && disk.hash !== baseline.sha256) {
          // File was modified externally since last scan/apply!
          const merged = this.merge(baseline.content, disk.content, rawTargetValue);
          if (merged !== null) {
            finalContent = merged;
          } else {
            finalContent = rawTargetValue;
            enqueueConflictCopy(pk, "external-edit-conflict", baseline.content, rawTargetValue, disk.content);
          }
        } else if (!baseline && state.hasScanned) {
          // Same-name concurrent creation after last scan: keep both copies!
          finalContent = rawTargetValue;
          enqueueConflictCopy(pk, "same-name-create", null, rawTargetValue, disk.content);
        }
      }

      const finalHash = sha256Utf8(finalContent);
      // If 3-way merge yielded exact current disk content, skip rewrite!
      if (disk.exists && !disk.isPlaceholder && disk.hash === finalHash && disk.stat) {
        stateOnlyUpdates.push({
          key: pk,
          doc: statToTrackedDoc(pk, docId, finalContent, finalHash, disk.stat),
        });
        continue;
      }

      putOps.push({
        kind: "put",
        key: pk,
        targetContent: finalContent,
        targetHash: finalHash,
        expectedBeforeHash: disk.hash,
        expectedBeforeContent: disk.content,
        tmpPath: makeTempPath(path.dirname(info.fullPath)),
        docId,
      });
    }

    for (const dk of deleteKeys) {
      if (absorbedCaseDeletes.has(dk)) {
        continue;
      }
      const disk = readDisk(dk);
      const baseline = state.documents[dk];

      if (!disk.exists) {
        // Already absent on disk: idempotent delete
        if (baseline) {
          stateOnlyUpdates.push({ key: dk, doc: null });
        }
        continue;
      }

      let recoveryRecord: RecoveryRecord | undefined;
      const isRenameSource = renameOldToPut.has(dk);
      if (!isRenameSource && !disk.isPlaceholder && disk.content !== null && disk.hash !== null) {
        const externallyEdited =
          (baseline !== undefined && disk.hash !== baseline.sha256) ||
          (baseline === undefined && state.hasScanned);
        if (externallyEdited) {
          recoveryRecord = {
            id: makeDeterministicId(["delete-vs-external-edit", dk, disk.hash]),
            key: dk,
            reason: "delete-vs-external-edit",
            sha256: disk.hash,
            content: disk.content,
            createdAt: Date.now(),
          };
        }
      }

      deleteOps.push({
        kind: "delete",
        key: dk,
        expectedBeforeHash: disk.hash,
        expectedBeforeContent: disk.content,
        ...(recoveryRecord ? { recoveryRecord } : {}),
      });
    }

    const ops: IntentOp[] = [...conflictOps, ...putOps, ...deleteOps];

    // 5. Persist write-ahead intent, execute ops atomically, confirm state, clear intent
    if (ops.length > 0) {
      const intent: WriteIntent = {
        version: 1,
        id: crypto.randomBytes(12).toString("hex"),
        createdAt: Date.now(),
        ops,
      };

      writeIntentSync(stateDir, intent, expectedInsideRoot);
      this.onCrashHook?.("after-intent", intent.id);

      for (const op of ops) {
        if (op.kind === "conflict-copy") {
          const segs = validateMarkdownKey(op.conflictKey, this.extensions);
          const parentDir = ensureSafeParentDirs(canonicalRoot, segs, op.conflictKey);
          const fullPath = path.join(canonicalRoot, ...segs);
          atomicWriteFileSync(parentDir, fullPath, this.codec?.decode(op.content) ?? op.content, {
            tmpPath: op.tmpPath,
            onAfterTempWrite: () => this.onCrashHook?.("after-temp-write", op.conflictKey),
          });
          this.onCrashHook?.("after-rename", op.conflictKey);
          const st = fs.lstatSync(fullPath);
          state.documents[op.conflictKey] = statToTrackedDoc(
            op.conflictKey,
            generateDocId(),
            op.content,
            op.targetHash,
            st,
          );
          upsertConflict(state, op.record);
        } else if (op.kind === "put") {
          const segs = validateMarkdownKey(op.key, this.extensions);
          const parentDir = ensureSafeParentDirs(canonicalRoot, segs, op.key);
          const fullPath = path.join(canonicalRoot, ...segs);

          if (op.caseRenameFrom && caseInsensitive) {
            const oldSegs = validateMarkdownKey(op.caseRenameFrom, this.extensions);
            const oldFullPath = path.join(canonicalRoot, ...oldSegs);
            const backupPath = op.backupTmpPath ?? makeTempPath(parentDir);

            writeTempFileSync(op.tmpPath, this.codec?.decode(op.targetContent) ?? op.targetContent, 0o644);
            this.onCrashHook?.("after-temp-write", op.key);

            let movedOld = false;
            try {
              const oldSt = fs.lstatSync(oldFullPath);
              if (oldSt.isFile() && !oldSt.isSymbolicLink()) {
                renameFileSync(oldFullPath, backupPath);
                movedOld = true;
              }
            } catch {}

            renameFileSync(op.tmpPath, fullPath);
            this.onCrashHook?.("after-rename", op.key);

            if (movedOld) {
              unlinkIfRegularFile(backupPath);
            }
            fsyncDirBestEffort(parentDir);

            delete state.documents[op.caseRenameFrom];
            const st = fs.lstatSync(fullPath);
            state.documents[op.key] = statToTrackedDoc(
              op.key,
              op.docId,
              op.targetContent,
              op.targetHash,
              st,
            );
          } else {
            atomicWriteFileSync(parentDir, fullPath, this.codec?.decode(op.targetContent) ?? op.targetContent, {
              tmpPath: op.tmpPath,
              onAfterTempWrite: () => this.onCrashHook?.("after-temp-write", op.key),
            });
            this.onCrashHook?.("after-rename", op.key);

            const st = fs.lstatSync(fullPath);
            state.documents[op.key] = statToTrackedDoc(
              op.key,
              op.docId,
              op.targetContent,
              op.targetHash,
              st,
            );
          }
        } else if (op.kind === "delete") {
          if (op.recoveryRecord) {
            saveRecoveryArtifact(stateDir, op.recoveryRecord, expectedInsideRoot);
            upsertRecovered(state, op.recoveryRecord);
          }
          const segs = validateMarkdownKey(op.key, this.extensions);
          const { fullPath, targetStat } = assertSafeSegments(canonicalRoot, segs, op.key);
          if (targetStat && (!caseInsensitive || hasExactDiskCasing(canonicalRoot, segs).exactMatch)) {
            fs.unlinkSync(fullPath);
            fsyncDirBestEffort(path.dirname(fullPath));
            cleanupEmptyParentDirs(canonicalRoot, fullPath);
          }
          delete state.documents[op.key];
        }
      }
    }

    for (const upd of stateOnlyUpdates) {
      if (upd.doc === null) delete state.documents[upd.key];
      else state.documents[upd.key] = upd.doc;
    }

    if (ops.length > 0 || stateOnlyUpdates.length > 0) {
      this.saveCurrentState(stateDir, state, expectedInsideRoot, false);
    }
    if (ops.length > 0) {
      clearIntentSync(stateDir, expectedInsideRoot);
    }
  }

  /**
   * Deterministic conflict-free three-way line merge.
   * Returns merged UTF-8 string if conflict-free, or `null` on overlapping/touching divergent edits.
   */
  merge(base: string, left: string, right: string): string | null {
    return mergeThreeWay(base, left, right);
  }

  /**
   * Close the adapter instance. Idempotent. Subsequent `scan()` / `apply()` calls throw `ADAPTER_CLOSED`.
   */
  close(): void {
    this.closed = true;
    this.memoryState = null;
    this.cachedCaseInsensitive = null;
  }

  // --- Extended inspection & recovery APIs (beyond minimal Adapter contract) ---

  getLastScanReport(): ScanReport {
    return {
      renames: [...this.lastScanReport.renames],
      skippedSymlinks: [...this.lastScanReport.skippedSymlinks],
      preservedPlaceholders: [...this.lastScanReport.preservedPlaceholders],
      skippedUndownloadedPlaceholders: [...this.lastScanReport.skippedUndownloadedPlaceholders],
      recoveredFromIntent: this.lastScanReport.recoveredFromIntent,
      warnings: [...this.lastScanReport.warnings],
    };
  }

  getDocId(key: string): string | undefined {
    const { stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);
    return state.documents[key]?.docId;
  }

  listDocuments(): TrackedDocument[] {
    const { stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);
    return Object.values(state.documents).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  listConflicts(): ConflictRecord[] {
    const { stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);
    return [...state.conflicts];
  }

  listRecovered(): RecoveryRecord[] {
    const { stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);
    return [...state.recovered];
  }

  /**
   * Restore a preserved edit from recovery storage (e.g. saved during delete-vs-external-edit)
   * back to its original path or an explicit target key.
   */
  restoreRecovered(id: string, targetKey?: string): string {
    this.recover();
    const { canonicalRoot, stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);

    const idx = state.recovered.findIndex((r) => r.id === id);
    if (idx < 0) {
      throw new MarkdownAdapterError("RECOVERY_NOT_FOUND", `Recovery entry not found: ${id}`);
    }
    const record = state.recovered[idx]!;
    const destKey = targetKey ?? record.key;
    const segments = validateMarkdownKey(destKey, this.extensions);
    const { fullPath } = assertSafeSegments(canonicalRoot, segments, destKey);
    const parentDir = ensureSafeParentDirs(canonicalRoot, segments, destKey);

    atomicWriteFileSync(parentDir, fullPath, this.codec?.decode(record.content) ?? record.content);
    const st = fs.lstatSync(fullPath);

    state.documents[destKey] = statToTrackedDoc(
      destKey,
      generateDocId(),
      record.content,
      record.sha256,
      st,
    );
    state.recovered.splice(idx, 1);
    this.saveCurrentState(stateDir, state, expectedInsideRoot, false);
    removeRecoveryArtifact(stateDir, id, expectedInsideRoot);
    return destKey;
  }

  dismissRecovered(id: string): void {
    const { stateDir, expectedInsideRoot } = this.resolveContext();
    const { state } = this.loadCurrentState(stateDir, expectedInsideRoot);
    const idx = state.recovered.findIndex((r) => r.id === id);
    if (idx < 0) return;
    state.recovered.splice(idx, 1);
    this.saveCurrentState(stateDir, state, expectedInsideRoot, false);
    removeRecoveryArtifact(stateDir, id, expectedInsideRoot);
  }
}
