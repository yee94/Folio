import type {
  ActorBatch,
  CorrectnessReport,
  EngineMetadata,
  ObservedState,
  Op,
  State,
  WorkloadSpec,
} from './types.ts';

/**
 * Pure-TS reference oracle implementing the exact CONTRACT.md MVR reducer semantics.
 *
 * IMPORTANT: This module is strictly a correctness oracle for verifying benchmark outputs.
 * It is NEVER timed or reported as Folio Core performance (specs/005 forbids fabricating
 * or substituting non-target implementations).
 */

function opCompare(a: Op, b: Op): number {
  if (a.actor < b.actor) return -1;
  if (a.actor > b.actor) return 1;
  return a.seq - b.seq;
}

function causalCovers(op: Op, candidate: Op): boolean {
  if (op.actor === candidate.actor) {
    return candidate.seq < op.seq;
  }
  const seen = op.deps[candidate.actor] ?? 0;
  return candidate.seq <= seen;
}

export function createEmptyState(scope: string): State {
  return { scope, vector: {}, heads: {} };
}

export function oracleReduce(state: State, ops: readonly Op[]): State {
  const vector: Record<string, number> = { ...state.vector };
  const heads: Record<string, Op[]> = {};
  for (const [k, list] of Object.entries(state.heads)) {
    heads[k] = list.map((o) => ({ ...o, deps: { ...o.deps } }));
  }

  for (const op of ops) {
    if (op.scope !== state.scope) {
      throw new Error(`cross_scope_op: expected ${state.scope}, got ${op.scope}`);
    }
    if (!op.actor || !Number.isSafeInteger(op.seq) || op.seq < 1) {
      throw new Error(`invalid_op_seq: ${op.actor}:${op.seq}`);
    }
    const prevSeq = vector[op.actor] ?? 0;
    // Duplicate / already applied op
    if (op.seq <= prevSeq) continue;
    if (op.seq !== prevSeq + 1) {
      throw new Error(`missing_dependency: actor ${op.actor} expected ${prevSeq + 1}, got ${op.seq}`);
    }
    for (const [depActor, depSeq] of Object.entries(op.deps)) {
      if (!Number.isSafeInteger(depSeq) || depSeq < 0) {
        throw new Error(`invalid_dep: ${depActor}:${depSeq}`);
      }
      if ((vector[depActor] ?? 0) < depSeq) {
        throw new Error(
          `missing_dependency: op ${op.actor}:${op.seq} needs ${depActor}:${depSeq}, have ${vector[depActor] ?? 0}`,
        );
      }
    }

    vector[op.actor] = op.seq;
    const existing = heads[op.key] ?? [];
    const surviving = existing.filter((tip) => !causalCovers(op, tip));
    surviving.push({
      scope: op.scope,
      actor: op.actor,
      seq: op.seq,
      deps: { ...op.deps },
      key: op.key,
      kind: op.kind,
      value: op.kind === 'delete' ? '' : op.value,
    });
    surviving.sort(opCompare);
    heads[op.key] = surviving;
  }

  return { scope: state.scope, vector, heads };
}

export function computeExpectedState(workload: WorkloadSpec): State {
  const allBatches: ActorBatch[] = [...workload.baseBatches, ...workload.measuredBatches];
  let state = createEmptyState(workload.scope);
  for (const batch of allBatches) {
    state = oracleReduce(state, batch.ops);
  }
  return state;
}

export function stateToObserved(state: State): ObservedState {
  const visible: Record<string, string> = {};
  const tips: ObservedState['tips'] = {};
  const conflictKeys: string[] = [];

  for (const key of Object.keys(state.heads).sort()) {
    const ops = state.heads[key]!;
    tips[key] = ops.map((o) => ({
      kind: o.kind,
      value: o.value,
      actor: o.actor,
      seq: o.seq,
    }));
    const hasConflict =
      ops.length > 1 &&
      ops.some(
        (o) =>
          o.value !== ops[0]!.value || (o.kind === 'delete') !== (ops[0]!.kind === 'delete'),
      );
    if (hasConflict) {
      conflictKeys.push(key);
    }
    const hasDelete = ops.some((o) => o.kind === 'delete');
    if (!hasDelete && ops.length > 0) {
      visible[key] = ops[0]!.value;
    }
  }

  return {
    visible,
    tips,
    conflictKeys: conflictKeys.sort(),
    vector: { ...state.vector },
  };
}

