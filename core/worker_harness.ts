import { FolioLibrary, type Op } from "./index.ts";

declare const self: Worker;

interface WorkerRunMsg {
  type: "run";
  scope: string;
  opCount: number;
  valueSize: number;
  chunkSize: number;
}

self.onmessage = (event: MessageEvent<WorkerRunMsg>) => {
  const msg = event.data;
  if (msg.type !== "run") {
    return;
  }

  const lib = new FolioLibrary();
  const inst = lib.open(msg.scope);
  try {
    const payload = "x".repeat(msg.valueSize);
    const ops: Op[] = [];
    for (let i = 1; i <= msg.opCount; i++) {
      ops.push({
        scope: msg.scope,
        actor: "worker-1",
        seq: i,
        deps: i === 1 ? {} : { "worker-1": i - 1 },
        key: `doc/${i}`,
        kind: "put",
        value: `${i}:${payload}`,
      });
    }

    const t0 = performance.now();
    // Single native boundary crossing for the entire batch
    const submitted = inst.submitBatch(ops);
    const tSubmit = performance.now();

    inst.commit();
    const tCommit = performance.now();

    // Chunked snapshot read without re-executing
    const snap = inst.readState(msg.chunkSize);
    const tRead = performance.now();

    const { progress } = inst.readProgress();
    const mem = process.memoryUsage();

    self.postMessage({
      ok: true,
      submitCalls: 1,
      submittedBytes: submitted.totalBytes,
      snapshotBytes: snap.bytes.byteLength,
      snapshotChunks: snap.chunks,
      headKeys: progress.headKeys,
      committedBatches: progress.committedBatches,
      vectorSeq: progress.vector["worker-1"],
      submitMs: tSubmit - t0,
      commitMs: tCommit - tSubmit,
      readMs: tRead - tCommit,
      totalMs: tRead - t0,
      rssBytes: mem.rss,
    });
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (!inst.isClosed) {
      inst.close();
    }
    lib.close();
  }
};
