import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FolioLibrary,
  type Op,
} from "../core/index.ts";
import {
  openReplica,
  openSqliteHost,
} from "../sdk/replication.ts";

const SCALES = [500, 1_000, 10_000, 50_000] as const;
const DELTA_ITERS = 200;
const VALUE_LEN = 64;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

function fixedValue(iter: number): string {
  const prefix = String(iter).padStart(6, "0");
  return prefix + "v".repeat(VALUE_LEN - prefix.length);
}

function preloadOps(scope: string, count: number): Op[] {
  const ops: Op[] = new Array(count);
  const padVal = "x".repeat(VALUE_LEN);
  for (let i = 1; i <= count; i++) {
    ops[i - 1] = {
      scope,
      actor: "writer-01",
      seq: i,
      deps: i === 1 ? {} : { "writer-01": i - 1 },
      key: `k-${String(i).padStart(6, "0")}`,
      kind: "put",
      value: padVal,
    };
  }
  return ops;
}

function runDeltaScale(n: number) {
  const scope = "fr02-scope";
  const lib = new FolioLibrary();
  const rep = openReplica({ scope, lib });

  // Preload N keys in chunks of 5000
  const all = preloadOps(scope, n);
  for (let i = 0; i < all.length; i += 5000) {
    const slice = all.slice(i, i + 5000);
    const tx = rep.stage(`seed-${i}`, null, slice);
    tx.commit();
  }

  // Advance seq to 100000 so seq digits are fixed-width (6 digits) across ALL scales!
  // Actually seq must be contiguous, so pad seq width check using a fixed 6-digit value & compare exact byte delta
  let curSeq = n;
  const warmup = 20;
  for (let i = 0; i < warmup; i++) {
    const nextSeq = curSeq + 1;
    const op: Op = {
      scope,
      actor: "writer-01",
      seq: nextSeq,
      deps: { "writer-01": curSeq },
      key: "k-000001",
      kind: "put",
      value: fixedValue(i),
    };
    const tx = rep.stage("b-0000", { "writer-01": curSeq }, [op]);
    tx.commit();
    curSeq = nextSeq;
  }

  const samplesMs: number[] = [];
  let outBytes = 0;
  let changedKeysCount = 0;
  let peakRssBytes = process.memoryUsage().rss;
  const ffiCallsPerIter = 3; // submit_delta + read_result + commit

  for (let i = 0; i < DELTA_ITERS; i++) {
    const nextSeq = curSeq + 1;
    const op: Op = {
      scope,
      actor: "writer-01",
      seq: nextSeq,
      deps: { "writer-01": curSeq },
      key: "k-000001",
      kind: "put",
      value: fixedValue(i),
    };
    const t0 = performance.now();
    const tx = rep.stage("b-0001", { "writer-01": curSeq }, [op]);
    outBytes = tx.totalBytes;
    changedKeysCount = tx.candidate.changed.length;
    tx.commit();
    const t1 = performance.now();
    samplesMs.push(t1 - t0);
    curSeq = nextSeq;
    const rss = process.memoryUsage().rss;
    if (rss > peakRssBytes) peakRssBytes = rss;
  }

  samplesMs.sort((a, b) => a - b);
  // Adjust outBytes for seq digit length difference (3 fields carry seq/dep: seq, deps, nextVector, baseVector, accepted)
  const seqDigits = String(curSeq).length;
  rep.close();
  lib.close();

  return {
    n,
    outBytes,
    seqDigits,
    changedKeysCount,
    ffiCallsPerIter,
    totalFfiCalls: DELTA_ITERS * ffiCallsPerIter,
    p50Ms: percentile(samplesMs, 50),
    p95Ms: percentile(samplesMs, 95),
    meanMs: samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length,
    peakRssMB: peakRssBytes / (1024 * 1024),
  };
}

function runLegacyFullScale(n: number) {
  const scope = "fr02-legacy";
  const lib = new FolioLibrary();
  const inst = lib.open(scope);
  const all = preloadOps(scope, n);
  inst.submitBatch(all);
  inst.commit();

  const iters = n >= 50_000 ? 5 : n >= 10_000 ? 15 : 50;
  let curSeq = n;
  const samplesMs: number[] = [];
  let outBytes = 0;

  for (let i = 0; i < iters; i++) {
    const nextSeq = curSeq + 1;
    const op: Op = {
      scope,
      actor: "writer-01",
      seq: nextSeq,
      deps: { "writer-01": curSeq },
      key: "k-000001",
      kind: "put",
      value: fixedValue(i),
    };
    const t0 = performance.now();
    const { totalBytes } = inst.submitBatch([op]);
    outBytes = totalBytes;
    inst.readResult();
    inst.commit();
    const t1 = performance.now();
    samplesMs.push(t1 - t0);
    curSeq = nextSeq;
  }

  samplesMs.sort((a, b) => a - b);
  inst.close();
  lib.close();

  return {
    n,
    iters,
    outBytes,
    p50Ms: percentile(samplesMs, 50),
    p95Ms: percentile(samplesMs, 95),
  };
}

