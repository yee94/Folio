import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { MarkdownAdapterError } from "./errors.ts";

export const DEFAULT_MARKDOWN_EXTENSIONS = [".md", ".markdown"] as const;
const MAX_SEGMENT_BYTES = 255;

export function normalizeExtensions(extensions?: readonly string[]): string[] {
  const raw = extensions && extensions.length > 0 ? extensions : DEFAULT_MARKDOWN_EXTENSIONS;
  return raw.map((ext) => {
    const lower = ext.toLowerCase();
    return lower.startsWith(".") ? lower : `.${lower}`;
  });
}

export function isSelectedFileName(fileName: string, extensions: readonly string[]): boolean {
  if (extensions.includes('*')) return !excludedFile(fileName);
  const lower = fileName.toLowerCase();
  for (const ext of extensions) {
    if (lower.endsWith(ext) && lower.length > ext.length) {
      return true;
    }
  }
  return false;
}

export function excludedFile(name: string): boolean {
  return name.startsWith('.') || /(?:\.folio(?:-invite)?|\.db|\.sqlite3?|-(?:wal|shm|journal))$/i.test(name);
}

export function isHiddenSegment(segment: string): boolean {
  return segment.startsWith(".");
}

/**
 * Detect macOS iCloud evicted placeholder filename: `.foo.md.icloud` -> `foo.md`.
 */
export function extractIcloudPlaceholderTarget(
  entryName: string,
  extensions: readonly string[],
): string | null {
  if (!entryName.startsWith(".") || !entryName.endsWith(".icloud")) return null;
  const target = entryName.slice(1, -".icloud".length);
  if (!target || target.startsWith(".") || target.includes("/") || target.includes("\\")) {
    return null;
  }
  if (!isSelectedFileName(target, extensions)) return null;
  return target;
}

/**
 * Validate a relative POSIX key for MarkdownAdapter.
 * Rejects absolute paths, traversal, backslashes, drive prefixes, control chars,
 * dotfiles/dotdirs, empty segments, and unselected file extensions.
 */
export function validateMarkdownKey(
  key: string,
  extensions: readonly string[] = DEFAULT_MARKDOWN_EXTENSIONS,
): string[] {
  if (typeof key !== "string" || key.length === 0) {
    throw new MarkdownAdapterError("INVALID_KEY", "Key must be a non-empty string", { key });
  }

  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code === 0 || code < 0x20 || code === 0x7f) {
      throw new MarkdownAdapterError("INVALID_KEY", `Key contains control or NUL character: ${JSON.stringify(key)}`, { key });
    }
  }

  if (key.includes("\\")) {
    throw new MarkdownAdapterError("PATH_TRAVERSAL", `Key must use POSIX '/' separators, not backslashes: ${key}`, { key });
  }

  if (key.startsWith("/")) {
    throw new MarkdownAdapterError("PATH_TRAVERSAL", `Key must be a relative POSIX path: ${key}`, { key });
  }

  if (key.endsWith("/")) {
    throw new MarkdownAdapterError("INVALID_KEY", `Key must not end with '/': ${key}`, { key });
  }

  if (/^[A-Za-z]:/.test(key)) {
    throw new MarkdownAdapterError("PATH_TRAVERSAL", `Key must not contain a drive prefix: ${key}`, { key });
  }

  const segments = key.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new MarkdownAdapterError("INVALID_KEY", `Key contains empty path segment: ${key}`, { key });
    }
    if (seg === "." || seg === "..") {
      throw new MarkdownAdapterError("PATH_TRAVERSAL", `Key contains traversal segment '${seg}': ${key}`, { key });
    }
    if (isHiddenSegment(seg)) {
      throw new MarkdownAdapterError("UNSELECTED_PATH", `Hidden dot-prefixed path is unselected: ${key}`, { key });
    }
    if (extensions.includes('*') && (excludedFile(seg) || /:|[. ]$/.test(seg))) {
      throw new MarkdownAdapterError('UNSELECTED_PATH', 'Reserved file or directory', {key});
    }
    if (Buffer.byteLength(seg, "utf8") > MAX_SEGMENT_BYTES) {
      throw new MarkdownAdapterError("INVALID_KEY", `Path segment exceeds ${MAX_SEGMENT_BYTES} bytes: ${key}`, { key });
    }
  }

  const fileName = segments[segments.length - 1]!;
  if (!isSelectedFileName(fileName, extensions)) {
    throw new MarkdownAdapterError(
      "UNSELECTED_PATH",
      `Path does not match selected Markdown extensions (${extensions.join(", ")}): ${key}`,
      { key },
    );
  }

  return segments;
}

