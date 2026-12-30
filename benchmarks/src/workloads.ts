import type { ActorBatch, BenchmarkProfile, Op, WorkloadId, WorkloadSpec } from './types.ts';
import { createRng } from './stats.ts';

const encoder = new TextEncoder();

function byteLen(s: string): number {
  return encoder.encode(s).byteLength;
}

function makeMarkdownValue(rng: () => number, targetBytes: number, tag: string): string {
  const header = `# Note ${tag}\n\n`;
  if (targetBytes <= header.length) {
    return header.slice(0, Math.max(8, targetBytes));
  }
  const words = [
    'offline',
    'sync',
    'causal',
    'snapshot',
    'partition',
    'vector',
    'register',
    'conflict',
    'journal',
    'folio',
    'markdown',
    'sqlite',
    'replica',
    'durable',
    'merge',
    'branch',
  ];
  let out = header;
  let sentence = 0;
  while (out.length < targetBytes) {
    const lineWords: string[] = [];
    for (let i = 0; i < 8; i++) {
      lineWords.push(words[Math.floor(rng() * words.length)]!);
    }
    out += `- [${sentence++}] ${lineWords.join(' ')} (${Math.floor(rng() * 10000)}).\n`;
  }
  return out.slice(0, targetBytes);
}

interface ActorTracker {
  actor: string;
  seq: number;
  observed: Record<string, number>;
}

function createTracker(actor: string, observed: Record<string, number> = {}): ActorTracker {
  return {
    actor,
    seq: observed[actor] ?? 0,
    observed: { ...observed },
  };
}

function emitOp(
  tracker: ActorTracker,
  scope: string,
  key: string,
  kind: 'put' | 'delete' | 'resolve',
  value: string,
): Op {
  // CONTRACT.md: seq positive contiguous per actor in scope,
  // deps includes all previously observed sequence maxima, missing=0. Delete has empty value.
  const deps: Record<string, number> = {};
  for (const [a, s] of Object.entries(tracker.observed)) {
    if (s > 0) deps[a] = s;
  }
  tracker.seq += 1;
  tracker.observed[tracker.actor] = tracker.seq;
  return {
    scope,
    actor: tracker.actor,
    seq: tracker.seq,
    deps,
    key,
    kind,
    value: kind === 'delete' ? '' : value,
  };
}

function syncObserved(trackers: ActorTracker[]): void {
  const merged: Record<string, number> = {};
  for (const t of trackers) {
    for (const [a, s] of Object.entries(t.observed)) {
      if ((merged[a] ?? 0) < s) merged[a] = s;
    }
  }
  for (const t of trackers) {
    t.observed = { ...merged };
  }
}

function sumOpLogicalBytes(batches: readonly ActorBatch[]): number {
  let total = 0;
  for (const b of batches) {
    for (const op of b.ops) {
      total += byteLen(op.key) + byteLen(op.value);
    }
  }
  return total;
}

function estimateFinalLogicalBytes(batches: readonly ActorBatch[]): number {
  const latest = new Map<string, string | null>();
  for (const b of batches) {
    for (const op of b.ops) {
      if (op.kind === 'delete') latest.set(op.key, null);
      else latest.set(op.key, op.value);
    }
  }
  let total = 0;
  for (const [k, v] of latest.entries()) {
    if (v !== null) total += byteLen(k) + byteLen(v);
  }
  return total;
}

function countOps(batches: readonly ActorBatch[]): number {
  return batches.reduce((acc, b) => acc + b.ops.length, 0);
}

interface ProfileScale {
  f01Keys: number;
  f01HistoryDepth: number;
  f01ValueBytes: number;
  f02BaseKeys: number;
  f02DeltaOps: number;
  f02ValueBytes: number;
  f03OpsPerPayload: number;
  f04Actors: number;
  f04TotalKeys: number;
  f04OpsPerActor: number;
  f04ResolveOps: number;
  f06BatchOps: number;
  scaleNote: string;
}

