import { LoroDoc } from 'loro-crdt';
import pkg from '../../node_modules/loro-crdt/package.json';
import type { EngineMetadata, ObservedState, Op, WorkloadSpec } from '../types.ts';
import type { BenchmarkEngine, SingleRunOutput } from './types.ts';
import { beginResourceCapture, endResourceCapture } from '../stats.ts';

function applyOps(doc: LoroDoc, ops: readonly Op[]): void {
  const map = doc.getMap('kv');
  for (const op of ops) {
    if (op.kind === 'delete') {
      map.delete(op.key);
    } else {
      map.set(op.key, op.value);
    }
  }
  doc.commit();
}

function extractObserved(doc: LoroDoc): ObservedState {
  const raw = doc.getMap('kv').toJSON() as Record<string, unknown>;
  const visible: Record<string, string> = {};
  for (const key of Object.keys(raw).sort()) {
    const val = raw[key];
    if (typeof val === 'string') {
      visible[key] = val;
    }
  }
  // Loro Map uses LWW semantics and does not expose multi-value conflict branches.
  return { visible, conflictKeys: [] };
}

export function createLoroEngine(): BenchmarkEngine {
  const meta: EngineMetadata = {
    id: 'loro',
    name: 'Loro',
    version: pkg.version,
    available: true,
    bindingPath: 'loro-crdt (WASM/Rust)',
    concurrencyModel: 'lww-map',
    notes:
      'Pinned official loro-crdt WASM build. LoroMap is LWW (does not retain losing concurrent branches as MVR conflicts). F01 measures both full snapshot and shallow-snapshot at current frontiers (fastest official mode per specs/005 §2).',
  };

  const baseSnapCache = new Map<string, Uint8Array>();

  function getBaseSnapshot(workload: WorkloadSpec, peerIdOf: Map<string, bigint>): Uint8Array {
    const cacheKey = `${workload.id}:${workload.profile}:${workload.seed}:${workload.totalOpCount}`;
    const cached = baseSnapCache.get(cacheKey);
    if (cached) return cached;

    if (workload.id === 'F01-init-snapshot') {
      const docs = new Map<string, LoroDoc>();
      for (const a of workload.actors) {
        const d = new LoroDoc();
        d.setPeerId(peerIdOf.get(a)!);
        docs.set(a, d);
      }
      try {
        let i = 0;
        while (i < workload.baseBatches.length) {
          const roundWires: Array<{ actor: string; wire: Uint8Array }> = [];
          const seenActors = new Set<string>();
          while (i < workload.baseBatches.length && !seenActors.has(workload.baseBatches[i]!.actor)) {
            const b = workload.baseBatches[i]!;
            seenActors.add(b.actor);
            const d = docs.get(b.actor)!;
            const vvBefore = d.version();
            applyOps(d, b.ops);
            const upd = d.export({ mode: 'update', from: vvBefore });
            roundWires.push({ actor: b.actor, wire: upd });
            i++;
          }
          for (const a of workload.actors) {
            const d = docs.get(a)!;
            for (const rw of roundWires) {
              if (rw.actor === a) continue;
              d.import(rw.wire);
            }
          }
        }
        const snap = docs.get(workload.actors[0]!)!.export({ mode: 'snapshot' });
        baseSnapCache.set(cacheKey, snap);
        return snap;
      } finally {
        for (const d of docs.values()) d.free();
      }
    }

    const base = new LoroDoc();
    base.setPeerId(peerIdOf.get(workload.actors[0]!)!);
    try {
      for (const batch of workload.baseBatches) {
        applyOps(base, batch.ops);
      }
      const snap = base.export({ mode: 'snapshot' });
      baseSnapCache.set(cacheKey, snap);
      return snap;
    } finally {
      base.free();
    }
  }

  return {
    meta,
    run(workload: WorkloadSpec): SingleRunOutput {
      const peerIdOf = new Map<string, bigint>();
      workload.actors.forEach((a, i) => peerIdOf.set(a, BigInt(i + 1)));

      const allocated: LoroDoc[] = [];
      const allocDoc = (peerId: bigint): LoroDoc => {
        const d = new LoroDoc();
        d.setPeerId(peerId);
        allocated.push(d);
        return d;
      };

      try {
        switch (workload.id) {
          case 'F01-init-snapshot': {
            const baseSnap = getBaseSnapshot(workload, peerIdOf);
            const source = allocDoc(peerIdOf.get(workload.actors[0]!)!);
            source.import(baseSnap);
            const fullSnapBytes = baseSnap.byteLength;

            // Timed path uses Loro's fastest official initialization mode: shallow-snapshot + tail update
            const resStart = beginResourceCapture();
            const t0 = performance.now();
            const shallowSnap = source.export({
              mode: 'shallow-snapshot',
              frontiers: source.frontiers(),
            });
            const tSnapExport = performance.now();

            const target = allocDoc(999n);
            target.import(shallowSnap);
            const tSnapLoad = performance.now();

            let deltaWireBytes = 0;
            let encodeMs = 0;
            let mergeMs = 0;
            for (const batch of workload.measuredBatches) {
              const vvBefore = source.version();
              const ta0 = performance.now();
              applyOps(source, batch.ops);
              const te0 = performance.now();
              const upd = source.export({ mode: 'update', from: vvBefore });
              const te1 = performance.now();
              deltaWireBytes += upd.byteLength;
              encodeMs += te1 - te0;

              target.import(upd);
              const tm1 = performance.now();
              mergeMs += (tm1 - te1) + (te0 - ta0);
            }
            const tEnd = performance.now();
            const resources = endResourceCapture(resStart);
            const totalWireBytes = shallowSnap.byteLength + deltaWireBytes;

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
                snapshotBytes: fullSnapBytes,
                shallowSnapshotBytes: shallowSnap.byteLength,
                deltaWireBytes,
                totalWireBytes,
                controlOverheadBytes: Math.max(0, totalWireBytes - workload.finalLogicalBytes),
                wireAmplification:
                  workload.finalLogicalBytes > 0 ? totalWireBytes / workload.finalLogicalBytes : 0,
                encodingNote:
                  'Loro shallow-snapshot (timed & wire total) + tail update; full snapshot size also recorded',
              },
              observed: extractObserved(target),
            };
          }

          case 'F02-mixed-delta': {
            const baseSnap = getBaseSnapshot(workload, peerIdOf);
            const docA = allocDoc(peerIdOf.get(workload.actors[0]!)!);
            const docB = allocDoc(peerIdOf.get(workload.actors[1]!)!);
            docA.import(baseSnap);
            docB.import(baseSnap);

            const vvA0 = docA.version();
            const vvB0 = docB.version();
            const batchA = workload.measuredBatches[0]!;
            const batchB = workload.measuredBatches[1]!;

            const resStart = beginResourceCapture();
            const t0 = performance.now();
            applyOps(docA, batchA.ops);
            applyOps(docB, batchB.ops);
            const tApply = performance.now();

            const wireA = docA.export({ mode: 'update', from: vvA0 });
            const wireB = docB.export({ mode: 'update', from: vvB0 });
            const tEncode = performance.now();

            docA.import(wireB);
            docB.import(wireA);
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
                encodingNote: 'Bidirectional Loro export(update, from: vv) binary deltas',
              },
              observed: extractObserved(docA),
            };
          }

          case 'F03-realtime-op': {
            const baseSnap = getBaseSnapshot(workload, peerIdOf);
            const docA = allocDoc(peerIdOf.get(workload.actors[0]!)!);
            const docB = allocDoc(peerIdOf.get(workload.actors[1]!)!);
            docA.import(baseSnap);
            docB.import(baseSnap);

            const perOpLatenciesMs: number[] = [];
            let totalWire = 0;

            const resStart = beginResourceCapture();
            const tAll0 = performance.now();
            for (const batch of workload.measuredBatches) {
              const vv = docA.version();
              const t0 = performance.now();
              applyOps(docA, batch.ops);
              const wire = docA.export({ mode: 'update', from: vv });
              docB.import(wire);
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
                encodingNote: 'Per-op Loro commit + export(update) + import',
              },
              observed: extractObserved(docB),
            };
          }

          case 'F04-hotspot-concurrent': {
            const baseSnap = getBaseSnapshot(workload, peerIdOf);
            const docs = new Map<string, LoroDoc>();
            for (const a of workload.actors) {
              const d = allocDoc(peerIdOf.get(a)!);
              d.import(baseSnap);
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
                const d = docs.get(targetActor)!;
                for (const item of pendingWires) {
                  if (item.sender === targetActor) continue;
                  const tm0 = performance.now();
                  d.import(item.wire);
                  mergeMs += performance.now() - tm0;
                }
              }
              pendingWires.length = 0;
            };

            const resStart = beginResourceCapture();
            const tAll0 = performance.now();
            for (const batch of workload.measuredBatches) {
              if (batch.phase === 'resolve') {
                flushExchange();
              }
              const d = docs.get(batch.actor)!;
              const vv = d.version();
              const ta0 = performance.now();
              applyOps(d, batch.ops);
              const te0 = performance.now();
              const wire = d.export({ mode: 'update', from: vv });
              const te1 = performance.now();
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
                encodingNote: 'Multi-actor Loro export(update) batches (LWW Map semantics)',
              },
              observed: extractObserved(docs.get(workload.actors[0]!)!),
            };
          }

          case 'F06-protocol-batch': {
            const ops = workload.measuredBatches[0]!.ops;
            const docA = allocDoc(peerIdOf.get(workload.actors[0]!)!);
            const docB = allocDoc(999n);
            const vv0 = docA.version();

            const resStart = beginResourceCapture();
            const t0 = performance.now();
            applyOps(docA, ops);
            const tApply = performance.now();

            const wire = docA.export({ mode: 'update', from: vv0 });
            const tEncode = performance.now();

            docB.import(wire);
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
                encodingNote: 'Single Loro commit + export(update) binary delta',
              },
              observed: extractObserved(docB),
            };
          }
        }
      } finally {
        for (const d of allocated) {
          d.free();
        }
      }
    },
  };
}