/**
 * Resolve root directory safely.
 * Rejects if the root path itself is a symlink (even though ancestor dirs like macOS /var -> /private/var are allowed).
 */
export function resolveCanonicalRoot(directory: string): string {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(directory);
  } catch (err) {
    throw new MarkdownAdapterError(
      "ROOT_UNAVAILABLE",
      `Markdown root directory is unavailable: ${directory}`,
      { cause: err },
    );
  }

  if (lstat.isSymbolicLink()) {
    throw new MarkdownAdapterError(
      "SYMLINK_FORBIDDEN",
      `Markdown root directory must not be a symlink: ${directory}`,
    );
  }

  if (!lstat.isDirectory()) {
    throw new MarkdownAdapterError(
      "ROOT_UNAVAILABLE",
      `Markdown root path is not a directory: ${directory}`,
    );
  }

  try {
    return fs.realpathSync(directory);
  } catch (err) {
    throw new MarkdownAdapterError(
      "ROOT_UNAVAILABLE",
      `Unable to resolve canonical root directory: ${directory}`,
      { cause: err },
    );
  }
}

function normalizeForPathComparison(p: string): string {
  let normalized = path.resolve(p);
  if (process.platform === "win32") {
    if (normalized.startsWith("\\\\?\\")) {
      normalized = normalized.slice(4);
    }
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function isSamePath(a: string, b: string): boolean {
  return normalizeForPathComparison(a) === normalizeForPathComparison(b);
}

export function isPathWithinRoot(canonicalRoot: string, candidateRealPath: string): boolean {
  const root = normalizeForPathComparison(canonicalRoot);
  const candidate = normalizeForPathComparison(candidateRealPath);
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

/**
 * Verify every existing path segment from canonicalRoot down to `segments` contains no symlinks
 * and has no file-vs-directory type conflict.
 */
export function assertSafeSegments(
  canonicalRoot: string,
  segments: readonly string[],
  key: string,
): { fullPath: string; targetStat: fs.Stats | null } {
  let current = canonicalRoot;

  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(current);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // Remaining segments do not exist yet
        const fullPath = path.join(canonicalRoot, ...segments);
        return { fullPath, targetStat: null };
      }
      throw new MarkdownAdapterError("APPLY_IO_ERROR", `Failed to inspect directory component for ${key}`, {
        key,
        cause: err,
      });
    }

    if (st.isSymbolicLink()) {
      throw new MarkdownAdapterError(
        "SYMLINK_FORBIDDEN",
        `Refusing to traverse symlink directory in path: ${key}`,
        { key },
      );
    }
    if (!st.isDirectory()) {
      throw new MarkdownAdapterError(
        "PATH_CONFLICT",
        `Parent path component is not a directory for key: ${key}`,
        { key },
      );
    }
  }

  const fullPath = path.join(current, segments[segments.length - 1]!);
  let targetStat: fs.Stats | null = null;
  try {
    targetStat = fs.lstatSync(fullPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new MarkdownAdapterError("APPLY_IO_ERROR", `Failed to inspect target path: ${key}`, {
        key,
        cause: err,
      });
    }
  }

  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new MarkdownAdapterError(
        "SYMLINK_FORBIDDEN",
        `Refusing to read, overwrite, or delete symlink target: ${key}`,
        { key },
      );
    }
    if (!targetStat.isFile()) {
      throw new MarkdownAdapterError(
        "PATH_CONFLICT",
        `Target path exists and is not a regular file: ${key}`,
        { key },
      );
    }
  }

  return { fullPath, targetStat };
}

/**
 * Ensure parent directories exist segment-by-segment without ever following symlinks,
 * and verify the resolved parent stays strictly inside canonicalRoot.
 */
export function ensureSafeParentDirs(
  canonicalRoot: string,
  segments: readonly string[],
  key: string,
): string {
  let current = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(current);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw new MarkdownAdapterError("APPLY_IO_ERROR", `Failed to inspect parent directory for ${key}`, {
          key,
          cause: err,
        });
      }
    }

    if (!st) {
      try {
        fs.mkdirSync(current);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          throw new MarkdownAdapterError("APPLY_IO_ERROR", `Failed to create directory for ${key}`, {
            key,
            cause: err,
          });
        }
      }
      st = fs.lstatSync(current);
    }

    if (st.isSymbolicLink()) {
      throw new MarkdownAdapterError("SYMLINK_FORBIDDEN", `Parent directory is a symlink: ${key}`, { key });
    }
    if (!st.isDirectory()) {
      throw new MarkdownAdapterError("PATH_CONFLICT", `Parent component is not a directory: ${key}`, { key });
    }
  }

  const realParent = fs.realpathSync(current);
  if (!isPathWithinRoot(canonicalRoot, realParent)) {
    throw new MarkdownAdapterError(
      "PATH_TRAVERSAL",
      `Resolved parent directory escapes root for key: ${key}`,
      { key },
    );
  }
  return current;
}