export function getProfileScale(profile: BenchmarkProfile): ProfileScale {
  switch (profile) {
    case 'quick':
      return {
        f01Keys: 200,
        f01HistoryDepth: 3,
        f01ValueBytes: 256,
        f02BaseKeys: 200,
        f02DeltaOps: 40,
        f02ValueBytes: 256,
        f03OpsPerPayload: 20,
        f04Actors: 3,
        f04TotalKeys: 50,
        f04OpsPerActor: 60,
        f04ResolveOps: 5,
        f06BatchOps: 300,
        scaleNote: 'smoke-quick-scale (for fast verification, NOT full specs/005 acceptance scale)',
      };
    case 'standard':
      return {
        f01Keys: 1000,
        f01HistoryDepth: 3,
        f01ValueBytes: 512,
        f02BaseKeys: 1000,
        f02DeltaOps: 100,
        f02ValueBytes: 512,
        f03OpsPerPayload: 50,
        f04Actors: 3,
        f04TotalKeys: 100,
        f04OpsPerActor: 200,
        f04ResolveOps: 10,
        f06BatchOps: 1000,
        scaleNote:
          'scaled-kernel-baseline (fast reproducible baseline; full specs/005 acceptance requires 100k MD / 1M SQLite / 1000 realtime samples per round)',
      };
    case 'acceptance-scale':
      return {
        f01Keys: 5000,
        f01HistoryDepth: 4,
        f01ValueBytes: 1024,
        f02BaseKeys: 5000,
        f02DeltaOps: 500,
        f02ValueBytes: 512,
        f03OpsPerPayload: 200,
        f04Actors: 3,
        f04TotalKeys: 200,
        f04OpsPerActor: 500,
        f04ResolveOps: 25,
        f06BatchOps: 5000,
        scaleNote:
          'heavy-kernel-scale (larger in-memory kernel probe; full specs/005 100k/1M disk+network acceptance still requires full SDK+Server integration)',
      };
  }
}

