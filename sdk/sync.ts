import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, limit } from "./wire";
import type { Replica } from "./replica";
import { Progress, type SyncOptions } from "./progress";
export type { SyncOptions, SyncProgress } from "./progress";

type Kind = "journal" | "snapshot" | "blob";
interface Block {
  id: string;
  kind: Kind;
  size: number;
}
export interface Exchange {
  readonly transport?: "directory" | "http";
  readonly destination: "device" | "server";
  list(): Promise<Block[]>;
  get(block: Block): Promise<Uint8Array>;
  put(kind: Kind, hash: string, bytes: Uint8Array): Promise<void>;
}
const valid = /^[a-f0-9]{64}$/;
const hardLimit = limit + 1024 * 1024;

/** An explicitly selected directory for encrypted offline exchange. */
export function directory(path: string): Exchange {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return {
    destination: "device",
    transport: "directory",
    async list() {
      return readdirSync(path)
        .sort()
        .flatMap((file) => {
          const match = file.match(/^([a-f0-9]{64})\.(journal|snapshot|blob)$/);
          return match
            ? [
                {
                  id: match[1],
                  kind: match[2] as Kind,
                  size: statSync(join(path, file)).size,
                },
              ]
            : [];
        });
    },
    async put(kind, id, bytes) {
      if (!valid.test(id) || digest(bytes) !== id) throw Error("invalid_hash");
      const target = join(path, `${id}.${kind}`);
      if (existsSync(target) && digest(readFileSync(target)) === id) return;
      const tmp = join(path, `.${randomUUID()}.tmp`);
      writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, target);
    },
    async get({ id, kind }) {
      if (!valid.test(id) || !["snapshot", "journal", "blob"].includes(kind))
        throw Error("invalid_block");
      return readFileSync(join(path, `${id}.${kind}`));
    },
  };
}

