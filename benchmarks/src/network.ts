import { startServer } from '../../integration/native-server.ts';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { NetworkEfficiencyMeasurement } from './types.ts';
import { computeDistribution, createRng } from './stats.ts';
import { computeAllProfileLowerBounds } from './physics.ts';

function sha256Hex(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeCompressiblePayload(sizeBytes: number, seed: number): Uint8Array {
  const rng = createRng(seed);
  const lines = [
    '# Folio Sync Note Section\n\n',
    '- Causal vector clocks track per-actor monotonic sequence numbers.\n',
    '- Content-addressed encrypted blocks enable zero-retransmit resume.\n',
    '- Multi-value registers retain concurrent edits without silent loss.\n',
  ];
  const chunks: string[] = [];
  let len = 0;
  let idx = 0;
  while (len < sizeBytes) {
    const line = `${idx++}: ${lines[Math.floor(rng() * lines.length)]!}`;
    chunks.push(line);
    len += line.length;
  }
  return new TextEncoder().encode(chunks.join('').slice(0, sizeBytes));
}

function makeIncompressiblePayload(sizeBytes: number): Uint8Array {
  return new Uint8Array(randomBytes(sizeBytes));
}

interface WireCounter {
  httpRequests: number;
  serialRoundTrips: number;
  httpBodyBytes: number;
  estimatedHttpHeaderBytes: number;
  reset(): void;
}

function createWireCounter(): WireCounter {
  return {
    httpRequests: 0,
    serialRoundTrips: 0,
    httpBodyBytes: 0,
    estimatedHttpHeaderBytes: 0,
    reset() {
      this.httpRequests = 0;
      this.serialRoundTrips = 0;
      this.httpBodyBytes = 0;
      this.estimatedHttpHeaderBytes = 0;
    },
  };
}

function estimateRequestHeaderBytes(method: string, path: string, extraHeaders = 120): number {
  // Approximate HTTP/1.1 request line + Host + Authorization + Content-Length + response status/headers
  return method.length + path.length + 14 + extraHeaders + 140;
}

// Prepare real signed journals outside HTTP timings. The server stores opaque bytes.
function nativeJournals(files: Uint8Array[], batch = false): Buffer[] {
  const cwd = mkdtempSync(join(tmpdir(), 'folio-bench-files-'));
  const exe = resolve(import.meta.dir, '../../build/folio-file' + (process.platform === 'win32' ? '.exe' : ''));
  const run = (...args: string[]) => JSON.parse(execFileSync(exe, args, { cwd, encoding: 'utf8' }));
  try {
    mkdirSync(join(cwd, 'source'));
    mkdirSync(join(cwd, 'exchange'));
    const { scope } = run('init', 'source', '--exchange', 'exchange');
    const dir = join(cwd, 'exchange', scope);
    const journals: Buffer[] = [];
    const seen = new Set<string>();
    for (const [i, data] of files.entries()) {
      writeFileSync(join(cwd, 'source', `part-${i}.bin`), data);
      if (batch && i + 1 < files.length) continue;
      run('sync', 'source');
      const added = readdirSync(dir).filter(name => name.endsWith('.journal') && !seen.has(name));
      if (added.length !== 1) throw Error(`Expected one journal, got ${added.length}`);
      seen.add(added[0]!);
      journals.push(readFileSync(join(dir, added[0]!)));
    }
    return journals;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function startBenchmarkServer() {
  const root = mkdtempSync(join(tmpdir(), 'folio-bench-srv-'));
  const adminToken = randomBytes(32).toString('hex');
  try {
    const handle = await startServer({dir: join(root, 'data'), adminToken});
    return {
      baseUrl: handle.url,
      async createSpace(space: string, token: string) {
        const response = await fetch(`${handle.url}/v1/spaces`, {
          method: 'POST',
          headers: {Authorization: `Bearer ${adminToken}`, 'content-type': 'application/json'},
          body: JSON.stringify({space, tokenHash: sha256Hex(token), mode: 'hosted', maxBytes: 256 * 1024 * 1024}),
        });
        if (!response.ok) throw Error(`createSpace failed: ${response.status}`);
        await response.arrayBuffer();
      },
      async stop() {
        await handle.stop();
        rmSync(root, {recursive:true,force:true});
      },
    };
  } catch(error) {
    rmSync(root, {recursive:true,force:true});
    throw error;
  }
}

export async function runNetworkEfficiencyMeasurements(options?: {
  diskFsyncWriteBytesPerSec?: number;
  rounds?: number;
}): Promise<NetworkEfficiencyMeasurement[]> {
  const rounds = options?.rounds ?? 3;
  const opCount = 100;
  const smallOps = Array.from({ length: opCount }, (_, i) =>
    Buffer.from(JSON.stringify({ idx: i, kind: 'event', detail: `small_record_payload_${i % 16}` })),
  );
  const singles = nativeJournals(smallOps);
  const [batch] = nativeJournals(smallOps, true);
  const srv = await startBenchmarkServer();
  const transportMode = 'native-file-journals+folio-server';
  const results: NetworkEfficiencyMeasurement[] = [];
  let spaceSeq = 0;

  try {
    const openSpace = async (prefix: string) => {
      const space = `${prefix}_${++spaceSeq}`;
      const token = `folio_bench_sp_${randomBytes(12).toString('hex')}`;
      await srv.createSpace(space, token);
      const blocksUrl = `${srv.baseUrl}/v1/spaces/${space}/blocks`;
      const headers = { Authorization: `Bearer ${token}` };

      const listBlocks = async (counter: WireCounter) => {
        const res = await fetch(blocksUrl, { headers });
        const text = await res.text();
        if (!res.ok) throw new Error(`listBlocks(${space}) failed: ${res.status} ${text}`);
        counter.httpRequests += 1;
        counter.serialRoundTrips += 1;
        counter.httpBodyBytes += Buffer.byteLength(text, 'utf8');
        counter.estimatedHttpHeaderBytes += estimateRequestHeaderBytes('GET', `/v1/spaces/${space}/blocks`);
        return JSON.parse(text) as { blocks: Array<{ id: string; kind: string; size: number }> };
      };

      const putBlock = async (
        counter: WireCounter,
        bytes: Uint8Array,
      ): Promise<string> => {
        const id = sha256Hex(bytes);
        const res = await fetch(`${blocksUrl}/${id}`, {
          method: 'PUT',
          headers: { ...headers, 'x-folio-kind': 'journal' },
          body: bytes,
        });
        const respText = await res.text();
        if (!res.ok) throw new Error(`putBlock(${space}/${id}) failed: ${res.status} ${respText}`);
        counter.httpRequests += 1;
        counter.serialRoundTrips += 1;
        counter.httpBodyBytes += bytes.byteLength + Buffer.byteLength(respText, 'utf8');
        counter.estimatedHttpHeaderBytes += estimateRequestHeaderBytes(
          'PUT',
          `/v1/spaces/${space}/blocks/${id}`,
          150,
        );
        return id;
      };

      const getBlock = async (counter: WireCounter, id: string): Promise<Uint8Array> => {
        const res = await fetch(`${blocksUrl}/${id}`, { headers });
        if (!res.ok) throw new Error(`getBlock(${space}/${id}) failed: ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        counter.httpRequests += 1;
        counter.serialRoundTrips += 1;
        counter.httpBodyBytes += bytes.byteLength;
        counter.estimatedHttpHeaderBytes += estimateRequestHeaderBytes(
          'GET',
          `/v1/spaces/${space}/blocks/${id}`,
        );
        return bytes;
      };

      return { space, listBlocks, putBlock, getBlock };
    };

    // Warmup space & loopback socket
    const warm = await openSpace('warm');
    await warm.listBlocks(createWireCounter());

    // -----------------------------------------------------------------------
    // 1. NET-F06-noop-poll: No-change sync confirmation (specs/005 F06)
    // -----------------------------------------------------------------------
    {
      const sp = await openSpace('f06_noop');
      const seedCounter = createWireCounter();
      for (const wire of singles.slice(0, 10)) {
        await sp.putBlock(seedCounter, wire);
      }
      const durations: number[] = [];
      let lastCounter = createWireCounter();
      for (let r = 0; r < Math.max(rounds, 10); r++) {
        const c = createWireCounter();
        const t0 = performance.now();
        await sp.listBlocks(c);
        durations.push(performance.now() - t0);
        lastCounter = c;
      }
      const totalWire = lastCounter.httpBodyBytes + lastCounter.estimatedHttpHeaderBytes;
      results.push({
        scenarioId: 'NET-F06-noop-poll',
        specRef: 'specs/005 F06',
        transportMode,
        description: 'No-change reconnect / block-list confirmation (10 existing blocks)',
        logicalPayloadBytes: 0,
        httpBodyBytes: lastCounter.httpBodyBytes,
        estimatedHttpHeaderBytes: lastCounter.estimatedHttpHeaderBytes,
        totalWireBytes: totalWire,
        controlOverheadBytes: totalWire,
        payloadEfficiencyRatio: 0,
        httpRequests: lastCounter.httpRequests,
        serialRoundTrips: lastCounter.serialRoundTrips,
        durationMs: computeDistribution(durations),
        effectivePayloadMiBPerSec: 0,
        projectedProfiles: computeAllProfileLowerBounds(totalWire, lastCounter.serialRoundTrips, {
          diskFsyncWriteBytesPerSec: options?.diskFsyncWriteBytesPerSec,
        }),
        notes: `Single GET /v1/spaces/{space}/blocks confirming no missing blocks (${transportMode}).`,
      });
    }

    // -----------------------------------------------------------------------
    // 2. NET-P04-per-op-vs-batch: 100 small ops unbatched PUTs vs 1 native journal PUT
    // -----------------------------------------------------------------------
    {
      const logicalBytes = smallOps.reduce((sum, data) => sum + data.byteLength, 0);
      const perOpDurations: number[] = [];
      let perOpCounter = createWireCounter();
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('p04_unbatched');
        const c = createWireCounter();
        const t0 = performance.now();
        for (const wire of singles) {
          await sp.putBlock(c, wire);
        }
        perOpDurations.push(performance.now() - t0);
        perOpCounter = c;
      }
      const perOpTotalWire = perOpCounter.httpBodyBytes + perOpCounter.estimatedHttpHeaderBytes;
      const perOpDist = computeDistribution(perOpDurations);
      results.push({
        scenarioId: 'NET-P04-unbatched-100ops',
        specRef: 'specs/001 P04 / specs/005 F06',
        transportMode,
        description: `Baseline unbatched: ${opCount} small ops sent as ${opCount} separate signed/encrypted HTTP PUTs`,
        logicalPayloadBytes: logicalBytes,
        httpBodyBytes: perOpCounter.httpBodyBytes,
        estimatedHttpHeaderBytes: perOpCounter.estimatedHttpHeaderBytes,
        totalWireBytes: perOpTotalWire,
        controlOverheadBytes: Math.max(0, perOpTotalWire - logicalBytes),
        payloadEfficiencyRatio: logicalBytes / perOpTotalWire,
        httpRequests: perOpCounter.httpRequests,
        serialRoundTrips: perOpCounter.serialRoundTrips,
        durationMs: perOpDist,
        effectivePayloadMiBPerSec:
          logicalBytes / (1024 * 1024) / Math.max(perOpDist.median / 1000, 1e-6),
        projectedProfiles: computeAllProfileLowerBounds(perOpTotalWire, perOpCounter.serialRoundTrips, {
          diskFsyncWriteBytesPerSec: options?.diskFsyncWriteBytesPerSec,
        }),
        notes: `Demonstrates serial RTT, per-block fsync, and per-request HTTP + crypto envelope amplification (${transportMode}).`,
      });

      // 2b. Batched (1 native journal PUT for all 100 ops)
      const batchDurations: number[] = [];
      let batchCounter = createWireCounter();
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('p04_batched');
        const c = createWireCounter();
        const t0 = performance.now();
        await sp.putBlock(c, batch!);
        batchDurations.push(performance.now() - t0);
        batchCounter = c;
      }
      const batchTotalWire = batchCounter.httpBodyBytes + batchCounter.estimatedHttpHeaderBytes;
      const batchDist = computeDistribution(batchDurations);
      const localSpeedup = perOpDist.median / Math.max(batchDist.median, 1e-6);
      results.push({
        scenarioId: 'NET-P04-batched-100ops',
        specRef: 'specs/001 P04 / specs/005 F06',
        transportMode,
        description: `Folio batched: ${opCount} small ops packed into 1 native journal PUT`,
        logicalPayloadBytes: logicalBytes,
        httpBodyBytes: batchCounter.httpBodyBytes,
        estimatedHttpHeaderBytes: batchCounter.estimatedHttpHeaderBytes,
        totalWireBytes: batchTotalWire,
        controlOverheadBytes: Math.max(0, batchTotalWire - logicalBytes),
        payloadEfficiencyRatio: logicalBytes / batchTotalWire,
        httpRequests: batchCounter.httpRequests,
        serialRoundTrips: batchCounter.serialRoundTrips,
        durationMs: batchDist,
        effectivePayloadMiBPerSec:
          logicalBytes / (1024 * 1024) / Math.max(batchDist.median / 1000, 1e-6),
        projectedProfiles: computeAllProfileLowerBounds(batchTotalWire, batchCounter.serialRoundTrips, {
          diskFsyncWriteBytesPerSec: options?.diskFsyncWriteBytesPerSec,
          fastestComparatorMs: perOpDist.median,
        }),
        notes: `Reduces HTTP requests ${perOpCounter.httpRequests}->${batchCounter.httpRequests}, wire bytes ${perOpTotalWire}->${batchTotalWire} (${(perOpTotalWire / batchTotalWire).toFixed(1)}x smaller), loopback latency ${localSpeedup.toFixed(1)}x faster (${transportMode}).`,
      });
    }

    // -----------------------------------------------------------------------
    // 3. NET-F05-chunked-resume: 4 MiB incompressible & compressible + 50% interrupt/resume
    // -----------------------------------------------------------------------
    for (const kind of ['incompressible', 'compressible'] as const) {
      const totalSize = 4 * 1024 * 1024;
      const chunkSize = 512 * 1024; // 8 chunks of 512 KiB
      const rawPayload =
        kind === 'incompressible'
          ? makeIncompressiblePayload(totalSize)
          : makeCompressiblePayload(totalSize, 202605);

      const sp = await openSpace(`f05_resume_${kind}`);
      const uploadCounter = createWireCounter();
      const chunkIds: string[] = [];
      const parts = Array.from({ length: totalSize / chunkSize }, (_, i) =>
        rawPayload.subarray(i * chunkSize, (i + 1) * chunkSize),
      );
      for (const wire of nativeJournals(parts)) {
        chunkIds.push(await sp.putBlock(uploadCounter, wire));
      }

      // Simulate reconnect at the HTTP layer. Native restore is tested by test_native.py.
      const durations: number[] = [];
      let resumeCounter = createWireCounter();
      let retransmittedVerifiedBytes = 0;
      for (let r = 0; r < rounds; r++) {
        const c = createWireCounter();
        const verified = new Set<string>();
        const download = async (id: string) => {
          const bytes = await sp.getBlock(c, id);
          if (sha256Hex(bytes) !== id) throw new Error('chunk_hash_mismatch');
          if (verified.has(id)) retransmittedVerifiedBytes += bytes.byteLength;
          verified.add(id);
        };
        const t0 = performance.now();

        // Phase 1: download first half, verify content IDs
        const half = Math.floor(chunkIds.length / 2);
        for (let i = 0; i < half; i++) {
          await download(chunkIds[i]!);
        }

        // Simulated disconnect + reconnect: list blocks, skip all verified IDs, fetch only missing
        const listing = await sp.listBlocks(c);
        for (const blk of listing.blocks) {
          if (verified.has(blk.id)) continue;
          await download(blk.id);
        }
        if (chunkIds.some(id => !verified.has(id))) {
          throw new Error(`resume_incomplete: ${verified.size}/${chunkIds.length}`);
        }
        durations.push(performance.now() - t0);
        resumeCounter = c;
      }

      const totalWire = resumeCounter.httpBodyBytes + resumeCounter.estimatedHttpHeaderBytes;
      const dist = computeDistribution(durations);
      results.push({
        scenarioId: `NET-F05-resume-4MiB-${kind}`,
        specRef: 'specs/005 F05 / specs/001 P04',
        transportMode,
        description: `4 MiB ${kind} chunked download (8x512 KiB) interrupted at 50% + SHA-256 verified HTTP resume`,
        logicalPayloadBytes: totalSize,
        httpBodyBytes: resumeCounter.httpBodyBytes,
        estimatedHttpHeaderBytes: resumeCounter.estimatedHttpHeaderBytes,
        totalWireBytes: totalWire,
        controlOverheadBytes: Math.max(0, totalWire - totalSize),
        payloadEfficiencyRatio: totalSize / totalWire,
        httpRequests: resumeCounter.httpRequests,
        serialRoundTrips: resumeCounter.serialRoundTrips,
        durationMs: dist,
        effectivePayloadMiBPerSec: totalSize / (1024 * 1024) / Math.max(dist.median / 1000, 1e-6),
        projectedProfiles: computeAllProfileLowerBounds(totalWire, resumeCounter.serialRoundTrips, {
          diskFsyncWriteBytesPerSec: options?.diskFsyncWriteBytesPerSec,
        }),
        notes: `Verified-chunk retransmitted bytes = ${retransmittedVerifiedBytes} (must be 0 per specs/001 P04; ${transportMode}).`,
      });
    }

    // -----------------------------------------------------------------------
    // 4. NET-F05-local-overwrite: 4 MiB baseline with 1-chunk (12.5%) localized overwrite
    // -----------------------------------------------------------------------
    {
      const totalSize = 4 * 1024 * 1024;
      const chunkSize = 512 * 1024;
      const base = makeIncompressiblePayload(totalSize);
      const modified = new Uint8Array(base);
      // Overwrite 80 KiB inside chunk 3 (2% of total file)
      modified.set(makeIncompressiblePayload(80 * 1024), chunkSize * 3 + 1024);

      const baseChunkHashes = new Set<string>();
      for (let off = 0; off < totalSize; off += chunkSize) {
        baseChunkHashes.add(sha256Hex(base.subarray(off, off + chunkSize)));
      }

      const durations: number[] = [];
      let deltaCounter = createWireCounter();
      const changed = [];
      for (let off = 0; off < totalSize; off += chunkSize) {
        const part = modified.subarray(off, off + chunkSize);
        if (!baseChunkHashes.has(sha256Hex(part))) changed.push(part);
      }
      const journals = nativeJournals(changed);
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('f05_overwrite');
        const c = createWireCounter();
        const t0 = performance.now();
        for (const wire of journals) await sp.putBlock(c, wire);
        durations.push(performance.now() - t0);
        deltaCounter = c;
      }
      const totalWire = deltaCounter.httpBodyBytes + deltaCounter.estimatedHttpHeaderBytes;
      const dist = computeDistribution(durations);
      results.push({
        scenarioId: 'NET-F05-local-overwrite-4MiB',
        specRef: 'specs/005 F05 / specs/001 T15',
        transportMode,
        description: `Simulated 4 MiB file with 80 KiB (2%) localized overwrite -> signed/encrypted upload of ${journals.length}/8 changed chunks`,
        logicalPayloadBytes: 80 * 1024,
        httpBodyBytes: deltaCounter.httpBodyBytes,
        estimatedHttpHeaderBytes: deltaCounter.estimatedHttpHeaderBytes,
        totalWireBytes: totalWire,
        controlOverheadBytes: Math.max(0, totalWire - 80 * 1024),
        payloadEfficiencyRatio: (80 * 1024) / totalWire,
        httpRequests: deltaCounter.httpRequests,
        serialRoundTrips: deltaCounter.serialRoundTrips,
        durationMs: dist,
        effectivePayloadMiBPerSec:
          (totalSize / (1024 * 1024)) / Math.max(dist.median / 1000, 1e-6),
        projectedProfiles: computeAllProfileLowerBounds(totalWire, deltaCounter.serialRoundTrips, {
          diskFsyncWriteBytesPerSec: options?.diskFsyncWriteBytesPerSec,
        }),
        notes: `Transferred ${(totalWire / 1024).toFixed(1)} KiB instead of 4096 KiB full file (${(totalSize / totalWire).toFixed(1)}x traffic reduction; ${transportMode}).`,
      });
    }
  } finally {
    await srv.stop();
  }

  return results;
}