/**
 * Detect whether `dir` is on a case-insensitive filesystem by probing existing directory entry casing.
 */
export function detectCaseInsensitiveFs(canonicalRoot: string): boolean {
  const probeA = path.join(canonicalRoot, `.folio-case-probe-${process.pid}-${crypto.randomBytes(4).toString("hex")}-a`);
  const probeB = probeA.slice(0, -1) + "A";
  let fd: number | null = null;
  try {
    fd = fs.openSync(probeA, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    fs.closeSync(fd);
    fd = null;
    try {
      const stA = fs.lstatSync(probeA);
      const stB = fs.lstatSync(probeB);
      return stA.dev === stB.dev && stA.ino === stB.ino;
    } catch {
      return false;
    }
  } catch {
    // Fallback if root is read-only
    return process.platform === "darwin" || process.platform === "win32";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(probeA);
    } catch {}
  }
}

/**
 * Inspect exact on-disk filename casing for a target path on case-insensitive filesystems.
 * Returns the actual basename in the parent directory if an entry matches case-insensitively, else null.
 */
export function findActualEntryName(parentDir: string, expectedBase: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(parentDir);
  } catch {
    return null;
  }
  if (entries.includes(expectedBase)) return expectedBase;
  const lower = expectedBase.toLowerCase();
  for (const name of entries) {
    if (name.toLowerCase() === lower) {
      return name;
    }
  }
  return null;
}

/**
 * On case-insensitive filesystems, verify that every existing path segment matches the exact
 * expected casing on disk. Returns true if all existing segments match exact case, false if
 * any existing segment differs in case.
 */
export function hasExactDiskCasing(
  canonicalRoot: string,
  segments: readonly string[],
): { exactMatch: boolean; actualRelativePath: string | null } {
  let current = canonicalRoot;
  const actualSegments: string[] = [];
  let exactMatch = true;

  for (const seg of segments) {
    const actual = findActualEntryName(current, seg);
    if (actual === null) {
      return { exactMatch: true, actualRelativePath: null };
    }
    if (actual !== seg) {
      exactMatch = false;
    }
    actualSegments.push(actual);
    current = path.join(current, actual);
  }

  return {
    exactMatch,
    actualRelativePath: actualSegments.join("/"),
  };
}

/**
 * Build a deterministic, idempotent conflict copy path next to `key`.
 * Example: `notes/doc.md` -> `notes/doc.conflict-a1b2c3d4.md`.
 */
export function buildConflictKey(
  key: string,
  content: string,
  extensions: readonly string[] = DEFAULT_MARKDOWN_EXTENSIONS,
): string {
  const hash8 = crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 8);
  const slashIdx = key.lastIndexOf("/");
  const dir = slashIdx >= 0 ? key.slice(0, slashIdx + 1) : "";
  const base = slashIdx >= 0 ? key.slice(slashIdx + 1) : key;

  const lower = base.toLowerCase();
  let matchedExt = extensions.includes('*') ? path.posix.extname(base) : '.md';
  for (const ext of extensions) {
    if (lower.endsWith(ext) && base.length > ext.length) {
      matchedExt = base.slice(base.length - ext.length);
      break;
    }
  }
  const stem = base.slice(0, base.length - matchedExt.length);
  return `${dir}${stem}.conflict-${hash8}${matchedExt}`;
}

/**
 * Check if a batch of keys has any prefix collisions (e.g. `a.md` and `a.md/b.md`)
 * or case-insensitive collisions on a case-insensitive filesystem.
 */
export function assertNoBatchPathCollisions(keys: readonly string[], caseInsensitive: boolean): void {
  const seenCase = new Map<string, string>();
  const normalized = keys.map((k) => (caseInsensitive ? k.toLowerCase() : k));

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const norm = normalized[i]!;
    const prev = seenCase.get(norm);
    if (prev !== undefined && prev !== k) {
      throw new MarkdownAdapterError(
        "CASE_COLLISION",
        `Case-insensitive path collision in batch: '${prev}' vs '${k}'`,
        { key: k },
      );
    }
    seenCase.set(norm, k);
  }

  const sorted = [...normalized].sort();
  for (let i = 0; i + 1 < sorted.length; i++) {
    const curr = sorted[i]!;
    const next = sorted[i + 1]!;
    if (next.startsWith(curr + "/")) {
      throw new MarkdownAdapterError(
        "PATH_CONFLICT",
        `File and directory path collision in batch: '${curr}' and '${next}'`,
        { key: next },
      );
    }
  }
}
