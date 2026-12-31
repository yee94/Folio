import { describe, expect, test } from 'bun:test';
import {
  ALL_WORKLOAD_IDS,
  buildWorkload,
} from '../src/workloads.ts';
import {
  computeExpectedState,
  createEmptyState,
  oracleReduce,
  stateToObserved,
  verifyObservedState,
} from '../src/reference.ts';
import {
  computeDistribution,
  pairedBootstrapSpeedup,
} from '../src/stats.ts';
import { createAutomergeEngine } from '../src/engines/automerge.ts';
import { createLoroEngine } from '../src/engines/loro.ts';
import { createFolioCoreEngine } from '../src/engines/folio-core.ts';
import {
  buildSpec005OneGiBSanityCheck,
  computeLinkLowerBound,
  probeLocalCeilings,
  SPEC_005_NETWORK_PROFILES,
} from '../src/physics.ts';
import { runNetworkEfficiencyMeasurements } from '../src/network.ts';
import { runBenchmarks } from '../src/runner.ts';

describe('reference oracle MVR semantics (CONTRACT.md)', () => {
  test('retains concurrent put and delete tips in deterministic (actor, seq) order and resolves explicitly', () => {
    let st = createEmptyState('s1');
    st = oracleReduce(st, [
      { scope: 's1', actor: 'a1', seq: 1, deps: {}, key: 'k1', kind: 'put', value: 'base' },
    ]);
    // Concurrent delete by a2 and put by a1
    st = oracleReduce(st, [
      { scope: 's1', actor: 'a2', seq: 1, deps: { a1: 1 }, key: 'k1', kind: 'delete', value: '' },
      { scope: 's1', actor: 'a1', seq: 2, deps: { a1: 1 }, key: 'k1', kind: 'put', value: 'edit' },
    ]);
    expect(st.heads.k1).toHaveLength(2);
    expect(st.heads.k1![0]!.actor).toBe('a1');
    expect(st.heads.k1![1]!.actor).toBe('a2');
    // Delete + put concurrent hides main visible value per specs/001 D3
    const obs = stateToObserved(st);
    expect(obs.visible.k1).toBeUndefined();
    expect(obs.conflictKeys).toEqual(['k1']);

    // Explicit resolve observing both branches collapses heads to 1
    st = oracleReduce(st, [
      {
        scope: 's1',
        actor: 'a1',
        seq: 3,
        deps: { a1: 2, a2: 1 },
        key: 'k1',
        kind: 'resolve',
        value: 'restored',
      },
    ]);
    expect(st.heads.k1).toHaveLength(1);
    expect(st.heads.k1![0]!.value).toBe('restored');
    expect(stateToObserved(st).visible.k1).toBe('restored');
    expect(stateToObserved(st).conflictKeys).toEqual([]);
  });

  test('rejects missing causal dependencies and cross-scope ops', () => {
    const empty = createEmptyState('s1');
    expect(() =>
      oracleReduce(empty, [
        { scope: 's2', actor: 'a1', seq: 1, deps: {}, key: 'k', kind: 'put', value: 'x' },
      ]),
    ).toThrow('cross_scope_op');

    expect(() =>
      oracleReduce(empty, [
        { scope: 's1', actor: 'a1', seq: 2, deps: { a1: 1 }, key: 'k', kind: 'put', value: 'x' },
      ]),
    ).toThrow('missing_dependency');
  });
});