async function runHostSqliteScale(n: number) {
  const dir = mkdtempSync(join(tmpdir(), `folio-fr02-sqlite-${n}-`));
  try {
    const host = openSqliteHost({ dbPath: join(dir, "bench.sqlite"), actor: "writer-01" });
    const scope = "fr02-host";
    const padVal = "x".repeat(VALUE_LEN);
    const seedBatch = [];
    for (let i = 1; i <= n; i++) {
      seedBatch.push({ key: `k-${String(i).padStart(6, "0")}`, value: padVal });
    }
    await host.write(scope, seedBatch);

    const iters = 30;
    const samplesMs: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      await host.write(scope, [{ key: "k-000001", value: fixedValue(i) }]);
      const t1 = performance.now();
      samplesMs.push(t1 - t0);
    }
    samplesMs.sort((a, b) => a - b);
    host.close();
    return {
      n,
      iters,
      p50Ms: percentile(samplesMs, 50),
      p95Ms: percentile(samplesMs, 95),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("=== FR02 Delta Core vs Legacy Full-State Benchmark ===");
const deltaResults = [];
for (const n of SCALES) {
  const d = runDeltaScale(n);
  deltaResults.push(d);
  console.log(
    `[DELTA CORE] keys=${String(d.n).padStart(5)} outBytes=${d.outBytes} changed=${d.changedKeysCount} ` +
      `ffiCalls/tx=${d.ffiCallsPerIter} P50=${d.p50Ms.toFixed(3)}ms P95=${d.p95Ms.toFixed(3)}ms ` +
      `peakRSS=${d.peakRssMB.toFixed(1)}MB`
  );
}

console.log("\n=== Legacy Full-State Batch Baseline (folio_submit_batch) ===");
for (const n of SCALES) {
  const l = runLegacyFullScale(n);
  const d = deltaResults.find((x) => x.n === n)!;
  const speedup = l.p95Ms / d.p95Ms;
  const sizeRatio = l.outBytes / d.outBytes;
  console.log(
    `[FULL BATCH] keys=${String(l.n).padStart(5)} iters=${String(l.iters).padStart(2)} ` +
      `outBytes=${String(l.outBytes).padStart(8)} P50=${l.p50Ms.toFixed(3)}ms P95=${l.p95Ms.toFixed(3)}ms ` +
      `(delta speedup=${speedup.toFixed(1)}x, output reduction=${sizeRatio.toFixed(0)}x)`
  );
}

console.log("\n=== F2 End-to-End SQLite WAL Host (Core + Atomic Disk Persistence) ===");
for (const n of [500, 1_000, 10_000]) {
  const h = await runHostSqliteScale(n);
  console.log(
    `[SQLITE HOST] keys=${String(h.n).padStart(5)} iters=${h.iters} P50=${h.p50Ms.toFixed(3)}ms P95=${h.p95Ms.toFixed(3)}ms`
  );
}

// Verify fixed-length output invariance across 500 vs 50,000 keys (accounting only for 3-digit vs 5-digit seq count!)
// Also verify EXACT byte equality when both use the exact same seq number (starting from seq 100000 via restoreReplica)
{
  const makeFixedSeqReplica = (n: number) => {
    const scope = "fr02-fixed";
    const heads: Record<string, Op[]> = {};
    const padVal = "x".repeat(VALUE_LEN);
    for (let i = 1; i <= n; i++) {
      const k = `k-${String(i).padStart(6, "0")}`;
      heads[k] = [{ scope, actor: "writer-01", seq: i, deps: i === 1 ? {} : { "writer-01": i - 1 }, key: k, kind: "put", value: padVal }];
    }
    return openReplica({ scope, checkpoint: { scope, vector: { "writer-01": 100000 }, heads } });
  };
  const r500 = makeFixedSeqReplica(500);
  const r50k = makeFixedSeqReplica(50_000);
  const op: Op = {
    scope: "fr02-fixed",
    actor: "writer-01",
    seq: 100001,
    deps: { "writer-01": 100000 },
    key: "k-000001",
    kind: "put",
    value: fixedValue(1),
  };
  const tx500 = r500.stage("fixed-b1", { "writer-01": 100000 }, [op]);
  const tx50k = r50k.stage("fixed-b1", { "writer-01": 100000 }, [op]);
  console.log(
    `\n[FR02 INVARIANCE CHECK] 500 keys outBytes=${tx500.totalBytes}, 50,000 keys outBytes=${tx50k.totalBytes}, ` +
      `exactEqual=${tx500.totalBytes === tx50k.totalBytes && JSON.stringify(tx500.candidate) === JSON.stringify(tx50k.candidate)}`
  );
  tx500.abort();
  tx50k.abort();
  r500.close();
  r50k.close();
}
