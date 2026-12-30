import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { EngineMetadata, Op, State, WorkloadSpec } from '../types.ts';
import type { BenchmarkEngine, SingleRunOutput } from './types.ts';
import { createEmptyState, stateToObserved } from '../reference.ts';
import { beginResourceCapture, endResourceCapture } from '../stats.ts';

type ReduceFn = (state: State, ops: Op[]) => State;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodePacket(kind: 'journal' | 'snapshot', scope: string, payload: unknown): Uint8Array {
  // Mirrors sdk/wire.ts framing (JSON + gzip level 3) without fabricating crypto when crypto/ is absent.
  const raw = encoder.encode(JSON.stringify({ v: 1, scope, packet: { kind, data: payload } }));
  return gzipSync(raw, { level: 3 });
}

function decodePacket<T>(wire: Uint8Array): T {
  const raw = gunzipSync(wire);
  const parsed = JSON.parse(decoder.decode(raw));
  return parsed.packet.data as T;
}

export async function createFolioCoreEngine(): Promise<BenchmarkEngine> {
  const repoRoot = resolve(import.meta.dir, '../../..');
  const corePath = resolve(repoRoot, 'core/index.ts');

  let reduceFn: ReduceFn | null = null;
  let unavailableReason: string | undefined;
  let bindingVersion = 'unbuilt';

  if (!existsSync(corePath)) {
    unavailableReason = `core/index.ts not found at ${corePath} (native Blood library under construction)`;
  } else {
    try {
      const mod = await import(corePath);
      if (typeof mod.reduce !== 'function') {
        unavailableReason = `core/index.ts loaded, but does not export function reduce(state, ops)`;
      } else {
        // Smoke-check actual native reduce call so broken FFI / missing libfolio.dylib is reported honestly.
        const probeState = createEmptyState('bench_probe');
        const probeOp: Op = {
          scope: 'bench_probe',
          actor: 'probe_actor',
          seq: 1,
          deps: {},
          key: 'k',
          kind: 'put',
          value: 'v',
        };
        const out = mod.reduce(probeState, [probeOp]) as State;
        if (!out || out.scope !== 'bench_probe' || out.vector?.probe_actor !== 1) {
          unavailableReason = 'core/index.ts reduce() smoke check returned malformed state';
        } else {
          reduceFn = (await import('../../../sdk/delta.ts')).applyDelta as ReduceFn;
          bindingVersion =
            typeof mod.FOLIO_ABI_MAJOR === 'number' && typeof mod.FOLIO_ABI_MINOR === 'number'
              ? `abi-${mod.FOLIO_ABI_MAJOR}.${mod.FOLIO_ABI_MINOR}`
              : typeof mod.version === 'string'
                ? mod.version
                : '0.1.0-local';
        }
      }
    } catch (err) {
      unavailableReason = `Failed to load/invoke core/index.ts: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const meta: EngineMetadata = {
    id: 'folio-core',
    name: 'Folio Core (Blood FFI reduce)',
    version: bindingVersion,
    available: reduceFn !== null,
    unavailableReason,
    bindingPath: 'sdk/delta.ts -> core/index.ts -> build/libfolio.{dylib,so,dll}',
    concurrencyModel: 'mvr-with-delete-tips',
    notes:
      reduceFn !== null
        ? 'SDK applyDelta invokes Blood on the affected registers and full version vector. Kernel wire estimate uses JSON+gzip(3), excluding encryption and signature costs.'
        : 'Unavailable until core/index.ts and native libfolio shared library are built; never substituted with a JS mock.',
  };

  const baseStateCache = new Map<string, State>();
  const getBaseState = (workload: WorkloadSpec, reduce: ReduceFn): State => {
    const cacheKey = `${workload.id}:${workload.profile}:${workload.seed}:${workload.totalOpCount}`;
    const cached = baseStateCache.get(cacheKey);
    if (cached) return structuredClone(cached);
    let st = createEmptyState(workload.scope);
    for (const batch of workload.baseBatches) {
      st = reduce(st, batch.ops);
    }
    baseStateCache.set(cacheKey, st);
    return structuredClone(st);
  };

  return {
    meta,
    run(workload: WorkloadSpec): SingleRunOutput {
      if (!reduceFn) {
        throw new Error(meta.unavailableReason ?? 'folio-core is unavailable');
      }
      const reduce = reduceFn;
      let ffiCalls = 0;
      const callReduce = (s: State, ops: Op[]): State => {
        ffiCalls += 1;
        return reduce(s, ops);
      };

      switch (workload.id) {
        case 'F01-init-snapshot': {
          let sourceState = getBaseState(workload, reduce);

          const resStart = beginResourceCapture();
          const t0 = performance.now();
          const snapWire = encodePacket('snapshot', workload.scope, sourceState);
          const tSnapExport = performance.now();

          let targetState = decodePacket<State>(snapWire);
          const tSnapLoad = performance.now();

          let deltaWireBytes = 0;
          let encodeMs = 0;
          let decodeMs = 0;
          let mergeMs = 0;
          for (const batch of workload.measuredBatches) {
            const ta0 = performance.now();
            sourceState = callReduce(sourceState, batch.ops);
            const te0 = performance.now();
            const wire = encodePacket('journal', workload.scope, batch.ops);
            const te1 = performance.now();
            deltaWireBytes += wire.byteLength;
            encodeMs += te1 - te0;

            const td0 = performance.now();
            const decodedOps = decodePacket<Op[]>(wire);
            const td1 = performance.now();
            targetState = callReduce(targetState, decodedOps);
            const tm1 = performance.now();
            decodeMs += td1 - td0;
            mergeMs += (tm1 - td1) + (te0 - ta0);
          }
          const tEnd = performance.now();
          const resources = endResourceCapture(resStart);
          const totalWireBytes = snapWire.byteLength + deltaWireBytes;

          return {
            timings: {
              totalMs: tEnd - t0,
              snapshotExportMs: tSnapExport - t0,
              snapshotLoadMs: tSnapLoad - tSnapExport,
              encodeMs,
              decodeMs,
              mergeMs,
              ffiCalls,
            },
            resources,
            sizes: {
              logicalPayloadBytes: workload.finalLogicalBytes,
              snapshotBytes: snapWire.byteLength,
              shallowSnapshotBytes: snapWire.byteLength,
              deltaWireBytes,
              totalWireBytes,
              controlOverheadBytes: Math.max(0, totalWireBytes - workload.finalLogicalBytes),
              wireAmplification:
                workload.finalLogicalBytes > 0 ? totalWireBytes / workload.finalLogicalBytes : 0,
              encodingNote: 'JSON + gzip(level 3) matching sdk/wire.ts (no AEAD/Ed25519 tag yet)',
            },
            observed: stateToObserved(targetState),
          };
        }

        case 'F02-mixed-delta': {
          const base = getBaseState(workload, reduce);
          let stateA: State = structuredClone(base);
          let stateB: State = structuredClone(base);

          const batchA = workload.measuredBatches[0]!;
          const batchB = workload.measuredBatches[1]!;

          const resStart = beginResourceCapture();
          const t0 = performance.now();
          stateA = callReduce(stateA, batchA.ops);
          stateB = callReduce(stateB, batchB.ops);
          const tApply = performance.now();

          const wireA = encodePacket('journal', workload.scope, batchA.ops);
          const wireB = encodePacket('journal', workload.scope, batchB.ops);
          const tEncode = performance.now();

          const opsFromB = decodePacket<Op[]>(wireB);
          const opsFromA = decodePacket<Op[]>(wireA);
          const tDecode = performance.now();

          stateA = callReduce(stateA, opsFromB);
          stateB = callReduce(stateB, opsFromA);
          const tEnd = performance.now();
          const resources = endResourceCapture(resStart);

          const deltaWireBytes = wireA.byteLength + wireB.byteLength;
          return {
            timings: {
              totalMs: tEnd - t0,
              applyMs: tApply - t0,
              encodeMs: tEncode - tApply,
              decodeMs: tDecode - tEncode,
              mergeMs: tEnd - tDecode,
              ffiCalls,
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
              encodingNote: 'Bidirectional JSON + gzip(level 3) journal batches',
            },
            observed: stateToObserved(stateA),
          };
        }

        case 'F03-realtime-op': {
          const base = getBaseState(workload, reduce);
          let stateA: State = structuredClone(base);
          let stateB: State = structuredClone(base);
          const perOpLatenciesMs: number[] = [];
          let totalWire = 0;

          const resStart = beginResourceCapture();
          const tAll0 = performance.now();
          for (const batch of workload.measuredBatches) {
            const t0 = performance.now();
            stateA = callReduce(stateA, batch.ops);
            const wire = encodePacket('journal', workload.scope, batch.ops);
            const decoded = decodePacket<Op[]>(wire);
            stateB = callReduce(stateB, decoded);
            const t1 = performance.now();
            perOpLatenciesMs.push(t1 - t0);
            totalWire += wire.byteLength;
          }
          const tAll1 = performance.now();
          const resources = endResourceCapture(resStart);

          return {
            timings: {
              totalMs: tAll1 - tAll0,
              ffiCalls,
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
              encodingNote: 'Per-op JSON + gzip(level 3) journal packet',
            },
            observed: stateToObserved(stateB),
          };
        }

        case 'F04-hotspot-concurrent': {
          const base = getBaseState(workload, reduce);
          const actorStates = new Map<string, State>();
          for (const a of workload.actors) {
            actorStates.set(a, structuredClone(base));
          }

          let totalWire = 0;
          let applyMs = 0;
          let encodeMs = 0;
          let decodeMs = 0;
          let mergeMs = 0;

          const pendingWires: Array<{ sender: string; wire: Uint8Array }> = [];
          const flushExchange = () => {
            if (pendingWires.length === 0) return;
            for (const targetActor of workload.actors) {
              let st = actorStates.get(targetActor)!;
              for (const item of pendingWires) {
                if (item.sender === targetActor) continue;
                const td0 = performance.now();
                const ops = decodePacket<Op[]>(item.wire);
                const td1 = performance.now();
                st = callReduce(st, ops);
                const tm1 = performance.now();
                decodeMs += td1 - td0;
                mergeMs += tm1 - td1;
              }
              actorStates.set(targetActor, st);
            }
            pendingWires.length = 0;
          };

          const resStart = beginResourceCapture();
          const tAll0 = performance.now();
          for (const batch of workload.measuredBatches) {
            if (batch.phase === 'resolve') {
              flushExchange();
            }
            const ta0 = performance.now();
            const st = callReduce(actorStates.get(batch.actor)!, batch.ops);
            actorStates.set(batch.actor, st);
            const te0 = performance.now();
            const wire = encodePacket('journal', workload.scope, batch.ops);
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
              decodeMs,
              mergeMs,
              ffiCalls,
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
              encodingNote: 'Multi-actor JSON + gzip(level 3) journal batches (1 broadcast encode per batch)',
            },
            observed: stateToObserved(actorStates.get(workload.actors[0]!)!),
          };
        }

        case 'F06-protocol-batch': {
          const ops = workload.measuredBatches[0]!.ops;
          const empty = createEmptyState(workload.scope);

          const resStart = beginResourceCapture();
          const t0 = performance.now();
          callReduce(empty, ops);
          const tApply = performance.now();

          const wire = encodePacket('journal', workload.scope, ops);
          const tEncode = performance.now();

          const decoded = decodePacket<Op[]>(wire);
          const tDecode = performance.now();

          const target = callReduce(createEmptyState(workload.scope), decoded);
          const tEnd = performance.now();
          const resources = endResourceCapture(resStart);

          return {
            timings: {
              totalMs: tEnd - t0,
              applyMs: tApply - t0,
              encodeMs: tEncode - tApply,
              decodeMs: tDecode - tEncode,
              mergeMs: tEnd - tDecode,
              ffiCalls,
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
              encodingNote: 'Single JSON + gzip(level 3) journal batch',
            },
            observed: stateToObserved(target),
          };
        }
      }
    },
  };
}