export function remote(
  url: string,
  scope: string,
  token: string,
  signal?: AbortSignal,
): Exchange {
  const base = new URL(url);
  if (
    !/^[a-zA-Z0-9_-]{1,96}$/.test(scope) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw Error("invalid_endpoint");
  if (
    base.protocol !== "https:" &&
    !(
      base.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)
    )
  )
    throw Error("https_required");
  const path = `${url.replace(/\/$/, "")}/v1/spaces/${scope}/blocks`;
  async function request(id = "", body?: Uint8Array, kind?: Kind) {
    if (id && !valid.test(id)) throw Error("invalid_hash");
    const response = await fetch(path + (id ? "/" + id : ""), {
      method: body ? "PUT" : "GET",
      body: body as BodyInit | undefined,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(kind ? { "x-folio-kind": kind } : {}),
      },
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(60000),
        ...(signal ? [signal] : []),
      ]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(`server_${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let n = 0;
    if (response.body)
      for await (const chunk of response.body) {
        n += chunk.length;
        if (n > hardLimit) throw Error("response_too_large");
        chunks.push(chunk);
      }
    return Buffer.concat(chunks);
  }
  return {
    destination: "server",
    transport: "http",
    async list() {
      return JSON.parse((await request()).toString()).blocks;
    },
    get: (b) => request(b.id),
    async put(kind, id, bytes) {
      await request(id, bytes, kind);
    },
  };
}

export async function sync(
  replica: Replica,
  transport: Exchange,
  options: SyncOptions = {},
) {
  const progress = new Progress(
    { ...options },
    "unknown",
    transport.transport ?? "custom",
    replica.adapterKind ?? "custom",
  );
  try {
    progress.emit();
    const { mode } = replica.status();
    progress.mode = mode;
    const result = await exchange(replica, transport, options, progress, mode);
    progress.finish(result.missing ? "partial" : "completed");
    return result;
  } catch (error) {
    const cancelled = options.signal?.aborted === true;
    progress.finish(cancelled ? "cancelled" : "failed");
    throw error;
  }
}

async function exchange(
  replica: Replica,
  transport: Exchange,
  options: SyncOptions,
  p: Progress,
  mode: string,
) {
  if (
    mode === "local" ||
    (mode === "peer" && transport.destination === "server")
  )
    throw Error("destination_forbidden");
  if (
    mode === "journal" &&
    transport.destination === "server" &&
    (options.publishSnapshot || options.bootstrap)
  )
    throw Error("snapshot_forbidden");
  const check = () => options.signal?.throwIfAborted();
  check();
  p.begin("scan");
  const captured = replica.capture(p);
  p.completed++;
  p.begin("list");
  check();
  const blocks = await transport.list();
  check();
  p.completed++;
  const known = new Set(blocks.map((b) => b.id));
  let sent = 0,
    received = 0,
    snapshot: string | undefined;
  async function read(b: Block) {
    check();
    if (
      !valid.test(b.id) ||
      !Number.isSafeInteger(b.size) ||
      b.size <= 0 ||
      b.size > hardLimit
    )
      throw Error("invalid_block");
    p.emit("download", b.id);
    const wire = await transport.get(b);
    check();
    if (wire.length !== b.size || digest(wire) !== b.id)
      throw Error("corrupt_block");
    p.bytesIn += wire.length;
    p.emit("verify", b.id);
    return wire;
  }
  if (options.bootstrap) {
    p.begin("bootstrap");
    const b = blocks.find(
      (x) => x.id === options.bootstrap && x.kind === "snapshot",
    );
    if (!b) throw Error("snapshot_unavailable");
    await replica.restoreSnapshot(
      await read(b),
      (id, size) => read({ id, kind: "blob", size }),
      p,
    );
    p.completed++;
  }
  const pending = blocks.filter(
    (b) => b.kind === "journal" && !replica.has(b.id),
  );
  let missing = 0;
  p.begin("receive", pending.length);
  while (pending.length) {
    const count = pending.length;
    for (const b of pending.splice(0)) {
      const bytes = await read(b);
      try {
        p.emit("merge", b.id);
        if (replica.receive(bytes, "journal", p)) received++;
        p.done++;
        p.emit("accepted", b.id);
      } catch (e) {
        if ((e as Error).message !== "missing_dependency") throw e;
        p.emit("deferred", b.id);
        pending.push(b);
      }
    }
    if (pending.length === count) {
      missing = count;
      break;
    }
  }
  if (!missing) p.completed++;
  p.begin(
    "send",
    options.onProgress && replica.outboxHashes
      ? replica
          .outboxHashes(transport.destination === "server")
          .filter((hash) => !known.has(hash)).length
      : null,
  );
  for (const { hash, data } of replica.outbox(
    transport.destination === "server",
  )) {
    check();
    if (!known.has(hash)) {
      p.emit("upload", hash);
      await transport.put("journal", hash, data);
      p.bytesOut += data.length;
      p.done++;
      p.emit("accepted", hash);
      sent++;
    }
    if (transport.destination === "server") replica.acknowledge(hash);
  }
  p.completed++;
  check();
  if (options.publishSnapshot) {
    if (missing) throw Error("missing_dependency");
    p.begin("snapshot");
    let data = replica.snapshot();
    p.total = data.length > 1048576 ? Math.ceil(data.length / 1048576) + 1 : 1;
    if (data.length > 1048576) {
      const chunks: string[] = [];
      for (let offset = 0; offset < data.length; offset += 1048576) {
        check();
        const part = data.subarray(offset, offset + 1048576),
          hash = digest(part);
        p.emit("upload", hash);
        await transport.put("blob", hash, part);
        p.bytesOut += part.length;
        p.done++;
        chunks.push(hash);
      }
      data = replica.snapshotManifest(digest(data), data.length, chunks);
    }
    snapshot = digest(data);
    check();
    p.emit(p.done ? "manifest" : "upload", snapshot);
    await transport.put("snapshot", snapshot, data);
    p.bytesOut += data.length;
    p.completed++;
  }
  p.begin("finalize");
  check();
  return {
    captured,
    sent,
    received,
    missing,
    snapshot,
    confirmation:
      transport.destination === "server" ? "server_accepted" : "exported",
    peerApplied: "unknown",
    ...replica.status(),
  };
}
