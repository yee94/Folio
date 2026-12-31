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
