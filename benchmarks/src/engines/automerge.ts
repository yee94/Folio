import * as A from '@automerge/automerge';
import pkg from '../../node_modules/@automerge/automerge/package.json';
import type { EngineMetadata, ObservedState, Op, WorkloadSpec } from '../types.ts';
import type { BenchmarkEngine, SingleRunOutput } from './types.ts';
import { beginResourceCapture, endResourceCapture } from '../stats.ts';

type KvDoc = Record<string, string>;

function toHexActor(index: number): string {
  // Automerge requires even-length lowercase hex actor IDs.
  return (index + 1).toString(16).padStart(16, '0');
}

function applyOps(doc: A.Doc<KvDoc>, ops: readonly Op[]): A.Doc<KvDoc> {
  return A.change(doc, (d) => {
    for (const op of ops) {
      if (op.kind === 'delete') {
        delete d[op.key];
      } else {
        d[op.key] = op.value;
      }
    }
  });
}

function extractObserved(doc: A.Doc<KvDoc>): ObservedState {
  const visible: Record<string, string> = {};
  const conflictKeys: string[] = [];
  for (const key of Object.keys(doc).sort()) {
    const val = doc[key];
    if (typeof val === 'string') {
      visible[key] = val;
    }
    const conflicts = A.getConflicts(doc, key);
    if (conflicts && Object.keys(conflicts).length > 1) {
      conflictKeys.push(key);
    }
  }
  return { visible, conflictKeys };
}

function safeFree(doc: A.Doc<KvDoc> | undefined | null): void {
  if (!doc) return;
  try {
    A.free(doc);
  } catch {
    // Ignore if already freed
  }
}

