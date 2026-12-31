import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import type { SyncProgress } from "./progress";

type Target =
  | { peer: string }
  | { exchange: string }
  | { hosted: string }
  | { journal: string };
type Options = { target?: Target; executable?: string };
type InitialOptions = Options & { limitKiB?: number };

function rateArgument(limit: number) {
  if (
    !Number.isInteger(limit) ||
    (limit !== 0 && (limit < 64 || limit > 16384))
  )
    throw Error("invalid_limit_kib");
  return String(limit);
}

function initialArgs(options: InitialOptions) {
  const args = targetArgs(options.target);
  if (options.limitKiB !== undefined)
    args.push("--limit-kib", rateArgument(options.limitKiB));
  return args;
}
type SyncOptions = {
  target?: { peer: string } | { exchange: string };
  includeItems?: boolean;
  signal?: AbortSignal;
  snapshot?: boolean;
  bootstrap?: string;
};
type Observer = (event: Readonly<SyncProgress>) => void;
export interface SpaceStatus {
  /** Local persistent network limit in KiB/s. Zero disables throttling. */
  limitKiB: number;
  scope: string;
  mode: "hosted" | "journal" | "peer";
  actor: string;
  pendingApply: boolean;
  pending: number;
  conflicts: number;
  captured: number;
  sent: number;
  received: number;
  missing: number;
  snapshot?: string;
  vector: Record<string, number> | null;
  peerApplied: "unknown";
}

function targetArgs(target?: Target) {
  if (!target) return [];
  if ("exchange" in target) return ["--exchange", resolve(target.exchange)];
  if ("peer" in target) return ["--peer", target.peer];
  if ("hosted" in target) return ["--hosted", target.hosted];
  return ["--journal", target.journal];
}

/** Desktop process binding. All credentials, scans and merges stay in Blood. */
export class Space {
  private observers = new Set<Observer>();
  private lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private watching = false;
  private active?: Promise<SpaceStatus>;
  private constructor(
    private executable: string,
    readonly source: string,
  ) {}

  static for(kind: "file" | "sqlite") {
    const open = (path: string, options: Options = {}) =>
      new Space(options.executable ?? `folio-${kind}`, resolve(path));
    return {
      async open(path: string, options?: Options) {
        const space = open(path, options);
        await space.status();
        return space;
      },
      async create(
        path: string,
        options: InitialOptions & {
          tables?: string[];
          columns?: string[];
        } = {},
      ) {
        const space = open(path, options);
        if (
          options.tables &&
          (kind !== "sqlite" ||
            !options.tables.length ||
            options.tables.some((t) => !t || t.includes(",")))
        )
          throw Error("invalid_table_selection");
        if (
          options.columns &&
          (options.tables?.length !== 1 ||
            !options.columns.length ||
            options.columns.some((c) => !c || c.includes(",")))
        )
          throw Error("invalid_column_selection");
        await space.call("init", [
          ...(options.tables ? ["--tables", options.tables.join(",")] : []),
          ...(options.columns ? ["--columns", options.columns.join(",")] : []),
          ...initialArgs(options),
        ]);
        return space;
      },
      async request(path: string, options?: Options) {
        return open(path, options).call<string>("request");
      },
      async join(
        path: string,
        invitation: string,
        options: InitialOptions = {},
      ) {
        const space = open(path, options);
        await space.call("join", [
          resolve(invitation),
          ...initialArgs(options),
        ]);
        return space;
      },
    };
  }

  private async call<T>(
    command: string,
    args: string[] = [],
    signal?: AbortSignal,
  ): Promise<T> {
    const lifetime = this.lifetime.signal;
    const cancel = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    cancel.throwIfAborted();
    const child = spawn(this.executable, [command, this.source, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      signal: cancel,
    });
    let stdout = "",
      failure = "";
    child.stdout.setEncoding("utf8").on("data", (s) => {
      stdout += s;
    });
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.error) failure = event.error;
      if (event.version !== 1 || !event.runId) return;
      for (const observer of this.observers) {
        try {
          Promise.resolve(observer(Object.freeze(event))).catch(() => {});
        } catch {
          /* UI listeners are independent. */
        }
      }
    });
    const code = await new Promise<number | null>((accept, reject) => {
      child.once("error", reject);
      child.once("close", accept);
    });
    if (code !== 0 && !(code === 2 && command === "sync"))
      throw Error(failure || "native_space_failed");
    return command === "request" ? (stdout.trim() as T) : JSON.parse(stdout);
  }

  observe(handler: Observer) {
    this.observers.add(handler);
    return () => this.observers.delete(handler);
  }
  invite(publicKey: string, output: string) {
    return this.call("invite", [publicKey, resolve(output)]);
  }
  devices() {
    return this.call<{ owner: string; local: string; issued?: string[] }>(
      "devices",
    );
  }
  status() {
    return this.call<SpaceStatus>("status");
  }
  async setBandwidth(limitKiB: number) {
    return this.call<{ limitKiB: number }>("bandwidth", [
      rateArgument(limitKiB),
    ]);
  }
  conflicts() {
    return this.call<{ key: string; branches: string[] }[]>("conflicts");
  }
  resolve(key: string, branch: string) {
    return this.call<SpaceStatus>("resolve", ["--keep", key, branch]);
  }
  sync(options: SyncOptions = {}) {
    if (this.active) throw Error("busy");
    if (options.snapshot && options.bootstrap)
      throw Error("invalid_snapshot_options");
    const args = targetArgs(options.target);
    if (args[0] === "--exchange") args.shift();
    if (options.snapshot) args.push("--snapshot");
    if (options.bootstrap) args.push("--bootstrap", options.bootstrap);
    args.push(options.includeItems ? "--progress-items" : "--progress");
    this.active = this.call<SpaceStatus>("sync", args, options.signal).finally(
      () => {
        this.active = undefined;
      },
    );
    return this.active;
  }
  snapshot() {
    return this.sync({ snapshot: true });
  }
  restore(hash: string) {
    return this.sync({ bootstrap: hash });
  }
  watch(intervalMs = 2000, onError?: (err: unknown) => void) {
    this.lifetime.signal.throwIfAborted();
    if (!Number.isFinite(intervalMs) || intervalMs < 100)
      throw Error("invalid_interval");
    if (this.watching) return;
    this.watching = true;
    const tick = async () => {
      try {
        await (this.active ?? this.sync());
      } catch (err) {
        if (this.watching) onError?.(err);
      }
      if (this.watching && !this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void tick();
        }, intervalMs);
    };
    void tick();
  }
  pause() {
    this.watching = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  resume() {
    this.watch();
  }
  close() {
    this.pause();
    this.lifetime.abort();
    this.observers.clear();
  }
}

export const Folio = { file: Space.for("file"), sqlite: Space.for("sqlite") };