export function buildWorkload(
  id: WorkloadId,
  profile: BenchmarkProfile,
  baseSeed = 2026005,
): WorkloadSpec {
  const s = getProfileScale(profile);
  switch (id) {
    case 'F01-init-snapshot': {
      const seed = baseSeed + 1;
      const rng = createRng(seed);
      const scope = 'bench_f01_init';
      const actorA = 'actor_01';
      const actorB = 'actor_02';
      const tA = createTracker(actorA);
      const tB = createTracker(actorB);

      const baseBatches: ActorBatch[] = [];
      for (let round = 0; round < s.f01HistoryDepth; round++) {
        const opsA: Op[] = [];
        const opsB: Op[] = [];
        for (let k = 0; k < s.f01Keys; k++) {
          const key = `notes/dir_${String(k % 20).padStart(2, '0')}/doc_${String(k).padStart(5, '0')}.md`;
          const val = makeMarkdownValue(rng, s.f01ValueBytes, `${k}-r${round}`);
          if ((k + round) % 2 === 0) {
            opsA.push(emitOp(tA, scope, key, 'put', val));
          } else {
            opsB.push(emitOp(tB, scope, key, 'put', val));
          }
        }
        if (opsA.length) baseBatches.push({ actor: actorA, phase: 'base', ops: opsA });
        if (opsB.length) baseBatches.push({ actor: actorB, phase: 'base', ops: opsB });
        // Causal barrier between rounds so final snapshot has clean converged state (no unintended leftover conflicts).
        syncObserved([tA, tB]);
      }

      // Tail ops after snapshot cutpoint (5% tail catch-up)
      const tailCount = Math.max(10, Math.floor(s.f01Keys * 0.05));
      const tailOps: Op[] = [];
      for (let i = 0; i < tailCount; i++) {
        const k = Math.floor(rng() * s.f01Keys);
        const key = `notes/dir_${String(k % 20).padStart(2, '0')}/doc_${String(k).padStart(5, '0')}.md`;
        tailOps.push(emitOp(tA, scope, key, 'put', makeMarkdownValue(rng, s.f01ValueBytes, `tail-${i}`)));
      }
      const measuredBatches: ActorBatch[] = [{ actor: actorA, phase: 'delta', ops: tailOps }];
      const all = [...baseBatches, ...measuredBatches];
      return {
        id,
        specRef: 'specs/005 F01 / specs/001 P01',
        title: 'Fresh device initialization (snapshot export + load + tail catch-up)',
        profile,
        scaleNote: s.scaleNote,
        seed,
        scope,
        actors: [actorA, actorB],
        baseBatches,
        measuredBatches,
        measuredLogicalBytes: estimateFinalLogicalBytes(all),
        finalLogicalBytes: estimateFinalLogicalBytes(all),
        measuredOpCount: countOps(all),
        totalOpCount: countOps(all),
        params: {
          keys: s.f01Keys,
          historyDepth: s.f01HistoryDepth,
          valueBytes: s.f01ValueBytes,
          tailOps: tailCount,
        },
      };
    }

    case 'F02-mixed-delta': {
      const seed = baseSeed + 2;
      const rng = createRng(seed);
      const scope = 'bench_f02_delta';
      const actorA = 'actor_01';
      const actorB = 'actor_02';
      const tA = createTracker(actorA);
      const tB = createTracker(actorB);

      const baseOps: Op[] = [];
      for (let k = 0; k < s.f02BaseKeys; k++) {
        const key = `records/item_${String(k).padStart(6, '0')}`;
        baseOps.push(emitOp(tA, scope, key, 'put', makeMarkdownValue(rng, s.f02ValueBytes, `base-${k}`)));
      }
      syncObserved([tA, tB]);
      const baseBatches: ActorBatch[] = [{ actor: actorA, phase: 'base', ops: baseOps }];

      // Both actors share the exact same baseline, then produce mixed delta ops (add, update, delete, rename-as-delete+put)
      // on disjoint keys so both Automerge and Loro produce identical visible states.
      const deltaOpsA: Op[] = [];
      const deltaOpsB: Op[] = [];
      const half = Math.floor(s.f02DeltaOps / 2);
      for (let i = 0; i < s.f02DeltaOps; i++) {
        const isA = i < half;
        const tracker = isA ? tA : tB;
        const out = isA ? deltaOpsA : deltaOpsB;
        const mode = i % 4;
        if (mode === 0) {
          // Update existing key (disjoint ranges: A updates even, B updates odd)
          const idx = ((i * 7) % Math.floor(s.f02BaseKeys / 2)) * 2 + (isA ? 0 : 1);
          const key = `records/item_${String(idx).padStart(6, '0')}`;
          out.push(emitOp(tracker, scope, key, 'put', makeMarkdownValue(rng, s.f02ValueBytes, `upd-${i}`)));
        } else if (mode === 1) {
          // Insert new key
          const key = `records/new_${isA ? 'a' : 'b'}_${String(i).padStart(5, '0')}`;
          out.push(emitOp(tracker, scope, key, 'put', makeMarkdownValue(rng, s.f02ValueBytes, `new-${i}`)));
        } else if (mode === 2) {
          // Delete existing key (disjoint range)
          const idx = ((i * 11 + 3) % Math.floor(s.f02BaseKeys / 2)) * 2 + (isA ? 0 : 1);
          const key = `records/item_${String(idx).padStart(6, '0')}`;
          out.push(emitOp(tracker, scope, key, 'delete', ''));
        } else {
          // Move / rename simulated as delete old + put new
          const idx = ((i * 13 + 5) % Math.floor(s.f02BaseKeys / 2)) * 2 + (isA ? 0 : 1);
          const oldKey = `records/item_${String(idx).padStart(6, '0')}`;
          const newKey = `records/moved_${isA ? 'a' : 'b'}_${String(i).padStart(5, '0')}`;
          out.push(emitOp(tracker, scope, oldKey, 'delete', ''));
          out.push(emitOp(tracker, scope, newKey, 'put', makeMarkdownValue(rng, s.f02ValueBytes, `mv-${i}`)));
        }
      }

      const measuredBatches: ActorBatch[] = [
        { actor: actorA, phase: 'delta', ops: deltaOpsA },
        { actor: actorB, phase: 'delta', ops: deltaOpsB },
      ];
      const all = [...baseBatches, ...measuredBatches];
      return {
        id,
        specRef: 'specs/005 F02',
        title: 'Mixed incremental delta (add/update/delete/move across 2 replicas)',
        profile,
        scaleNote: s.scaleNote,
        seed,
        scope,
        actors: [actorA, actorB],
        baseBatches,
        measuredBatches,
        measuredLogicalBytes: sumOpLogicalBytes(measuredBatches),
        finalLogicalBytes: estimateFinalLogicalBytes(all),
        measuredOpCount: countOps(measuredBatches),
        totalOpCount: countOps(all),
        params: {
          baseKeys: s.f02BaseKeys,
          deltaBatchOps: countOps(measuredBatches),
          valueBytes: s.f02ValueBytes,
        },
      };
    }

    case 'F03-realtime-op': {
      const seed = baseSeed + 3;
      const rng = createRng(seed);
      const scope = 'bench_f03_realtime';
      const actorA = 'actor_01';
      const actorB = 'actor_02';
      const tA = createTracker(actorA);
      const tB = createTracker(actorB);

      const baseOps: Op[] = [];
      for (let k = 0; k < 100; k++) {
        baseOps.push(emitOp(tA, scope, `rt/doc_${k}`, 'put', makeMarkdownValue(rng, 256, `init-${k}`)));
      }
      syncObserved([tA, tB]);
      const baseBatches: ActorBatch[] = [{ actor: actorA, phase: 'base', ops: baseOps }];

      // Alternating 100 B and 4 KiB single-op real-time updates (per-op commit -> encode -> decode -> apply)
      const measuredBatches: ActorBatch[] = [];
      const payloadSizes = [100, 4096];
      for (const payloadBytes of payloadSizes) {
        for (let i = 0; i < s.f03OpsPerPayload; i++) {
          const key = `rt/doc_${i % 100}`;
          const op = emitOp(tA, scope, key, 'put', makeMarkdownValue(rng, payloadBytes, `rt-${payloadBytes}-${i}`));
          measuredBatches.push({ actor: actorA, phase: 'realtime', ops: [op] });
          syncObserved([tA, tB]);
        }
      }

      const all = [...baseBatches, ...measuredBatches];
      return {
        id,
        specRef: 'specs/005 F03',
        title: 'Real-time single-op commit + delta encode + decode + apply (100B & 4KiB)',
        profile,
        scaleNote: s.scaleNote,
        seed,
        scope,
        actors: [actorA, actorB],
        baseBatches,
        measuredBatches,
        measuredLogicalBytes: sumOpLogicalBytes(measuredBatches),
        finalLogicalBytes: estimateFinalLogicalBytes(all),
        measuredOpCount: countOps(measuredBatches),
        totalOpCount: countOps(all),
        params: {
          opsPerPayloadSize: s.f03OpsPerPayload,
          payloadSizes: '100B,4096B',
          totalRealtimeOps: countOps(measuredBatches),
        },
      };
    }

    case 'F04-hotspot-concurrent': {
      const seed = baseSeed + 4;
      const rng = createRng(seed);
      const scope = 'bench_f04_hotspot';
      const actors = Array.from({ length: s.f04Actors }, (_, idx) => `actor_${String(idx + 1).padStart(2, '0')}`);
      const trackers = actors.map((a) => createTracker(a));

      // Seed all keys from actor_01 so every actor starts with the same baseline
      const baseOps: Op[] = [];
      for (let k = 0; k < s.f04TotalKeys; k++) {
        baseOps.push(emitOp(trackers[0]!, scope, `hot/k_${String(k).padStart(4, '0')}`, 'put', `init_${k}`));
      }
      syncObserved(trackers);
      const baseBatches: ActorBatch[] = [{ actor: actors[0]!, phase: 'base', ops: baseOps }];

      // 90% of writes hit the 1% hot keys (at least 1 hot key); 10% hit cold keys.
      // All actors write concurrently without syncing -> genuine multi-actor conflict branches!
      const hotKeyCount = Math.max(1, Math.floor(s.f04TotalKeys * 0.01));
      const measuredBatches: ActorBatch[] = [];
      for (let aIdx = 0; aIdx < actors.length; aIdx++) {
        const t = trackers[aIdx]!;
        const ops: Op[] = [];
        for (let i = 0; i < s.f04OpsPerActor; i++) {
          const isHot = rng() < 0.9;
          const keyIdx = isHot
            ? Math.floor(rng() * hotKeyCount)
            : hotKeyCount + Math.floor(rng() * Math.max(1, s.f04TotalKeys - hotKeyCount));
          const key = `hot/k_${String(keyIdx).padStart(4, '0')}`;
          ops.push(emitOp(t, scope, key, 'put', `a${aIdx + 1}-op${i}-v${Math.floor(rng() * 10000)}`));
        }
        measuredBatches.push({ actor: actors[aIdx]!, phase: 'concurrent', ops });
      }

      // Add a second wave of concurrent conflicts on a dedicated cold key set + resolve on half of them
      // so we explicitly exercise both unresolved conflicts and explicit causal resolve.
      syncObserved(trackers);
      const resolveOps: Op[] = [];
      for (let r = 0; r < s.f04ResolveOps; r++) {
        const key = `hot/k_${String(r % hotKeyCount).padStart(4, '0')}`;
        resolveOps.push(emitOp(trackers[0]!, scope, key, 'resolve', `resolved-${r}`));
      }
      if (resolveOps.length > 0) {
        measuredBatches.push({ actor: actors[0]!, phase: 'resolve', ops: resolveOps });
      }

      // Final concurrent unmerged conflict pair on hot/k_conflict_0..2 so conflict preservation is always verified!
      syncObserved(trackers);
      for (let aIdx = 0; aIdx < Math.min(2, actors.length); aIdx++) {
        const t = trackers[aIdx]!;
        const conflictOps: Op[] = [];
        for (let c = 0; c < 3; c++) {
          conflictOps.push(emitOp(t, scope, `hot/unresolved_${c}`, 'put', `branch_${aIdx + 1}_c${c}`));
        }
        measuredBatches.push({ actor: actors[aIdx]!, phase: 'concurrent', ops: conflictOps });
      }

      const all = [...baseBatches, ...measuredBatches];
      return {
        id,
        specRef: 'specs/005 F04 / specs/001 P03',
        title: 'High-contention hotspot (3 actors, 90% ops on 1% keys + concurrent conflicts & resolve)',
        profile,
        scaleNote: s.scaleNote,
        seed,
        scope,
        actors,
        baseBatches,
        measuredBatches,
        measuredLogicalBytes: sumOpLogicalBytes(measuredBatches),
        finalLogicalBytes: estimateFinalLogicalBytes(all),
        measuredOpCount: countOps(measuredBatches),
        totalOpCount: countOps(all),
        params: {
          actors: s.f04Actors,
          totalKeys: s.f04TotalKeys,
          hotKeyCount,
          hotRatio: 0.9,
          opsPerActor: s.f04OpsPerActor,
          resolveOps: s.f04ResolveOps,
        },
      };
    }

    case 'F06-protocol-batch': {
      const seed = baseSeed + 6;
      const rng = createRng(seed);
      const scope = 'bench_f06_batch';
      const actorA = 'actor_01';
      const tA = createTracker(actorA);

      const ops: Op[] = [];
      for (let i = 0; i < s.f06BatchOps; i++) {
        const key = `events/e_${String(i).padStart(6, '0')}`;
        const val = JSON.stringify({
          id: i,
          ts: 1735600000 + i,
          kind: i % 3 === 0 ? 'tool' : 'msg',
          cost: Number((rng() * 0.05).toFixed(4)),
          note: `payload_${i % 64}`,
        });
        ops.push(emitOp(tA, scope, key, 'put', val));
      }

      const measuredBatches: ActorBatch[] = [{ actor: actorA, phase: 'delta', ops }];
      return {
        id,
        specRef: 'specs/005 F06 / specs/001 P04',
        title: 'Protocol batch throughput (small structured ops encode + decode + apply)',
        profile,
        scaleNote: s.scaleNote,
        seed,
        scope,
        actors: [actorA],
        baseBatches: [],
        measuredBatches,
        measuredLogicalBytes: sumOpLogicalBytes(measuredBatches),
        finalLogicalBytes: estimateFinalLogicalBytes(measuredBatches),
        measuredOpCount: ops.length,
        totalOpCount: ops.length,
        params: {
          batchOps: s.f06BatchOps,
          avgOpBytes: Math.round(sumOpLogicalBytes(measuredBatches) / ops.length),
        },
      };
    }
  }
}

export const ALL_WORKLOAD_IDS: readonly WorkloadId[] = [
  'F01-init-snapshot',
  'F02-mixed-delta',
  'F03-realtime-op',
  'F04-hotspot-concurrent',
  'F06-protocol-batch',
];
