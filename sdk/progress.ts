import type { Change } from "./types";

type Stage =
  | "prepare"
  | "scan"
  | "list"
  | "bootstrap"
  | "receive"
  | "send"
  | "snapshot"
  | "finalize";
type State = "running" | "completed" | "partial" | "failed" | "cancelled";
type Action =
  | "accepted"
  | "deferred"
  | "download"
  | "upload"
  | "reuse"
  | "manifest"
  | "verify"
  | "merge"
  | "apply"
  | "put"
  | "delete";

export interface SyncProgress {
  runId: string;
  version: 1;
  seq: number;
  state: State;
  stage: Stage;
  adapter: string;
  mode: string;
  strategy: "incremental" | "snapshot" | "bootstrap" | "bootstrap+snapshot";
  transport: "directory" | "http" | "peer" | "custom";
  /** Effective limit for this session, once negotiated. */
  limitKiB?: number;
  done: number;
  total: number | null;
  percent: number;
  elapsedMs: number;
  etaMs: number | null;
  bytesIn: number;
  bytesOut: number;
  block?: string;
  action?: Action;
  item?: string;
  error?: string;
}

export interface SyncOptions {
  publishSnapshot?: boolean;
  bootstrap?: string;
  signal?: AbortSignal;
  onProgress?: (event: Readonly<SyncProgress>) => void;
  includeItems?: boolean;
}

export class Progress {
  private runId: string;
  private started = performance.now();
  private seq = 0;
  private stage: Stage = "prepare";
  private stages: number;
  completed = 0;
  done = 0;
  total: number | null = null;
  bytesIn = 0;
  bytesOut = 0;

  constructor(
    private options: SyncOptions,
    public mode: string,
    private transport: SyncProgress["transport"],
    private adapter: string,
  ) {
    this.runId = options.onProgress ? crypto.randomUUID() : "";
    this.stages =
      5 + Number(!!options.bootstrap) + Number(!!options.publishSnapshot);
  }

  begin(stage: Stage, total: number | null = null) {
    this.stage = stage;
    this.done = 0;
    this.total = total;
    this.emit();
  }

  changes = (changes: Change[]) => {
    if (!this.options.includeItems || !this.options.onProgress) return;
    for (const { key, value } of changes)
      this.emit(value === null ? "delete" : "put", undefined, key);
  };

  finish(state: Exclude<State, "running">) {
    this.emit(
      undefined,
      undefined,
      undefined,
      state,
      state === "failed"
        ? "sync_failed"
        : state === "cancelled"
          ? "cancelled"
          : undefined,
    );
  }

  emit(
    action?: Action,
    block?: string,
    item?: string,
    state: State = "running",
    error?: string,
  ) {
    const { onProgress, bootstrap, publishSnapshot } = this.options;
    if (!onProgress) return;
    const elapsedMs = Math.floor(performance.now() - this.started);
    const fraction = this.total
      ? Math.floor((this.done * 10000) / this.total)
      : 0;
    const basis =
      state === "completed"
        ? 10000
        : Math.floor((this.completed * 10000 + fraction) / this.stages);
    const etaMs =
      state === "completed"
        ? 0
        : state === "running" && elapsedMs >= 250 && basis > 0 && basis < 10000
          ? Math.floor((elapsedMs * (10000 - basis)) / basis)
          : null;
    const event: SyncProgress = {
      runId: this.runId,
      version: 1,
      seq: ++this.seq,
      state,
      stage: this.stage,
      mode: this.mode,
      adapter: this.adapter,
      transport: this.transport,
      strategy: bootstrap
        ? publishSnapshot
          ? "bootstrap+snapshot"
          : "bootstrap"
        : publishSnapshot
          ? "snapshot"
          : "incremental",
      done: this.done,
      total: this.total,
      percent: Math.floor(basis / 100),
      elapsedMs,
      etaMs,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      ...(action && { action }),
      ...(block && { block }),
      ...(item && { item }),
      ...(error && { error }),
    };
    // Observers cannot veto a database transaction or alter retry semantics.
    try {
      Promise.resolve(onProgress(Object.freeze(event))).catch(() => {});
    } catch {
      /* isolated */
    }
  }
}
