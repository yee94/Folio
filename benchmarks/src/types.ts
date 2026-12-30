import type { Op, State } from '../../sdk/types.ts';

export type { Op, State };

export type BenchmarkProfile = 'quick' | 'standard' | 'acceptance-scale';

export type EngineId = 'folio-core' | 'automerge' | 'loro';

export type WorkloadId =
  | 'F01-init-snapshot'
  | 'F02-mixed-delta'
  | 'F03-realtime-op'
  | 'F04-hotspot-concurrent'
  | 'F06-protocol-batch';

export interface EngineMetadata {
  id: EngineId;
  name: string;
  version: string;
  available: boolean;
  unavailableReason?: string;
  bindingPath: string;
  concurrencyModel: 'mvr-with-delete-tips' | 'mvr-add-wins' | 'lww-map';
  notes: string;
}

export interface ActorBatch {
  actor: string;
  phase: 'base' | 'delta' | 'concurrent' | 'resolve' | 'realtime';
  ops: Op[];
}

export interface WorkloadSpec {
  id: WorkloadId;
  specRef: string;
  title: string;
  profile: BenchmarkProfile;
  scaleNote: string;
  seed: number;
  scope: string;
  actors: string[];
  /** Base operations executed before the measured delta/merge phase (if applicable). */
  baseBatches: ActorBatch[];
  /** Measured operations executed in the timed phase. */
  measuredBatches: ActorBatch[];
  /** Total logical payload bytes across measured ops (key + value UTF-8). */
  measuredLogicalBytes: number;
  /** Total logical payload bytes across final materialized live state. */
  finalLogicalBytes: number;
  /** Total operation count in measured phase. */
  measuredOpCount: number;
  /** Total operation count including history (base + measured). */
  totalOpCount: number;
  /** Extra metadata (e.g., hot key ratio, payload size). */
  params: Record<string, number | string | boolean>;
}

export interface ResourceSample {
  cpuUserMs: number;
  cpuSystemMs: number;
  rssBeforeBytes: number;
  rssAfterBytes: number;
  rssDeltaBytes: number;
  heapBeforeBytes: number;
  heapAfterBytes: number;
  heapDeltaBytes: number;
  externalAfterBytes: number;
}

export interface SizeMetrics {
  logicalPayloadBytes: number;
  snapshotBytes: number | null;
  shallowSnapshotBytes: number | null;
  deltaWireBytes: number | null;
  totalWireBytes: number;
  controlOverheadBytes: number;
  wireAmplification: number;
  encodingNote: string;
}

export interface PhaseTimingsMs {
  totalMs: number;
  applyMs?: number;
  encodeMs?: number;
  decodeMs?: number;
  mergeMs?: number;
  snapshotExportMs?: number;
  snapshotLoadMs?: number;
  ffiCalls?: number;
  ffiBytes?: number;
}

export interface RoundSample {
  round: number;
  executionOrder: number;
  timings: PhaseTimingsMs;
  opsPerSec: number;
  perOpLatenciesMs?: number[];
  resources: ResourceSample;
  sizes: SizeMetrics;
  error?: string;
}

export interface DistributionStats {
  count: number;
  min: number;
  p50: number;
  median: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  stddev: number;
}

export interface ObservedState {
  /** Visible key -> deterministic winner value (or null/absent if deleted). */
  visible: Record<string, string>;
  /** Full concurrent tips per key (including deletes as kind='delete' when engine exposes them). */
  tips?: Record<string, Array<{ kind: 'put' | 'delete' | 'resolve'; value: string; actor?: string; seq?: number }>>;
  /** Keys where the engine reports >1 concurrent conflicting values. */
  conflictKeys: string[];
  /** Optional version vector when engine exposes actor->seq counters. */
  vector?: Record<string, number>;
}

export interface CorrectnessReport {
  passed: boolean;
  exactMvrMatch: boolean;
  visibleValuesMatch: boolean;
  expectedLiveKeyCount: number;
  observedLiveKeyCount: number;
  expectedConflictKeyCount: number;
  observedConflictKeyCount: number;
  expectedMultiPutConflictCount: number;
  observedMultiPutConflictCount: number;
  mismatches: string[];
  comparability: 'comparable' | 'partial-semantics' | 'failed';
  comparabilityNote: string;
}

