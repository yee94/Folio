export interface LineEdit {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

interface RawEdit {
  baseStart: number;
  baseEnd: number;
  targetStart: number;
  targetEnd: number;
}

interface MiddleSnake {
  x: number;
  y: number;
  u: number;
  v: number;
}

const MAX_MYERS_D = 8192;

/**
 * Split UTF-8 text into line tokens while preserving exact line endings (\n, \r\n, or EOF without newline).
 * Joining the returned array reproduces the exact original string byte-for-byte.
 */
export function splitLinesPreservingEndings(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

function findMiddleSnake(
  a: string[],
  aStart: number,
  aEnd: number,
  b: string[],
  bStart: number,
  bEnd: number,
): MiddleSnake | null {
  const N = aEnd - aStart;
  const M = bEnd - bStart;
  const delta = N - M;
  const odd = (delta & 1) !== 0;
  const maxD = Math.min(Math.ceil((N + M) / 2), MAX_MYERS_D);
  const offset = maxD + 1;
  const size = 2 * offset + 1;

  const vf = new Int32Array(size);
  const vb = new Int32Array(size);
  vf.fill(-1);
  vb.fill(-1);

  // d = 0 base case (common prefix and suffix are already trimmed by caller, so snake length is 0)
  let initX = 0;
  while (initX < N && initX < M && a[aStart + initX] === b[bStart + initX]) {
    initX++;
  }
  vf[offset] = initX;

  let initRx = 0;
  while (
    initRx < N &&
    initRx < M &&
    a[aStart + N - 1 - initRx] === b[bStart + M - 1 - initRx]
  ) {
    initRx++;
  }
  vb[offset] = initRx;

  for (let d = 1; d <= maxD; d++) {
    // Forward search: diagonal k = x - y, constrained strictly to [0..N] x [0..M]
    for (let k = -d; k <= d; k += 2) {
      const prevDown = k < d ? vf[k + 1 + offset]! : -1;
      const down = prevDown >= 0 && prevDown - k <= M ? prevDown : -1;
      const prevRight = k > -d ? vf[k - 1 + offset]! : -1;
      const right = prevRight >= 0 && prevRight + 1 <= N ? prevRight + 1 : -1;

      let x = down >= right ? down : right;
      if (x < 0) {
        vf[k + offset] = -1;
        continue;
      }
      let y = x - k;
      const startX = x;
      const startY = y;

      while (x < N && y < M && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      vf[k + offset] = x;

      if (odd) {
        const rk = delta - k;
        if (rk >= -(d - 1) && rk <= d - 1) {
          const rx = vb[rk + offset]!;
          if (rx >= 0 && x >= N - rx) {
            return {
              x: aStart + startX,
              y: bStart + startY,
              u: aStart + x,
              v: bStart + y,
            };
          }
        }
      }
    }

    // Backward search: reverse diagonal rk = (N - x) - (M - y) = delta - k, constrained to [0..N] x [0..M]
    for (let rk = -d; rk <= d; rk += 2) {
      const prevDown = rk < d ? vb[rk + 1 + offset]! : -1;
      const down = prevDown >= 0 && prevDown - rk <= M ? prevDown : -1;
      const prevRight = rk > -d ? vb[rk - 1 + offset]! : -1;
      const right = prevRight >= 0 && prevRight + 1 <= N ? prevRight + 1 : -1;

      let rx = down >= right ? down : right;
      if (rx < 0) {
        vb[rk + offset] = -1;
        continue;
      }
      let ry = rx - rk;
      const startRx = rx;
      const startRy = ry;

      while (
        rx < N &&
        ry < M &&
        a[aStart + N - 1 - rx] === b[bStart + M - 1 - ry]
      ) {
        rx++;
        ry++;
      }
      vb[rk + offset] = rx;

      if (!odd) {
        const k = delta - rk;
        if (k >= -d && k <= d) {
          const fx = vf[k + offset]!;
          if (fx >= 0 && fx + rx >= N) {
            return {
              x: aStart + N - rx,
              y: bStart + M - ry,
              u: aStart + N - startRx,
              v: bStart + M - startRy,
            };
          }
        }
      }
    }
  }

  return null;
}

function computeRawEdits(
  a: string[],
  aStart: number,
  aEnd: number,
  b: string[],
  bStart: number,
  bEnd: number,
  out: RawEdit[],
): void {
  // Trim common prefix
  while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
    aStart++;
    bStart++;
  }
  // Trim common suffix
  while (aStart < aEnd && bStart < bEnd && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const N = aEnd - aStart;
  const M = bEnd - bStart;
  if (N === 0 && M === 0) return;
  if (N === 0 || M === 0) {
    out.push({ baseStart: aStart, baseEnd: aEnd, targetStart: bStart, targetEnd: bEnd });
    return;
  }

  const snake = findMiddleSnake(a, aStart, aEnd, b, bStart, bEnd);
  if (!snake) {
    // Deterministic bounded fallback for massive completely-divergent files
    out.push({ baseStart: aStart, baseEnd: aEnd, targetStart: bStart, targetEnd: bEnd });
    return;
  }

  // Defensive progress guard
  const leftSize = snake.x - aStart + (snake.y - bStart);
  const rightSize = aEnd - snake.u + (bEnd - snake.v);
  if (leftSize >= N + M || rightSize >= N + M) {
    out.push({ baseStart: aStart, baseEnd: aEnd, targetStart: bStart, targetEnd: bEnd });
    return;
  }

  computeRawEdits(a, aStart, snake.x, b, bStart, snake.y, out);
  computeRawEdits(a, snake.u, aEnd, b, snake.v, bEnd, out);
}

/**
 * Compute minimal coalesced line edit hunks transforming `baseLines` into `targetLines`.
 * Adjacent edits with no unchanged line between them are coalesced into a single hunk.
 */
export function diffLines(baseLines: string[], targetLines: string[]): LineEdit[] {
  const raw: RawEdit[] = [];
  computeRawEdits(baseLines, 0, baseLines.length, targetLines, 0, targetLines.length, raw);
  if (raw.length === 0) return [];

  const coalesced: RawEdit[] = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    const prev = coalesced[coalesced.length - 1]!;
    const curr = raw[i]!;
    if (prev.baseEnd === curr.baseStart && prev.targetEnd === curr.targetStart) {
      prev.baseEnd = curr.baseEnd;
      prev.targetEnd = curr.targetEnd;
    } else {
      coalesced.push(curr);
    }
  }

  return coalesced.map((h) => ({
    baseStart: h.baseStart,
    baseEnd: h.baseEnd,
    replacement: targetLines.slice(h.targetStart, h.targetEnd),
  }));
}

function reconstructCluster(
  baseLines: string[],
  edits: LineEdit[],
  fromIdx: number,
  toIdx: number,
  clusterStart: number,
  clusterEnd: number,
): string[] {
  const out: string[] = [];
  let cursor = clusterStart;
  for (let idx = fromIdx; idx < toIdx; idx++) {
    const edit = edits[idx]!;
    for (let k = cursor; k < edit.baseStart; k++) {
      out.push(baseLines[k]!);
    }
    for (const line of edit.replacement) {
      out.push(line);
    }
    cursor = edit.baseEnd;
  }
  for (let k = cursor; k < clusterEnd; k++) {
    out.push(baseLines[k]!);
  }
  return out;
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Deterministic, symmetric, conflict-free three-way line merge (Myers + zealous diff3).
 *
 * Properties:
 * - Fast paths: identical sides or single-sided edits converge immediately.
 * - Non-overlapping hunks separated by at least one unchanged base line merge cleanly.
 * - Identical concurrent edits (including identical overlapping/adjacent regions) converge cleanly.
 * - Overlapping or touching differing hunks (e.g., same-paragraph adjacent rewrites or same-point
 *   divergent insertions) return `null` so callers can preserve both branches without corruption.
 * - Strictly symmetric: `mergeThreeWay(base, left, right) === mergeThreeWay(base, right, left)`.
 */
export function mergeThreeWay(base: string, left: string, right: string): string | null {
  if (left === right) return left;
  if (left === base) return right;
  if (right === base) return left;

  const baseLines = splitLinesPreservingEndings(base);
  const leftLines = splitLinesPreservingEndings(left);
  const rightLines = splitLinesPreservingEndings(right);

  const leftEdits = diffLines(baseLines, leftLines);
  const rightEdits = diffLines(baseLines, rightLines);

  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  let j = 0;

  while (i < leftEdits.length || j < rightEdits.length) {
    if (i >= leftEdits.length) {
      const r = rightEdits[j++]!;
      for (let k = cursor; k < r.baseStart; k++) out.push(baseLines[k]!);
      for (const line of r.replacement) out.push(line);
      cursor = r.baseEnd;
      continue;
    }
    if (j >= rightEdits.length) {
      const l = leftEdits[i++]!;
      for (let k = cursor; k < l.baseStart; k++) out.push(baseLines[k]!);
      for (const line of l.replacement) out.push(line);
      cursor = l.baseEnd;
      continue;
    }

    const l = leftEdits[i]!;
    const r = rightEdits[j]!;

    // Strictly separated by at least one unchanged base line
    if (l.baseEnd < r.baseStart) {
      for (let k = cursor; k < l.baseStart; k++) out.push(baseLines[k]!);
      for (const line of l.replacement) out.push(line);
      cursor = l.baseEnd;
      i++;
      continue;
    }
    if (r.baseEnd < l.baseStart) {
      for (let k = cursor; k < r.baseStart; k++) out.push(baseLines[k]!);
      for (const line of r.replacement) out.push(line);
      cursor = r.baseEnd;
      j++;
      continue;
    }

    // Touching or overlapping hunks: compute transitive closure across both sides
    const clusterStart = Math.min(l.baseStart, r.baseStart);
    let clusterEnd = Math.max(l.baseEnd, r.baseEnd);
    let iEnd = i + 1;
    let jEnd = j + 1;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (iEnd < leftEdits.length && leftEdits[iEnd]!.baseStart <= clusterEnd) {
        if (leftEdits[iEnd]!.baseEnd > clusterEnd) {
          clusterEnd = leftEdits[iEnd]!.baseEnd;
        }
        iEnd++;
        expanded = true;
      }
      while (jEnd < rightEdits.length && rightEdits[jEnd]!.baseStart <= clusterEnd) {
        if (rightEdits[jEnd]!.baseEnd > clusterEnd) {
          clusterEnd = rightEdits[jEnd]!.baseEnd;
        }
        jEnd++;
        expanded = true;
      }
    }

    const leftCluster = reconstructCluster(baseLines, leftEdits, i, iEnd, clusterStart, clusterEnd);
    const rightCluster = reconstructCluster(baseLines, rightEdits, j, jEnd, clusterStart, clusterEnd);

    if (!stringArraysEqual(leftCluster, rightCluster)) {
      return null;
    }

    for (let k = cursor; k < clusterStart; k++) out.push(baseLines[k]!);
    for (const line of leftCluster) out.push(line);
    cursor = clusterEnd;
    i = iEnd;
    j = jEnd;
  }

  for (let k = cursor; k < baseLines.length; k++) {
    out.push(baseLines[k]!);
  }

  return out.join("");
}

/**
 * Compute deterministic line-level Dice similarity in [0, 1] for rename correlation heuristics.
 */
export function computeLineSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const linesA = splitLinesPreservingEndings(a);
  const linesB = splitLinesPreservingEndings(b);
  if (linesA.length === 0 || linesB.length === 0) return 0;

  const counts = new Map<string, number>();
  for (const line of linesA) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }

  let shared = 0;
  for (const line of linesB) {
    const c = counts.get(line) ?? 0;
    if (c > 0) {
      shared++;
      counts.set(line, c - 1);
    }
  }

  return (2 * shared) / (linesA.length + linesB.length);
}