describe('deterministic workloads & stats', () => {
  test('same seed produces byte-identical workloads', () => {
    for (const id of ALL_WORKLOAD_IDS) {
      const a = buildWorkload(id, 'quick', 12345);
      const b = buildWorkload(id, 'quick', 12345);
      expect(a).toEqual(b);
    }
  });

  test('distribution and paired bootstrap CI behave accurately', () => {
    const dist = computeDistribution([10, 20, 30, 40, 50]);
    expect(dist.min).toBe(10);
    expect(dist.median).toBe(30);
    expect(dist.max).toBe(50);

    // Exact 100x speedup (comparator=100, folio=1)
    const folio = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
    const comp = [100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
    const boot = pairedBootstrapSpeedup(folio, comp, false, 500, 42);
    expect(boot).not.toBeNull();
    expect(boot!.median).toBe(100);
    expect(boot!.ci95Low).toBe(100);
    expect(boot!.ci95High).toBe(100);
  });
});

describe('community comparators & folio-core probe correctness', () => {
  const automerge = createAutomergeEngine();
  const loro = createLoroEngine();

  test('Automerge passes correctness on all 5 kernel workloads (including F04 multi-value conflict retention)', () => {
    for (const id of ALL_WORKLOAD_IDS) {
      const spec = buildWorkload(id, 'quick', 2026005);
      const expected = computeExpectedState(spec);
      const out = automerge.run(spec);
      const report = verifyObservedState(expected, out.observed, automerge.meta);
      expect(report.passed).toBe(true);
      expect(report.comparability).toBe('comparable');
      expect(out.sizes.totalWireBytes).toBeGreaterThan(0);
      if (id === 'F04-hotspot-concurrent') {
        expect(report.observedMultiPutConflictCount).toBe(report.expectedMultiPutConflictCount);
        expect(report.observedMultiPutConflictCount).toBeGreaterThan(0);
      }
    }
  });

  test('Loro converges on all workloads and honestly flags partial-semantics on F04 unresolved MVR conflicts', () => {
    for (const id of ALL_WORKLOAD_IDS) {
      const spec = buildWorkload(id, 'quick', 2026005);
      const expected = computeExpectedState(spec);
      const out = loro.run(spec);
      const report = verifyObservedState(expected, out.observed, loro.meta);
      expect(report.passed).toBe(true);
      expect(out.sizes.totalWireBytes).toBeGreaterThan(0);
      if (id === 'F04-hotspot-concurrent') {
        expect(report.comparability).toBe('partial-semantics');
        expect(report.observedConflictKeyCount).toBe(0);
      } else {
        expect(report.comparability).toBe('comparable');
      }
    }
  });

  test('Folio Core engine probes actual core/index.ts honestly (passes exact MVR if built, else unavailable)', async () => {
    const folio = await createFolioCoreEngine();
    if (!folio.meta.available) {
      expect(folio.meta.unavailableReason).toBeTruthy();
      expect(() => folio.run(buildWorkload('F06-protocol-batch', 'quick'))).toThrow();
    } else {
      for (const id of ALL_WORKLOAD_IDS) {
        const spec = buildWorkload(id, 'quick', 2026005);
        const expected = computeExpectedState(spec);
        const out = folio.run(spec);
        const report = verifyObservedState(expected, out.observed, folio.meta);
        expect(report.passed).toBe(true);
        expect(report.exactMvrMatch).toBe(true);
      }
    }
  });
});

describe('physical lower bounds & network efficiency harness', () => {
  test('reproduces exact specs/005 §5 1 GiB LAN lower bound (~8.59 s, max speedup ~1.16x vs 10s)', () => {
    const bounds = buildSpec005OneGiBSanityCheck();
    const lan = bounds.find((b) => b.profile.id === 'lan')!;
    expect(lan.txLowerBoundMs).toBeCloseTo(8589.934592, 2);
    expect(lan.maxTheoreticalSpeedupVsFastestComparator).toBeCloseTo(1.16415, 3);
    expect(lan.bandwidthBoundAt100x).toBe(true);

    // Check weak network loss penalty factor (1% loss -> 1/0.99)
    const weak = computeLinkLowerBound(SPEC_005_NETWORK_PROFILES[2]!, 1024 * 1024, 2);
    expect(weak.lossPenaltyFactor).toBeCloseTo(1 / 0.99, 6);
    expect(weak.rttLowerBoundMs).toBe(300);
  });

  test('local hardware ceiling probe measures real loopback HTTP and disk fsync throughput', async () => {
    const probe = await probeLocalCeilings(1024 * 1024); // 1 MiB for fast test
    expect(probe.loopbackHttpThroughputMiBPerSec).toBeGreaterThan(1);
    expect(probe.loopbackHttpRttMs.count).toBe(30);
    expect(probe.diskSequentialWriteMiBPerSec).toBeGreaterThan(1);
    expect(probe.diskFsyncWriteMiBPerSec).toBeGreaterThan(0.1);
  });

  test('network efficiency loopback harness runs cleanly and proves 0 retransmit bytes on resume', async () => {
    const metrics = await runNetworkEfficiencyMeasurements({ rounds: 2 });
    expect(metrics.length).toBe(6);

    const unbatched = metrics.find((m) => m.scenarioId === 'NET-P04-unbatched-100ops')!;
    const batched = metrics.find((m) => m.scenarioId === 'NET-P04-batched-100ops')!;
    expect(batched.httpRequests).toBe(1);
    expect(unbatched.httpRequests).toBe(100);
    expect(batched.totalWireBytes).toBeLessThan(unbatched.totalWireBytes / 5);
    expect(batched.transportMode).toBe('native-file-journals+folio-server');

    const resumeIncomp = metrics.find((m) => m.scenarioId === 'NET-F05-resume-4MiB-incompressible')!;
    expect(resumeIncomp.httpRequests).toBe(9); // Eight GETs and one listing
    expect(resumeIncomp.notes).toContain('retransmitted bytes = 0');
  }, 60000);

  test('end-to-end runner produces structured report with honest acceptance status', async () => {
    const report = await runBenchmarks({
      profile: 'quick',
      rounds: 2,
      warmupRounds: 1,
      workloads: ['F02-mixed-delta', 'F04-hotspot-concurrent'],
      includePhysics: false,
      includeNetwork: false,
    });
    expect(report.schemaVersion).toBe('1.0.0');
    expect(report.workloads).toHaveLength(2);
    expect(report.overallAcceptanceStatus).not.toBe('passed');
    expect(report.honestGaps.length).toBeGreaterThan(0);
  });
});