export function verifyObservedState(
  expectedState: State,
  observed: ObservedState,
  engine: EngineMetadata,
): CorrectnessReport {
  const expected = stateToObserved(expectedState);
  const mismatches: string[] = [];

  const expectedMultiPutConflicts: string[] = [];
  const expectedDeletePutConflicts: string[] = [];
  for (const key of expected.conflictKeys) {
    const tips = expectedState.heads[key]!;
    const hasDelete = tips.some((o) => o.kind === 'delete');
    if (hasDelete) expectedDeletePutConflicts.push(key);
    else expectedMultiPutConflicts.push(key);
  }

  // 1. Check non-conflicting live/deleted keys: EVERY engine must agree 100% on non-conflicting keys!
  const conflictSet = new Set(expected.conflictKeys);
  const allKeys = new Set([
    ...Object.keys(expected.visible),
    ...Object.keys(observed.visible),
  ]);

  let nonConflictMismatches = 0;
  for (const key of allKeys) {
    if (conflictSet.has(key)) continue;
    const expVal = Object.hasOwn(expected.visible, key) ? expected.visible[key] : undefined;
    const obsVal = Object.hasOwn(observed.visible, key) ? observed.visible[key] : undefined;
    if (expVal !== obsVal) {
      nonConflictMismatches++;
      if (mismatches.length < 10) {
        mismatches.push(
          `key "${key}" mismatch: expected ${expVal === undefined ? '<deleted>' : JSON.stringify(expVal.slice(0, 40))}, got ${obsVal === undefined ? '<deleted>' : JSON.stringify(obsVal.slice(0, 40))}`,
        );
      }
    }
  }

  // 2. Check conflicting keys
  let conflictValueMismatches = 0;
  for (const key of expectedMultiPutConflicts) {
    const allowedValues = new Set(expectedState.heads[key]!.map((o) => o.value));
    const obsVal = observed.visible[key];
    if (obsVal === undefined || !allowedValues.has(obsVal)) {
      conflictValueMismatches++;
      if (mismatches.length < 10) {
        mismatches.push(
          `conflict key "${key}" visible value ${JSON.stringify(obsVal)} not in expected concurrent branches`,
        );
      }
    }
  }

  // 3. Exact MVR verification for folio-core
  let exactMvrMatch = false;
  if (engine.concurrencyModel === 'mvr-with-delete-tips') {
    let mvrOk = nonConflictMismatches === 0 && conflictValueMismatches === 0;
    // Check vector
    if (!observed.vector) {
      mvrOk = false;
      mismatches.push('missing version vector on mvr-with-delete-tips engine');
    } else {
      const expActors = Object.keys(expectedState.vector).sort();
      const obsActors = Object.keys(observed.vector).sort();
      if (JSON.stringify(expActors) !== JSON.stringify(obsActors)) {
        mvrOk = false;
        mismatches.push(`vector actors mismatch: expected ${expActors.join(',')}, got ${obsActors.join(',')}`);
      } else {
        for (const a of expActors) {
          if (expectedState.vector[a] !== observed.vector[a]) {
            mvrOk = false;
            mismatches.push(`vector[${a}] mismatch: expected ${expectedState.vector[a]}, got ${observed.vector[a]}`);
          }
        }
      }
    }
    // Check exact tips per key
    if (!observed.tips) {
      mvrOk = false;
      mismatches.push('missing full tips on mvr-with-delete-tips engine');
    } else {
      const expTipKeys = Object.keys(expected.tips!).sort();
      const obsTipKeys = Object.keys(observed.tips).sort();
      if (JSON.stringify(expTipKeys) !== JSON.stringify(obsTipKeys)) {
        mvrOk = false;
        mismatches.push(
          `heads key set mismatch: expected ${expTipKeys.length} keys, got ${obsTipKeys.length} keys`,
        );
      } else {
        for (const k of expTipKeys) {
          const eTips = expected.tips![k]!;
          const oTips = observed.tips[k]!;
          if (eTips.length !== oTips.length) {
            mvrOk = false;
            if (mismatches.length < 10) {
              mismatches.push(`key "${k}" tip count mismatch: expected ${eTips.length}, got ${oTips.length}`);
            }
            continue;
          }
          for (let i = 0; i < eTips.length; i++) {
            const e = eTips[i]!;
            const o = oTips[i]!;
            if (e.kind !== o.kind || e.value !== o.value || e.actor !== o.actor || e.seq !== o.seq) {
              mvrOk = false;
              if (mismatches.length < 10) {
                mismatches.push(`key "${k}" tip[${i}] mismatch`);
              }
            }
          }
        }
      }
    }
    exactMvrMatch = mvrOk;
  }

  // 4. Conflict preservation check for multi-put conflicts
  const observedConflictSet = new Set(observed.conflictKeys);
  const observedMultiPutCount = expectedMultiPutConflicts.filter((k) =>
    observedConflictSet.has(k),
  ).length;

  const visibleValuesMatch = nonConflictMismatches === 0 && conflictValueMismatches === 0;

  let comparability: CorrectnessReport['comparability'] = 'comparable';
  let comparabilityNote = 'Equivalent materialized state and concurrency semantics verified.';
  let passed = visibleValuesMatch;

  if (!visibleValuesMatch) {
    comparability = 'failed';
    comparabilityNote = `Materialized state mismatch (${nonConflictMismatches} non-conflict, ${conflictValueMismatches} conflict-value mismatches).`;
    passed = false;
  } else if (engine.concurrencyModel === 'mvr-with-delete-tips') {
    if (!exactMvrMatch) {
      comparability = 'failed';
      comparabilityNote = 'Folio Core failed exact MVR tips/vector equivalence against CONTRACT.md oracle.';
      passed = false;
    }
  } else if (expectedMultiPutConflicts.length > 0 && observedMultiPutCount < expectedMultiPutConflicts.length) {
    comparability = 'partial-semantics';
    comparabilityNote =
      engine.concurrencyModel === 'lww-map'
        ? `Converges on all non-conflicting keys and selects a valid winner, but LWW Map drops losing concurrent branches on ${expectedMultiPutConflicts.length - observedMultiPutCount}/${expectedMultiPutConflicts.length} unresolved conflict keys (specs/005 §2 semantic boundary).`
        : `Engine preserved ${observedMultiPutCount}/${expectedMultiPutConflicts.length} multi-put conflict keys.`;
  } else if (expectedDeletePutConflicts.length > 0 && engine.concurrencyModel === 'mvr-add-wins') {
    comparability = 'partial-semantics';
    comparabilityNote = `Automerge uses add-wins for ${expectedDeletePutConflicts.length} concurrent delete-vs-put keys whereas Folio MVR hides main view and preserves both tips.`;
  } else if (observed.conflictKeys.length !== expected.conflictKeys.length && expected.conflictKeys.length === 0) {
    comparability = 'failed';
    comparabilityNote = `Unexpected ${observed.conflictKeys.length} unresolved conflict keys when 0 were expected.`;
    passed = false;
  }

  return {
    passed,
    exactMvrMatch,
    visibleValuesMatch,
    expectedLiveKeyCount: Object.keys(expected.visible).length,
    observedLiveKeyCount: Object.keys(observed.visible).length,
    expectedConflictKeyCount: expected.conflictKeys.length,
    observedConflictKeyCount: observed.conflictKeys.length,
    expectedMultiPutConflictCount: expectedMultiPutConflicts.length,
    observedMultiPutConflictCount: observedMultiPutCount,
    mismatches,
    comparability,
    comparabilityNote,
  };
}
