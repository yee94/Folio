import type {
  EngineMetadata,
  ObservedState,
  PhaseTimingsMs,
  ResourceSample,
  SizeMetrics,
  WorkloadSpec,
} from '../types.ts';

export interface SingleRunOutput {
  timings: PhaseTimingsMs;
  perOpLatenciesMs?: number[];
  resources: ResourceSample;
  sizes: SizeMetrics;
  observed: ObservedState;
}

export interface BenchmarkEngine {
  readonly meta: EngineMetadata;
  /** Execute one complete round of the workload and return timings, wire sizes, and final observed state. */
  run(workload: WorkloadSpec): SingleRunOutput;
}