export function createAutomergeEngine(): BenchmarkEngine {
  const meta: EngineMetadata = {
    id: 'automerge',
    name: 'Automerge',
    version: pkg.version,
    available: true,
    bindingPath: '@automerge/automerge (WASM/Rust)',
    concurrencyModel: 'mvr-add-wins',
    notes:
      'Pinned official @automerge/automerge WASM build. Retains multi-value map conflicts via getConflicts(); uses add-wins for concurrent delete vs put. Snapshot uses A.save()/A.load(); incremental uses A.saveIncremental()/A.loadIncremental(). Explicitly frees WASM doc handles after each round.',
  };

  // Cache untimed base binary snapshot per workload so repeated paired rounds do not leak WASM memory
  // or spend seconds replaying untimed history before each round.
  const baseSnapCache = new Map<string, Uint8Array>();

  function getBaseSnapshot(workload: WorkloadSpec, actorHex: Map<string, string>): Uint8Array {
    const cacheKey = `${workload.id}:${workload.profile}:${workload.seed}:${workload.totalOpCount}`;
    const cached = baseSnapCache.get(cacheKey);
    if (cached) return cached;

    if (workload.id === 'F01-init-snapshot') {
      const docs = new Map<string, A.Doc<KvDoc>>();
      const primary = A.init<KvDoc>({ actor: actorHex.get(workload.actors[0]!) });
      for (const a of workload.actors) {
        docs.set(a, A.clone(primary, { actor: actorHex.get(a) }));
      }
      safeFree(primary);

      try {
        let i = 0;
        while (i < workload.baseBatches.length) {
          const roundWires: Array<{ actor: string; wire: Uint8Array }> = [];
          const seenActors = new Set<string>();
          while (i < workload.baseBatches.length && !seenActors.has(workload.baseBatches[i]!.actor)) {
            const b = workload.baseBatches[i]!;
            seenActors.add(b.actor);
            let d = docs.get(b.actor)!;
            d = applyOps(d, b.ops);
            const inc = A.saveIncremental(d);
            docs.set(b.actor, d);
            roundWires.push({ actor: b.actor, wire: inc });
            i++;
          }
          for (const a of workload.actors) {
            let d = docs.get(a)!;
            for (const rw of roundWires) {
              if (rw.actor === a) continue;
              d = A.loadIncremental(d, rw.wire);
            }
            A.saveIncremental(d);
            docs.set(a, d);
          }
        }
        const snap = A.save(docs.get(workload.actors[0]!)!);
        baseSnapCache.set(cacheKey, snap);
        return snap;
      } finally {
        for (const d of docs.values()) safeFree(d);
      }
    }

    let base = A.init<KvDoc>({ actor: actorHex.get(workload.actors[0]!) });
    try {
      for (const batch of workload.baseBatches) {
        base = applyOps(base, batch.ops);
      }
      const snap = A.save(base);
      baseSnapCache.set(cacheKey, snap);
      return snap;
    } finally {
      safeFree(base);
    }
  }

  return {
    meta,
    run(workload: WorkloadSpec): SingleRunOutput {
      const actorHex = new Map<string, string>();
      workload.actors.forEach((a, i) => actorHex.set(a, toHexActor(i)));

      switch (workload.id) {
        case 'F01-init-snapshot': {
          const baseSnap = getBaseSnapshot(workload, actorHex);
          let source = A.load<KvDoc>(baseSnap, { actor: actorHex.get(workload.actors[0]!) });
          let target: A.Doc<KvDoc> | null = null;
          A.saveIncremental(source);

          try {
            const resStart = beginResourceCapture();
            const t0 = performance.now();
            const snapBytes = A.save(source);
            const tSnapExport = performance.now();

            target = A.load<KvDoc>(snapBytes, { actor: '00000000000000ff' });
            const tSnapLoad = performance.now();

            let deltaWireBytes = 0;
            let encodeMs = 0;
            let mergeMs = 0;
            for (const batch of workload.measuredBatches) {
              const ta0 = performance.now();
              source = applyOps(source, batch.ops);
              const te0 = performance.now();
              const inc = A.saveIncremental(source);
              const te1 = performance.now();
              deltaWireBytes += inc.byteLength;
              encodeMs += te1 - te0;

              target = A.loadIncremental(target, inc);
              const tm1 = performance.now();
              mergeMs += (tm1 - te1) + (te0 - ta0);
            }
            const tEnd = performance.now();
            const resources = endResourceCapture(resStart);
            const totalWireBytes = snapBytes.byteLength + deltaWireBytes;

            return {
              timings: {
                totalMs: tEnd - t0,
                snapshotExportMs: tSnapExport - t0,
                snapshotLoadMs: tSnapLoad - tSnapExport,
                encodeMs,
                mergeMs,
              },
              resources,
              sizes: {
                logicalPayloadBytes: workload.finalLogicalBytes,
                snapshotBytes: snapBytes.byteLength,
                shallowSnapshotBytes: null,
                deltaWireBytes,
                totalWireBytes,
                controlOverheadBytes: Math.max(0, totalWireBytes - workload.finalLogicalBytes),
                wireAmplification:
                  workload.finalLogicalBytes > 0 ? totalWireBytes / workload.finalLogicalBytes : 0,
                encodingNote: 'Automerge compressed binary document (full history) + incremental change chunk',
              },
              observed: extractObserved(target),
            };
          } finally {
            safeFree(source);
            safeFree(target);
          }
        }

        case 'F02-mixed-delta': {
          const baseSnap = getBaseSnapshot(workload, actorHex);
          let docA = A.load<KvDoc>(baseSnap, { actor: actorHex.get(workload.actors[0]!) });
          let docB = A.load<KvDoc>(baseSnap, { actor: actorHex.get(workload.actors[1]!) });
          A.saveIncremental(docA);
          A.saveIncremental(docB);

          const batchA = workload.measuredBatches[0]!;
          const batchB = workload.measuredBatches[1]!;

          try {
            const resStart = beginResourceCapture();
            const t0 = performance.now();
            docA = applyOps(docA, batchA.ops);
            docB = applyOps(docB, batchB.ops);
            const tApply = performance.now();

            const wireA = A.saveIncremental(docA);
            const wireB = A.saveIncremental(docB);
            const tEncode = performance.now();

            docA = A.loadIncremental(docA, wireB);
            docB = A.loadIncremental(docB, wireA);
            const tEnd = performance.now();
            const resources = endResourceCapture(resStart);

            const deltaWireBytes = wireA.byteLength + wireB.byteLength;
            return {
              timings: {
                totalMs: tEnd - t0,
                applyMs: tApply - t0,
                encodeMs: tEncode - tApply,
                mergeMs: tEnd - tEncode,
              },
              resources,
              sizes: {
                logicalPayloadBytes: workload.measuredLogicalBytes,
                snapshotBytes: null,
                shallowSnapshotBytes: null,
                deltaWireBytes,
                totalWireBytes: deltaWireBytes,
                controlOverheadBytes: Math.max(0, deltaWireBytes - workload.measuredLogicalBytes),
                wireAmplification:
                  workload.measuredLogicalBytes > 0 ? deltaWireBytes / workload.measuredLogicalBytes : 0,
                encodingNote: 'Bidirectional Automerge saveIncremental binary changes',
              },
              observed: extractObserved(docA),
            };
          } finally {
            safeFree(docA);
            safeFree(docB);
          }
        }

        case 'F03-realtime-op': {
          const baseSnap = getBaseSnapshot(workload, actorHex);
          let docA = A.load<KvDoc>(baseSnap, { actor: actorHex.get(workload.actors[0]!) });
          let docB = A.load<KvDoc>(baseSnap, { actor: actorHex.get(workload.actors[1]!) });
          A.saveIncremental(docA);
          A.saveIncremental(docB);

          const perOpLatenciesMs: number[] = [];
          let totalWire = 0;

          try {
            const resStart = beginResourceCapture();
            const tAll0 = performance.now();
            for (const batch of workload.measuredBatches) {
              const t0 = performance.now();
              docA = applyOps(docA, batch.ops);
              const wire = A.saveIncremental(docA);
              docB = A.loadIncremental(docB, wire);
              const t1 = performance.now();
              perOpLatenciesMs.push(t1 - t0);
              totalWire += wire.byteLength;
            }
            const tAll1 = performance.now();
            const resources = endResourceCapture(resStart);

            return {
              timings: {
                totalMs: tAll1 - tAll0,
              },
              perOpLatenciesMs,
              resources,
              sizes: {
                logicalPayloadBytes: workload.measuredLogicalBytes,
                snapshotBytes: null,
                shallowSnapshotBytes: null,
                deltaWireBytes: totalWire,
                totalWireBytes: totalWire,
                controlOverheadBytes: Math.max(0, totalWire - workload.measuredLogicalBytes),
                wireAmplification:
                  workload.measuredLogicalBytes > 0 ? totalWire / workload.measuredLogicalBytes : 0,
                encodingNote: 'Per-op Automerge change + saveIncremental + loadIncremental',
              },
              observed: extractObserved(docB),
            };
          } finally {
            safeFree(docA);
            safeFree(docB);
          }
        }

        case 'F04-hotspot-concurrent': {
          const baseSnap = getBaseSnapshot(workload, actorHex);
          const docs = new Map<string, A.Doc<KvDoc>>();
          for (const a of workload.actors) {
            const d = A.load<KvDoc>(baseSnap, { actor: actorHex.get(a) });
            A.saveIncremental(d);
            docs.set(a, d);
          }

          let totalWire = 0;
          let applyMs = 0;
          let encodeMs = 0;
          let mergeMs = 0;

          const pendingWires: Array<{ sender: string; wire: Uint8Array }> = [];
          const flushExchange = () => {
            if (pendingWires.length === 0) return;
            for (const targetActor of workload.actors) {
              let d = docs.get(targetActor)!;
              for (const item of pendingWires) {
                if (item.sender === targetActor) continue;
                const tm0 = performance.now();
                d = A.loadIncremental(d, item.wire);
                mergeMs += performance.now() - tm0;
              }
              A.saveIncremental(d);
              docs.set(targetActor, d);
            }
            pendingWires.length = 0;
          };

          try {
            const resStart = beginResourceCapture();
            const tAll0 = performance.now();
            for (const batch of workload.measuredBatches) {
              if (batch.phase === 'resolve') {
                flushExchange();
              }
              const ta0 = performance.now();
              const d = applyOps(docs.get(batch.actor)!, batch.ops);
              const te0 = performance.now();
              const wire = A.saveIncremental(d);
              const te1 = performance.now();
              docs.set(batch.actor, d);
              applyMs += te0 - ta0;
              encodeMs += te1 - te0;
              totalWire += wire.byteLength;
              pendingWires.push({ sender: batch.actor, wire });
              if (batch.phase === 'resolve') {
                flushExchange();
              }
            }
            flushExchange();
            const tAll1 = performance.now();
            const resources = endResourceCapture(resStart);

            return {
              timings: {
                totalMs: tAll1 - tAll0,
                applyMs,
                encodeMs,
                mergeMs,
              },
              resources,
              sizes: {
                logicalPayloadBytes: workload.measuredLogicalBytes,
                snapshotBytes: null,
                shallowSnapshotBytes: null,
                deltaWireBytes: totalWire,
                totalWireBytes: totalWire,
                controlOverheadBytes: Math.max(0, totalWire - workload.measuredLogicalBytes),
                wireAmplification:
                  workload.measuredLogicalBytes > 0 ? totalWire / workload.measuredLogicalBytes : 0,
                encodingNote: 'Multi-actor Automerge saveIncremental batches (preserves map conflicts)',
              },
              observed: extractObserved(docs.get(workload.actors[0]!)!),
            };
          } finally {
            for (const d of docs.values()) safeFree(d);
          }
        }

        case 'F06-protocol-batch': {
          const ops = workload.measuredBatches[0]!.ops;
          let docA = A.init<KvDoc>({ actor: actorHex.get(workload.actors[0]!) });
          let docB = A.init<KvDoc>({ actor: '00000000000000ff' });

          try {
            const resStart = beginResourceCapture();
            const t0 = performance.now();
            docA = applyOps(docA, ops);
            const tApply = performance.now();

            const wire = A.saveIncremental(docA);
            const tEncode = performance.now();

            docB = A.loadIncremental(docB, wire);
            const tEnd = performance.now();
            const resources = endResourceCapture(resStart);

            return {
              timings: {
                totalMs: tEnd - t0,
                applyMs: tApply - t0,
                encodeMs: tEncode - tApply,
                mergeMs: tEnd - tEncode,
              },
              resources,
              sizes: {
                logicalPayloadBytes: workload.measuredLogicalBytes,
                snapshotBytes: null,
                shallowSnapshotBytes: null,
                deltaWireBytes: wire.byteLength,
                totalWireBytes: wire.byteLength,
                controlOverheadBytes: Math.max(0, wire.byteLength - workload.measuredLogicalBytes),
                wireAmplification:
                  workload.measuredLogicalBytes > 0 ? wire.byteLength / workload.measuredLogicalBytes : 0,
                encodingNote: 'Single Automerge change + saveIncremental binary chunk',
              },
              observed: extractObserved(docB),
            };
          } finally {
            safeFree(docA);
            safeFree(docB);
          }
        }
      }
    },
  };
}
