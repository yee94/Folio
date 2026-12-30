import { FolioInstance, FolioLibrary, type Op } from "../../core/index.ts";

declare var self: Worker;

type WorkerReq =
  | { id: number; type: "open"; scope: string; libPath?: string }
  | { id: number; type: "submitAndCommit"; ops: Op[]; resultChunkSize?: number }
  | { id: number; type: "readSnapshot"; chunkSize: number }
  | { id: number; type: "readProgress" }
  | { id: number; type: "close" };

let lib: FolioLibrary | null = null;
let instance: FolioInstance | null = null;
let ffiCalls = 0;

self.onmessage = (event: MessageEvent<WorkerReq>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "open": {
        if (lib === null) {
          lib = new FolioLibrary(msg.libPath);
        }
        instance = lib.open(msg.scope);
        ffiCalls += 1;
        self.postMessage({
          id: msg.id,
          ok: true,
          abiMajor: lib.abiMajor,
          abiMinor: lib.abiMinor,
          capabilities: lib.capabilities.toString(),
          ffiCalls,
        });
        break;
      }
      case "submitAndCommit": {
        if (!instance) throw new Error("instance not open");
        const t0 = performance.now();
        const { totalBytes } = instance.submitBatch(msg.ops);
        ffiCalls += 1;
        const result = instance.readResult(msg.resultChunkSize);
        ffiCalls += result.chunks;
        instance.commit();
        ffiCalls += 1;
        const elapsedMs = performance.now() - t0;
        self.postMessage({
          id: msg.id,
          ok: true,
          totalBytes,
          resultChunks: result.chunks,
          submitCalls: 1,
          elapsedMs,
          ffiCalls,
        });
        break;
      }
      case "readSnapshot": {
        if (!instance) throw new Error("instance not open");
        const t0 = performance.now();
        const { bytes, chunks, state } = instance.readState(msg.chunkSize);
        ffiCalls += chunks;
        const elapsedMs = performance.now() - t0;
        self.postMessage({
          id: msg.id,
          ok: true,
          bytesLen: bytes.byteLength,
          chunks,
          headKeys: Object.keys(state.heads).length,
          elapsedMs,
          ffiCalls,
        });
        break;
      }
      case "readProgress": {
        if (!instance) throw new Error("instance not open");
        const { progress, chunks } = instance.readProgress();
        ffiCalls += chunks;
        self.postMessage({
          id: msg.id,
          ok: true,
          progress,
          ffiCalls,
        });
        break;
      }
      case "close": {
        if (instance && !instance.isClosed) {
          instance.close();
          ffiCalls += 1;
        }
        instance = null;
        if (lib && !lib.isClosed) {
          lib.close();
        }
        lib = null;
        self.postMessage({ id: msg.id, ok: true, ffiCalls });
        break;
      }
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
