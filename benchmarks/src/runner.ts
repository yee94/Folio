import { execSync } from 'node:child_process';
import { cpus, totalmem } from 'node:os';
import type {
  BenchmarkProfile,
  BenchmarkReport,
  EngineId,
  EngineWorkloadSummary,
  EnvironmentInfo,
  PairedComparison,
  RoundSample,
  WorkloadId,
  WorkloadResult,
} from './types.ts';
import type { BenchmarkEngine } from './engines/types.ts';
import { ALL_WORKLOAD_IDS, buildWorkload } from './workloads.ts';
import { computeExpectedState, verifyObservedState } from './reference.ts';
import {
  beginResourceCapture,
  computeDistribution,
  createRng,
  endResourceCapture,
  pairedBootstrapSpeedup,
  shuffleWithRng,
  tryGc,
} from './stats.ts';
import { createFolioCoreEngine } from './engines/folio-core.ts';
import { createAutomergeEngine } from './engines/automerge.ts';
import { createLoroEngine } from './engines/loro.ts';
import {
  buildSpec005OneGiBSanityCheck,
  computeAllProfileLowerBounds,
  probeLocalCeilings,
} from './physics.ts';
import { runNetworkEfficiencyMeasurements } from './network.ts';

function safeExec(cmd: string): string {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

export function collectEnvironmentInfo(): EnvironmentInfo {
  const cpuList = cpus();
  const osVersion =
    process.platform === 'darwin'
      ? `${safeExec('sw_vers -productName')} ${safeExec('sw_vers -productVersion')} (${safeExec('sw_vers -buildVersion')})`
      : safeExec('uname -sr');
  const cpuModel =
    process.platform === 'darwin'
      ? safeExec('sysctl -n machdep.cpu.brand_string')
      : cpuList[0]?.model ?? 'unknown';

  return {
    timestamp: new Date().toISOString(),
    gitCommit: safeExec('git rev-parse --short HEAD'),
    platform: process.platform,
    arch: process.arch,
    osVersion,
    cpuModel,
    cpuCores: cpuList.length,
    totalMemoryBytes: totalmem(),
    bunVersion: typeof Bun !== 'undefined' ? Bun.version : process.version,
    cwd: 'benchmarks',
  };
}

export interface RunBenchmarkOptions {
  profile: BenchmarkProfile;
  rounds?: number;
  warmupRounds?: number;
  seed?: number;
  workloads?: WorkloadId[];
  engineIds?: EngineId[];
  includePhysics?: boolean;
  includeNetwork?: boolean;
  onlyPhysics?: boolean;
  onlyNetwork?: boolean;
}

function medianOf(nums: readonly number[]): number {
  return computeDistribution(nums).median;
}

function summarizeEngineSamples(
  engine: BenchmarkEngine,
  roundsRequested: number,
  samples: RoundSample[],
  correctness: EngineWorkloadSummary['correctness'],
): EngineWorkloadSummary {
  if (!engine.meta.available) {
    return {
      engine: engine.meta,
      status: 'unavailable',
      error: engine.meta.unavailableReason,
      roundsRequested,
      roundsCompleted: 0,
      timeoutOrErrorCount: 0,
      totalMs: null,
      opsPerSec: null,
      perOpLatencyMs: null,
      phaseMediansMs: {},
      cpuUserMsMedian: null,
      cpuSystemMsMedian: null,
      peakRssBytes: null,
      medianRssDeltaBytes: null,
      sizes: null,
      correctness: null,
      samples: [],
    };
  }

  const okSamples = samples.filter((s) => !s.error);
  const errorCount = samples.length - okSamples.length;
  if (okSamples.length === 0) {
    return {
      engine: engine.meta,
      status: 'error',
      error: samples[0]?.error ?? 'all_rounds_failed',
      roundsRequested,
      roundsCompleted: 0,
      timeoutOrErrorCount: errorCount,
      totalMs: null,
      opsPerSec: null,
      perOpLatencyMs: null,
      phaseMediansMs: {},
      cpuUserMsMedian: null,
      cpuSystemMsMedian: null,
      peakRssBytes: null,
      medianRssDeltaBytes: null,
      sizes: null,
      correctness,
      samples,
    };
  }

  const totalMsDist = computeDistribution(okSamples.map((s) => s.timings.totalMs));
  const opsPerSecDist = computeDistribution(okSamples.map((s) => s.opsPerSec));
  const allPerOp = okSamples.flatMap((s) => s.perOpLatenciesMs ?? []);
  const perOpDist = allPerOp.length > 0 ? computeDistribution(allPerOp) : null;

  const phaseKeys = [
    'applyMs',
    'encodeMs',
    'decodeMs',
    'mergeMs',
    'snapshotExportMs',
    'snapshotLoadMs',
    'ffiCalls',
    'ffiBytes',
  ] as const;
  const phaseMediansMs: Record<string, number> = {};
  for (const key of phaseKeys) {
    const vals = okSamples
      .map((s) => s.timings[key])
      .filter((v): v is number => typeof v === 'number');
    if (vals.length > 0) {
      phaseMediansMs[key] = medianOf(vals);
    }
  }

  const peakRssBytes = Math.max(...okSamples.map((s) => s.resources.rssAfterBytes));
  return {
    engine: engine.meta,
    status: 'ok',
    roundsRequested,
    roundsCompleted: okSamples.length,
    timeoutOrErrorCount: errorCount,
    totalMs: totalMsDist,
    opsPerSec: opsPerSecDist,
    perOpLatencyMs: perOpDist,
    phaseMediansMs,
    cpuUserMsMedian: medianOf(okSamples.map((s) => s.resources.cpuUserMs)),
    cpuSystemMsMedian: medianOf(okSamples.map((s) => s.resources.cpuSystemMs)),
    peakRssBytes,
    medianRssDeltaBytes: medianOf(okSamples.map((s) => s.resources.rssDeltaBytes)),
    sizes: okSamples[okSamples.length - 1]!.sizes,
    correctness,
    samples,
  };
}

function buildPairedComparisons(
  workloadId: WorkloadId,
  engines: Record<EngineId, EngineWorkloadSummary>,
  seed: number,
): PairedComparison[] {
  const folio = engines['folio-core'];
  const comparators: EngineId[] = ['automerge', 'loro'];
  const isRealtime = workloadId === 'F03-realtime-op';
  const metric: PairedComparison['metric'] = isRealtime ? 'p95LatencyMs' : 'totalMs';

  return comparators.map((compId, idx) => {
    const comp = engines[compId];
    if (!comp || comp.status !== 'ok') {
      return {
        comparatorId: compId,
        comparatorVersion: comp?.engine.version ?? 'unknown',
        metric,
        folioMedian: folio?.totalMs?.median ?? null,
        comparatorMedian: null,
        speedupMedian: null,
        ci95Low: null,
        ci95High: null,
        target100xMet: false,
        verdict: 'unverified',
        reason: `Comparator ${compId} did not complete successfully.`,
      };
    }

    const compMedian = isRealtime
      ? (comp.perOpLatencyMs?.p95 ?? null)
      : (comp.totalMs?.median ?? null);

    if (!folio || folio.status !== 'ok') {
      return {
        comparatorId: compId,
        comparatorVersion: comp.engine.version,
        metric,
        folioMedian: null,
        comparatorMedian: compMedian,
        speedupMedian: null,
        ci95Low: null,
        ci95High: null,
        target100xMet: false,
        verdict: 'unverified',
        reason: `Folio Core unavailable (${folio?.error ?? 'not built'}); standalone comparator baseline recorded only.`,
      };
    }

    if (!folio.correctness?.passed) {
      return {
        comparatorId: compId,
        comparatorVersion: comp.engine.version,
        metric,
        folioMedian: isRealtime ? (folio.perOpLatencyMs?.p95 ?? null) : (folio.totalMs?.median ?? null),
        comparatorMedian: compMedian,
        speedupMedian: null,
        ci95Low: null,
        ci95High: null,
        target100xMet: false,
        verdict: 'incomparable',
        reason: `Folio Core failed correctness verification: ${folio.correctness?.comparabilityNote ?? 'unknown'}`,
      };
    }

    if (comp.correctness?.comparability === 'partial-semantics') {
      // Still compute the real measured speedup ratio for transparency, but mark verdict clearly.
      const fSeries = isRealtime
        ? folio.samples.map((s) => computeDistribution(s.perOpLatenciesMs ?? []).p95)
        : folio.samples.map((s) => s.timings.totalMs);
      const cSeries = isRealtime
        ? comp.samples.map((s) => computeDistribution(s.perOpLatenciesMs ?? []).p95)
        : comp.samples.map((s) => s.timings.totalMs);
      const boot = pairedBootstrapSpeedup(fSeries, cSeries, false, 2000, seed + idx * 101);
      return {
        comparatorId: compId,
        comparatorVersion: comp.engine.version,
        metric,
        folioMedian: isRealtime ? (folio.perOpLatencyMs?.p95 ?? null) : (folio.totalMs?.median ?? null),
        comparatorMedian: compMedian,
        speedupMedian: boot?.median ?? null,
        ci95Low: boot?.ci95Low ?? null,
        ci95High: boot?.ci95High ?? null,
        target100xMet: false,
        verdict: 'incomparable',
        reason: `Semantic boundary mismatch (specs/005 §2): ${comp.correctness.comparabilityNote}`,
      };
    }

    const fSeries = isRealtime
      ? folio.samples.map((s) => computeDistribution(s.perOpLatenciesMs ?? []).p95)
      : folio.samples.map((s) => s.timings.totalMs);
    const cSeries = isRealtime
      ? comp.samples.map((s) => computeDistribution(s.perOpLatenciesMs ?? []).p95)
      : comp.samples.map((s) => s.timings.totalMs);
    const boot = pairedBootstrapSpeedup(fSeries, cSeries, false, 2000, seed + idx * 101);

    const folioMed = isRealtime
      ? (folio.perOpLatencyMs?.p95 ?? null)
      : (folio.totalMs?.median ?? null);
    const met = boot !== null && boot.ci95Low >= 100;

    return {
      comparatorId: compId,
      comparatorVersion: comp.engine.version,
      metric,
      folioMedian: folioMed,
      comparatorMedian: compMedian,
      speedupMedian: boot?.median ?? null,
      ci95Low: boot?.ci95Low ?? null,
      ci95High: boot?.ci95High ?? null,
      target100xMet: met,
      verdict: met ? 'pass' : 'fail_below_100x',
      reason: met
        ? `Paired bootstrap 95% CI lower bound (${boot!.ci95Low.toFixed(2)}x) >= 100x.`
        : `Paired bootstrap 95% CI [${boot?.ci95Low.toFixed(2) ?? 'n/a'}x, ${boot?.ci95High.toFixed(2) ?? 'n/a'}x] (median ${boot?.median.toFixed(2) ?? 'n/a'}x) is below 100x acceptance threshold.`,
    };
  });
}

export async function runBenchmarks(opts: RunBenchmarkOptions): Promise<BenchmarkReport> {
  const seed = opts.seed ?? 2026005;
  const defaultRounds = opts.profile === 'quick' ? 3 : 10;
  const rounds = opts.rounds ?? defaultRounds;
  const warmupRounds = opts.warmupRounds ?? (opts.profile === 'quick' ? 1 : 2);
  const env = collectEnvironmentInfo();

  const allEngines: BenchmarkEngine[] = [
    await createFolioCoreEngine(),
    createAutomergeEngine(),
    createLoroEngine(),
  ];
  const selectedEngineSet = new Set<EngineId>(
    opts.engineIds ?? ['folio-core', 'automerge', 'loro'],
  );
  const engines = allEngines.filter((e) => selectedEngineSet.has(e.meta.id));

  let physics: BenchmarkReport['physics'];
  if (opts.includePhysics || opts.onlyPhysics) {
    const localCeiling = await probeLocalCeilings();
    physics = {
      localCeiling,
      spec005SanityCheck1GiB: buildSpec005OneGiBSanityCheck(
        localCeiling.diskFsyncWriteBytesPerSec,
      ),
    };
  }

  let networkEfficiency: BenchmarkReport['networkEfficiency'];
  if (opts.includeNetwork || opts.onlyNetwork) {
    networkEfficiency = await runNetworkEfficiencyMeasurements({
      diskFsyncWriteBytesPerSec: physics?.localCeiling.diskFsyncWriteBytesPerSec,
      rounds: opts.profile === 'quick' ? 3 : 5,
    });
  }

  const workloadResults: WorkloadResult[] = [];
  if (!opts.onlyPhysics && !opts.onlyNetwork) {
    const workloadIds = opts.workloads ?? [...ALL_WORKLOAD_IDS];
    const orderRng = createRng(seed ^ 0x9e3779b9);

    for (const wId of workloadIds) {
      const spec = buildWorkload(wId, opts.profile, seed);
      const expectedState = computeExpectedState(spec);
      const availableEngines = engines.filter((e) => e.meta.available);

      // Warmup rounds (not recorded)
      for (let w = 0; w < warmupRounds; w++) {
        for (const engine of availableEngines) {
          try {
            engine.run(spec);
          } catch {
            // Warmup errors will be surfaced cleanly in measured rounds
          }
        }
      }

      const samplesByEngine = new Map<EngineId, RoundSample[]>();
      const correctnessByEngine = new Map<EngineId, EngineWorkloadSummary['correctness']>();
      for (const engine of engines) {
        samplesByEngine.set(engine.meta.id, []);
        correctnessByEngine.set(engine.meta.id, null);
      }

      // Paired randomized rounds (specs/005 §4.5)
      for (let r = 0; r < rounds; r++) {
        const order = shuffleWithRng(availableEngines, orderRng);
        for (let pos = 0; pos < order.length; pos++) {
          const engine = order[pos]!;
          tryGc();
          const errResStart = beginResourceCapture();
          try {
            const out = engine.run(spec);
            const opsPerSec =
              out.timings.totalMs > 0
                ? (spec.measuredOpCount / out.timings.totalMs) * 1000
                : 0;
            samplesByEngine.get(engine.meta.id)!.push({
              round: r + 1,
              executionOrder: pos + 1,
              timings: out.timings,
              opsPerSec,
              perOpLatenciesMs: out.perOpLatenciesMs,
              resources: out.resources,
              sizes: out.sizes,
            });
            // Verify correctness on first round (and always overwrite if any subsequent round fails)
            const check = verifyObservedState(expectedState, out.observed, engine.meta);
            const prev = correctnessByEngine.get(engine.meta.id);
            if (!prev || !check.passed) {
              correctnessByEngine.set(engine.meta.id, check);
            }
          } catch (err) {
            const resources = endResourceCapture(errResStart);
            samplesByEngine.get(engine.meta.id)!.push({
              round: r + 1,
              executionOrder: pos + 1,
              timings: { totalMs: 0 },
              opsPerSec: 0,
              resources,
              sizes: {
                logicalPayloadBytes: spec.measuredLogicalBytes,
                snapshotBytes: null,
                shallowSnapshotBytes: null,
                deltaWireBytes: null,
                totalWireBytes: 0,
                controlOverheadBytes: 0,
                wireAmplification: 0,
                encodingNote: 'failed',
              },
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      const summaries = {} as Record<EngineId, EngineWorkloadSummary>;
      for (const engine of allEngines) {
        const samples = samplesByEngine.get(engine.meta.id) ?? [];
        summaries[engine.meta.id] = summarizeEngineSamples(
          engine,
          rounds,
          samples,
          correctnessByEngine.get(engine.meta.id) ?? null,
        );
      }

      const comparisons = buildPairedComparisons(wId, summaries, seed + wId.length * 17);

      // Compute physical lower bounds for transmitting this workload's minimum wire bytes
      const okComps = (['automerge', 'loro'] as EngineId[])
        .map((id) => summaries[id])
        .filter((s): s is EngineWorkloadSummary => s?.status === 'ok' && s.sizes !== null);
      const minWireBytes =
        okComps.length > 0
          ? Math.min(...okComps.map((s) => s.sizes!.totalWireBytes))
          : spec.measuredLogicalBytes;
      const fastestCompMs =
        okComps.length > 0
          ? Math.min(...okComps.map((s) => s.totalMs?.median ?? Infinity))
          : null;
      const serialRtts = wId === 'F03-realtime-op' ? spec.measuredOpCount : 1;

      const physicalLowerBounds = computeAllProfileLowerBounds(minWireBytes, serialRtts, {
        diskFsyncWriteBytesPerSec: physics?.localCeiling.diskFsyncWriteBytesPerSec,
        fastestComparatorMs: fastestCompMs && Number.isFinite(fastestCompMs) ? fastestCompMs : null,
      });

      const { baseBatches: _b, measuredBatches: _m, ...workloadMeta } = spec;
      workloadResults.push({
        workload: workloadMeta,
        engines: summaries,
        comparisons,
        physicalLowerBounds,
      });
    }
  }

  // Honest gaps & overall acceptance judgment (specs/005 §1 & §5)
  const folioEngine = allEngines.find((e) => e.meta.id === 'folio-core')!;
  const honestGaps: string[] = [];
  if (!folioEngine.meta.available) {
    honestGaps.push(
      `Folio Core native library unavailable: ${folioEngine.meta.unavailableReason}. Only standalone comparator baselines (Automerge ${allEngines[1]!.meta.version}, Loro ${allEngines[2]!.meta.version}), physical lower bounds, and loopback HTTP network efficiency were measured.`,
    );
  }
  if (opts.profile !== 'acceptance-scale') {
    honestGaps.push(
      `Profile "${opts.profile}" uses scaled in-memory kernel workloads for fast reproducible baseline tracking; full specs/005 acceptance requires 100k Markdown / 1M SQLite objects (F01/F02), 1,000+ realtime ops/round (F03), 5-min sustained throughput (F04), 1 GiB real link transfers (F05), and 30-min idle tests (F06).`,
    );
  }
  honestGaps.push(
    'External end-to-end comparators not yet integrated in this standalone kernel harness: Runmark PeerStore, Syncthing, Obsidian Sync, restic/Borg, and full multi-tenant/cross-language host suites (F07, F08 across Swift/Kotlin/Yuri/Runmark).',
  );
  honestGaps.push(
    'In F04 (concurrent hotspot conflicts), Loro LoroMap uses LWW semantics and drops losing concurrent branches on unresolved conflict keys; marked partial-semantics per specs/005 §2 rather than silently equated with MVR.',
  );

  let overallAcceptanceStatus: BenchmarkReport['overallAcceptanceStatus'] = 'unverified';
  let overallAcceptanceReason =
    'Unverified: Folio Core native library is not yet available or full specs/005 acceptance workloads/comparators are incomplete.';

  if (folioEngine.meta.available && workloadResults.length > 0) {
    const anyFailed = workloadResults.some((w) =>
      w.comparisons.some((c) => c.verdict === 'fail_below_100x' || c.verdict === 'fail_bandwidth_bound'),
    );
    if (anyFailed) {
      overallAcceptanceStatus = 'failed';
      overallAcceptanceReason =
        'Failed: Folio Core did not reach the specs/005 >= 100x 95% CI lower bound on one or more verified kernel comparators (and full end-to-end acceptance items remain unverified).';
    } else {
      overallAcceptanceStatus = 'unverified';
      overallAcceptanceReason =
        'Unverified: Kernel subset ran, but full specs/005 end-to-end workloads (F01-F08 at full scale, 3 network profiles, and remaining comparators) are not yet complete.';
    }
  }

  return {
    schemaVersion: '1.0.0',
    specRef: 'specs/005-性能极限与最终验收.md',
    overallAcceptanceStatus,
    overallAcceptanceReason,
    profile: opts.profile,
    rounds,
    warmupRounds,
    seed,
    environment: env,
    registeredEngines: allEngines.map((e) => e.meta),
    workloads: workloadResults,
    physics,
    networkEfficiency,
    honestGaps,
  };
}

function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`;
  if (v >= 10) return `${v.toFixed(2)} ms`;
  return `${v.toFixed(3)} ms`;
}

function fmtBytes(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MiB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${Math.round(v)} B`;
}

function fmtOps(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return `${Math.round(v).toLocaleString('en-US')} op/s`;
}

export function formatMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push('# Folio Benchmarks Baseline Report (specs/005)');
  lines.push('');
  lines.push(`- **Overall Acceptance Status**: \`${report.overallAcceptanceStatus}\` — ${report.overallAcceptanceReason}`);
  lines.push(`- **Timestamp**: ${report.environment.timestamp}`);
  lines.push(`- **Git Commit**: \`${report.environment.gitCommit}\``);
  lines.push(
    `- **Host**: ${report.environment.cpuModel} (${report.environment.cpuCores} cores, ${(report.environment.totalMemoryBytes / 1024 ** 3).toFixed(0)} GiB RAM), ${report.environment.osVersion}, Bun ${report.environment.bunVersion}`,
  );
  lines.push(
    `- **Protocol**: profile=\`${report.profile}\`, rounds=${report.rounds} (paired randomized order), warmup=${report.warmupRounds}, seed=${report.seed}`,
  );
  lines.push('');

  lines.push('## Registered Engines');
  lines.push('');
  lines.push('| Engine | Version | Available | Concurrency Model | Notes |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const e of report.registeredEngines) {
    lines.push(
      `| ${e.name} (\`${e.id}\`) | \`${e.version}\` | ${e.available ? 'yes' : 'no'} | \`${e.concurrencyModel}\` | ${e.available ? e.notes : (e.unavailableReason ?? e.notes)} |`,
    );
  }
  lines.push('');

  if (report.workloads.length > 0) {
    lines.push('## Kernel Workload Baselines');
    lines.push('');
    for (const w of report.workloads) {
      lines.push(`### ${w.workload.id} (${w.workload.specRef})`);
      lines.push('');
      lines.push(`${w.workload.title} — ${w.workload.measuredOpCount} measured ops, logical payload ${fmtBytes(w.workload.measuredLogicalBytes)}, seed=${w.workload.seed}.`);
      lines.push('');
      lines.push(
        '| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |',
      );
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const id of ['folio-core', 'automerge', 'loro'] as EngineId[]) {
        const s = w.engines[id];
        if (!s) continue;
        if (s.status !== 'ok') {
          lines.push(
            `| \`${id}\` | \`${s.status}\` | n/a | n/a | n/a | n/a | n/a | n/a | n/a | ${s.error ?? 'n/a'} |`,
          );
          continue;
        }
        const wireStr = s.sizes
          ? `${fmtBytes(s.sizes.totalWireBytes)} (${s.sizes.wireAmplification.toFixed(2)}x)`
          : 'n/a';
        const cpuStr = `${fmtMs(s.cpuUserMsMedian)} / ${fmtMs(s.cpuSystemMsMedian)}`;
        const corrStr = s.correctness
          ? `${s.correctness.comparability} (live ${s.correctness.observedLiveKeyCount}/${s.correctness.expectedLiveKeyCount}, conflicts ${s.correctness.observedConflictKeyCount}/${s.correctness.expectedConflictKeyCount})`
          : 'n/a';
        lines.push(
          `| \`${id}\` | \`ok\` (${s.roundsCompleted}/${s.roundsRequested}) | ${fmtMs(s.totalMs?.median)} | ${fmtMs(s.totalMs?.p95)} | ${fmtMs(s.perOpLatencyMs?.p95)} | ${fmtOps(s.opsPerSec?.median)} | ${wireStr} | ${cpuStr} | ${fmtBytes(s.peakRssBytes)} | ${corrStr} |`,
        );
      }
      lines.push('');

      // Paired comparisons
      lines.push('| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const c of w.comparisons) {
        const speedupStr =
          c.speedupMedian !== null
            ? `${c.speedupMedian.toFixed(2)}x [${c.ci95Low?.toFixed(2) ?? 'n/a'}x, ${c.ci95High?.toFixed(2) ?? 'n/a'}x]`
            : 'n/a';
        lines.push(
          `| \`${c.comparatorId}@${c.comparatorVersion}\` | \`${c.metric}\` | ${fmtMs(c.folioMedian)} | ${fmtMs(c.comparatorMedian)} | ${speedupStr} | \`${c.verdict}\`: ${c.reason} |`,
        );
      }
      lines.push('');

      if (w.physicalLowerBounds.length > 0) {
        const lbParts = w.physicalLowerBounds.map(
          (b) =>
            `${b.profile.id.toUpperCase()} >= ${fmtMs(b.overlappedLowerBoundMs)} (tx ${fmtMs(b.txLowerBoundMs)}, rtt ${fmtMs(b.rttLowerBoundMs)}${b.bandwidthBoundAt100x ? ', 100x physics-bound' : ''})`,
        );
        lines.push(`- **Link Lower Bounds (min comparator wire bytes)**: ${lbParts.join(' | ')}`);
        lines.push('');
      }
    }
  }

  if (report.physics) {
    lines.push('## Physical Ceilings & Link Lower Bounds (specs/005 §5)');
    lines.push('');
    const c = report.physics.localCeiling;
    lines.push('### Measured Local Hardware Ceilings');
    lines.push('');
    lines.push('| Probe | Measured Value |');
    lines.push('| --- | --- |');
    lines.push(`| Loopback HTTP Throughput (${fmtBytes(c.probePayloadBytes)} PUT x4) | ${c.loopbackHttpThroughputMiBPerSec.toFixed(1)} MiB/s |`);
    lines.push(`| Loopback HTTP RTT (30 pings) | P50 ${fmtMs(c.loopbackHttpRttMs.p50)}, P95 ${fmtMs(c.loopbackHttpRttMs.p95)}, Max ${fmtMs(c.loopbackHttpRttMs.max)} |`);
    lines.push(`| Disk Sequential Write (${fmtBytes(c.probePayloadBytes)}) | ${c.diskSequentialWriteMiBPerSec.toFixed(1)} MiB/s |`);
    lines.push(`| Disk fsync Write (${fmtBytes(c.probePayloadBytes)}) | ${c.diskFsyncWriteMiBPerSec.toFixed(1)} MiB/s |`);
    lines.push('');

    lines.push('### specs/005 §5 Sanity Check: 1 GiB Incompressible Fresh Receive (vs 10s comparator)');
    lines.push('');
    lines.push('| Network Profile | Wire Lower Bound | RTT Bound | Disk fsync Bound | Overlapped Bound | Max Speedup vs 10s | 100x Bandwidth-Bound? |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const b of report.physics.spec005SanityCheck1GiB) {
      lines.push(
        `| ${b.profile.label} | ${fmtMs(b.txLowerBoundMs)} | ${fmtMs(b.rttLowerBoundMs)} | ${fmtMs(b.diskLowerBoundMs)} | ${fmtMs(b.overlappedLowerBoundMs)} | ${b.maxTheoreticalSpeedupVsFastestComparator?.toFixed(2) ?? 'n/a'}x | ${b.bandwidthBoundAt100x ? 'YES (physics-bound)' : 'no'} |`,
      );
    }
    lines.push('');
  }

  if (report.networkEfficiency && report.networkEfficiency.length > 0) {
    lines.push('## Loopback HTTP Network Efficiency (Folio Block Protocol)');
    lines.push('');
    lines.push(`- **Transport Mode**: \`${report.networkEfficiency[0]!.transportMode}\``);
    lines.push('');
    lines.push('| Scenario | Logical Payload | Total Wire (Body + Est. Headers) | Requests / RTTs | Loopback Median | Effective Payload Rate | WAN (100M/40ms) Bound | Notes |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const n of report.networkEfficiency) {
      const wan = n.projectedProfiles.find((p) => p.profile.id === 'wan');
      lines.push(
        `| \`${n.scenarioId}\` | ${fmtBytes(n.logicalPayloadBytes)} | ${fmtBytes(n.totalWireBytes)} (${fmtBytes(n.httpBodyBytes)} + ${fmtBytes(n.estimatedHttpHeaderBytes)}) | ${n.httpRequests} / ${n.serialRoundTrips} | ${fmtMs(n.durationMs.median)} | ${n.effectivePayloadMiBPerSec.toFixed(1)} MiB/s | ${fmtMs(wan?.serializedLowerBoundMs)} | ${n.notes} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Honest Gaps & Acceptance Blockers');
  lines.push('');
  for (const g of report.honestGaps) {
    lines.push(`- ${g}`);
  }
  lines.push('');
  return lines.join('\n');
}