export interface EngineWorkloadSummary {
  engine: EngineMetadata;
  status: 'ok' | 'unavailable' | 'error';
  error?: string;
  roundsRequested: number;
  roundsCompleted: number;
  timeoutOrErrorCount: number;
  totalMs: DistributionStats | null;
  opsPerSec: DistributionStats | null;
  perOpLatencyMs: DistributionStats | null;
  phaseMediansMs: Record<string, number>;
  cpuUserMsMedian: number | null;
  cpuSystemMsMedian: number | null;
  peakRssBytes: number | null;
  medianRssDeltaBytes: number | null;
  sizes: SizeMetrics | null;
  correctness: CorrectnessReport | null;
  samples: RoundSample[];
}

export interface PairedComparison {
  comparatorId: EngineId;
  comparatorVersion: string;
  metric: 'totalMs' | 'p95LatencyMs' | 'opsPerSec';
  folioMedian: number | null;
  comparatorMedian: number | null;
  speedupMedian: number | null;
  ci95Low: number | null;
  ci95High: number | null;
  target100xMet: boolean;
  verdict:
    | 'pass'
    | 'fail_below_100x'
    | 'fail_bandwidth_bound'
    | 'unverified'
    | 'incomparable';
  reason: string;
}

export interface WorkloadResult {
  workload: Omit<WorkloadSpec, 'baseBatches' | 'measuredBatches'>;
  engines: Record<EngineId, EngineWorkloadSummary>;
  comparisons: PairedComparison[];
  physicalLowerBounds: LinkLowerBoundEstimate[];
}

export interface NetworkProfile {
  id: 'lan' | 'wan' | 'weak';
  label: string;
  bandwidthBitsPerSec: number;
  rttMs: number;
  packetLossRate: number;
}

export interface LocalCeilingProbe {
  loopbackHttpThroughputBytesPerSec: number;
  loopbackHttpThroughputMiBPerSec: number;
  loopbackHttpRttMs: DistributionStats;
  diskSequentialWriteBytesPerSec: number;
  diskSequentialWriteMiBPerSec: number;
  diskFsyncWriteBytesPerSec: number;
  diskFsyncWriteMiBPerSec: number;
  probePayloadBytes: number;
}

export interface LinkLowerBoundEstimate {
  profile: NetworkProfile;
  wireBytes: number;
  serialRoundTrips: number;
  txLowerBoundMs: number;
  rttLowerBoundMs: number;
  lossPenaltyFactor: number;
  diskLowerBoundMs: number;
  overlappedLowerBoundMs: number;
  serializedLowerBoundMs: number;
  /** Given a comparator duration, maximum theoretically achievable speedup before violating physics. */
  maxTheoreticalSpeedupVsFastestComparator: number | null;
  bandwidthBoundAt100x: boolean | null;
}

export interface NetworkEfficiencyMeasurement {
  scenarioId: string;
  specRef: string;
  transportMode: 'real-folio-server+crypto' | 'fallback-contract-loopback';
  description: string;
  logicalPayloadBytes: number;
  httpBodyBytes: number;
  estimatedHttpHeaderBytes: number;
  totalWireBytes: number;
  controlOverheadBytes: number;
  payloadEfficiencyRatio: number;
  httpRequests: number;
  serialRoundTrips: number;
  durationMs: DistributionStats;
  effectivePayloadMiBPerSec: number;
  projectedProfiles: LinkLowerBoundEstimate[];
  notes: string;
}

export interface EnvironmentInfo {
  timestamp: string;
  gitCommit: string;
  platform: string;
  arch: string;
  osVersion: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryBytes: number;
  bunVersion: string;
  cwd: string;
}

export interface BenchmarkReport {
  schemaVersion: '1.0.0';
  specRef: 'specs/005-性能极限与最终验收.md';
  overallAcceptanceStatus: 'unverified' | 'failed' | 'passed';
  overallAcceptanceReason: string;
  profile: BenchmarkProfile;
  rounds: number;
  warmupRounds: number;
  seed: number;
  environment: EnvironmentInfo;
  registeredEngines: EngineMetadata[];
  workloads: WorkloadResult[];
  physics?: {
    localCeiling: LocalCeilingProbe;
    spec005SanityCheck1GiB: LinkLowerBoundEstimate[];
  };
  networkEfficiency?: NetworkEfficiencyMeasurement[];
  honestGaps: string[];
}
