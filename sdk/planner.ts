import { FolioLibrary, getDefaultLibrary } from "../core/index.ts";
import type { Coverage, Op, Range, Vector } from "./replication.ts";

export interface PlannerOptions {
  lib?: FolioLibrary;
  binding: string;
  policyEpoch: number;
  durableState: { scope: string; vector: Vector; revision: number }[];
  targets: { scope: string; formatEpoch: number; required: Vector | null; manifestRef?: string }[];
  budget: {
    maxSources?: number;
    maxInFlightBytes: number;
    maxStagedBytes: number;
    maxBatchBytes: number;
    maxBatchOps?: number;
    leaseMs?: number;
  };
}
export interface PlannerSource {
  ref: string;
  policyEpoch: number;
  expiresAt: number;
  coverage: (Coverage | (Omit<Coverage, "available"> & { available?: undefined }))[];
  cost?: { setupMs?: number; rttMs?: number; receiveBps?: number; queueMs?: number; sharedBudgetRef?: string };
}
export type PlannerAction =
  | {
      type: "fetch";
      lease: string;
      sourceRef: string;
      scope: string;
      ranges: Range[];
      byteLimit: number;
      expiresAt: number;
    }
  | {
      type: "commit";
      batchRef: string;
      scope: string;
      expectedRevision: number;
      dependencies: Vector;
      ops: Op[];
    }
  | { type: "release"; lease: string; reason: string }
  | { type: "wait"; reason: string; nextWake?: number }
  | { type: "complete"; durableCut: Record<string, Vector> };
export type PlannerEvent =
  | { type: "received"; lease: string; ops: Op[]; bytes: number }
  | { type: "progress"; lease: string; bytes: number }
  | { type: "failed"; lease: string; reason: string }
  | { type: "committed"; batchRef: string; durableRevision: number; applied: Vector }
  | { type: "rebase"; scope: string; revision: number; vector: Vector }
  | { type: "policyChanged"; epoch: number; scope?: string };
export interface PlannerProgress {
  scope: string;
  targetKnown: boolean;
  missingRanges: number;
  activeSources: number;
  inFlightBytes: number;
  stagedBytes: number;
  uniqueAppliedOps: number;
  receivedBytes: number;
  duplicateBytes: number;
  reassignedBytes: number;
  waitReason: string;
  lastDurableAdvance: number;
  phase: string;
}

export function openPlanner({ lib = getDefaultLibrary(), ...config }: PlannerOptions) {
  const h = lib.rawPlannerOpen(config);
  return {
    update(sources: PlannerSource[], now: number) {
      lib.rawPlannerCommand<void>(h, { kind: "update", sources, now });
    },
    next(now: number) {
      return lib.rawPlannerCommand<PlannerAction[]>(h, { kind: "next", now });
    },
    report(event: PlannerEvent, now: number) {
      lib.rawPlannerCommand<void>(h, { kind: "report", event, now });
    },
    progress() {
      return lib.rawPlannerCommand<PlannerProgress[]>(h, { kind: "progress" });
    },
    cancel() {
      lib.rawPlannerCommand<void>(h, { kind: "cancel" });
    },
    close() {
      lib.rawPlannerClose(h);
    },
  };
}
