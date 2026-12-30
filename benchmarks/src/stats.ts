import type { DistributionStats, ResourceSample } from './types.ts';

/** Deterministic Mulberry32 PRNG for reproducible workloads, shuffling, and bootstrap CI. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}

export function computeDistribution(values: readonly number[]): DistributionStats {
  if (values.length === 0) {
    return {
      count: 0,
      min: 0,
      p50: 0,
      median: 0,
      p95: 0,
      p99: 0,
      max: 0,
      mean: 0,
      stddev: 0,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const variance =
    sorted.length > 1
      ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (sorted.length - 1)
      : 0;
  const med = percentile(sorted, 50);
  return {
    count: sorted.length,
    min: sorted[0]!,
    p50: med,
    median: med,
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1]!,
    mean,
    stddev: Math.sqrt(variance),
  };
}

export interface BootstrapRatioResult {
  median: number;
  ci95Low: number;
  ci95High: number;
}

/**
 * Paired bootstrap resampling over per-round ratios (specs/005 §4.5).
 * For latency/time metrics (lower is better): ratio_i = comparator_i / folio_i.
 * For throughput metrics (higher is better): ratio_i = folio_i / comparator_i.
 */
export function pairedBootstrapSpeedup(
  folioValues: readonly number[],
  comparatorValues: readonly number[],
  higherIsBetter: boolean,
  resamples = 2000,
  seed = 0x5f3759df,
): BootstrapRatioResult | null {
  const n = Math.min(folioValues.length, comparatorValues.length);
  if (n === 0) return null;

  const ratios: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = folioValues[i]!;
    const c = comparatorValues[i]!;
    if (f <= 0 || c <= 0) return null;
    ratios.push(higherIsBetter ? f / c : c / f);
  }

  const rng = createRng(seed);
  const bootMedians: number[] = new Array(resamples);
  const sampleBuf: number[] = new Array(n);

  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < n; i++) {
      sampleBuf[i] = ratios[Math.floor(rng() * n)]!;
    }
    sampleBuf.sort((a, bVal) => a - bVal);
    bootMedians[b] = percentile(sampleBuf, 50);
  }

  bootMedians.sort((a, b) => a - b);
  const sortedRaw = [...ratios].sort((a, b) => a - b);
  return {
    median: percentile(sortedRaw, 50),
    ci95Low: percentile(bootMedians, 2.5),
    ci95High: percentile(bootMedians, 97.5),
  };
}

export function tryGc(): void {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
    Bun.gc(true);
  }
}

export function beginResourceCapture(): {
  cpu: NodeJS.CpuUsage;
  mem: NodeJS.MemoryUsage;
} {
  return {
    cpu: process.cpuUsage(),
    mem: process.memoryUsage(),
  };
}

export function endResourceCapture(start: {
  cpu: NodeJS.CpuUsage;
  mem: NodeJS.MemoryUsage;
}): ResourceSample {
  const cpuDelta = process.cpuUsage(start.cpu);
  const memAfter = process.memoryUsage();
  return {
    cpuUserMs: cpuDelta.user / 1000,
    cpuSystemMs: cpuDelta.system / 1000,
    rssBeforeBytes: start.mem.rss,
    rssAfterBytes: memAfter.rss,
    rssDeltaBytes: memAfter.rss - start.mem.rss,
    heapBeforeBytes: start.mem.heapUsed,
    heapAfterBytes: memAfter.heapUsed,
    heapDeltaBytes: memAfter.heapUsed - start.mem.heapUsed,
    externalAfterBytes: memAfter.external,
  };
}
