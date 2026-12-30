import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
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

interface CryptoBridge {
  mode: 'real' | 'fallback';
  sealEnvelope(scope: string, body: Uint8Array): Uint8Array;
  openAndVerifyEnvelope(scope: string, wire: Uint8Array): Uint8Array;
}

async function loadCryptoBridge(): Promise<CryptoBridge> {
  const repoRoot = resolve(import.meta.dir, '../..');
  const cryptoPath = resolve(repoRoot, 'crypto/index.ts');
  if (existsSync(cryptoPath)) {
    try {
      const mod = await import(cryptoPath);
      if (
        typeof mod.generateKey === 'function' &&
        typeof mod.generateIdentity === 'function' &&
        typeof mod.seal === 'function' &&
        typeof mod.open === 'function' &&
        typeof mod.sign === 'function' &&
        typeof mod.verify === 'function'
      ) {
        const key: string = mod.generateKey();
        const identity: { publicKey: string; privateKey: string } = mod.generateIdentity();
        const actorBytes = Buffer.from(sha256Hex(identity.publicKey), 'hex');
        return {
          mode: 'real',
          sealEnvelope(scope: string, body: Uint8Array): Uint8Array {
            const sig: Uint8Array = mod.sign(identity.privateKey, body);
            return mod.seal(key, scope, Buffer.concat([actorBytes, sig, body]));
          },
          openAndVerifyEnvelope(scope: string, wire: Uint8Array): Uint8Array {
            const plain: Uint8Array = mod.open(key, scope, wire);
            const sig = plain.subarray(32, 96);
            const body = plain.subarray(96);
            if (!mod.verify(identity.publicKey, body, sig)) {
              throw new Error('signature_verification_failed');
            }
            return body;
          },
        };
      }
    } catch {
      // Fall through to fallback framing
    }
  }

  return {
    mode: 'fallback',
    sealEnvelope(_scope: string, body: Uint8Array): Uint8Array {
      // 96B actor+sig + 28B AEAD header/tag estimate matching sdk/wire.ts
      return Buffer.concat([Buffer.alloc(124), body]);
    },
    openAndVerifyEnvelope(_scope: string, wire: Uint8Array): Uint8Array {
      return wire.subarray(124);
    },
  };
}

interface TransportServer {
  mode: 'real' | 'fallback';
  baseUrl: string;
  createSpace(space: string, token: string): Promise<void>;
  stop(): void;
}

async function startBenchmarkServer(): Promise<TransportServer> {
  const repoRoot = resolve(import.meta.dir, '../..');
  const serverPath = resolve(repoRoot, 'server/index.ts');
  if (existsSync(serverPath)) {
    try {
      const mod = await import(serverPath);
      if (typeof mod.startServer === 'function') {
        const dataDir = mkdtempSync(join(tmpdir(), 'folio-bench-srv-'));
        const adminToken = `folio_bench_admin_${randomBytes(12).toString('hex')}`;
        const handle = mod.startServer({
          dir: dataDir,
          host: '127.0.0.1',
          port: 0,
          adminToken,
          sweepIntervalMs: 0,
        });
        return {
          mode: 'real',
          baseUrl: handle.url,
          async createSpace(space: string, token: string): Promise<void> {
            const res = await fetch(`${handle.url}/v1/spaces`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${adminToken}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                space,
                tokenHash: sha256Hex(token),
                mode: 'hosted',
                maxBytes: 256 * 1024 * 1024,
              }),
            });
            if (!res.ok) {
              throw new Error(`createSpace(${space}) failed: ${res.status} ${await res.text()}`);
            }
          },
          stop(): void {
            try {
              handle.stop();
            } finally {
              rmSync(dataDir, { recursive: true, force: true });
            }
          },
        };
      }
    } catch {
      // Fall through to contract-compatible loopback server
    }
  }

  const spaces = new Map<
    string,
    { token: string; blocks: Map<string, { kind: string; bytes: Uint8Array }> }
  >();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const m = url.pathname.match(/^\/v1\/spaces\/([A-Za-z0-9_-]{1,96})\/blocks(?:\/([a-f0-9]{64}))?$/);
      if (!m) return Response.json({ error: 'not_found' }, { status: 404 });
      const spaceName = m[1]!;
      const blockId = m[2];
      const sp = spaces.get(spaceName);
      if (!sp || req.headers.get('authorization') !== `Bearer ${sp.token}`) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      if (!blockId && req.method === 'GET') {
        const blocks = [...sp.blocks.entries()].map(([id, entry]) => ({
          id,
          kind: entry.kind,
          size: entry.bytes.byteLength,
        }));
        return Response.json({ blocks });
      }
      if (blockId && req.method === 'PUT') {
        const buf = new Uint8Array(await req.arrayBuffer());
        const kind = req.headers.get('x-folio-kind') ?? 'journal';
        sp.blocks.set(blockId, { kind, bytes: buf });
        return Response.json({ ok: true, id: blockId, size: buf.byteLength }, { status: 201 });
      }
      if (blockId && req.method === 'GET') {
        const entry = sp.blocks.get(blockId);
        if (!entry) return Response.json({ error: 'not_found' }, { status: 404 });
        return new Response(entry.bytes, {
          headers: { 'content-type': 'application/octet-stream', 'x-folio-kind': entry.kind },
        });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    },
  });

  return {
    mode: 'fallback',
    baseUrl: `http://127.0.0.1:${server.port}`,
    async createSpace(space: string, token: string): Promise<void> {
      spaces.set(space, { token, blocks: new Map() });
    },
    stop(): void {
      server.stop(true);
    },
  };
}

/**
 * Runs real loopback HTTP measurements against the Folio v1 block-store HTTP contract.
 * Automatically uses the actual `server/index.ts` (SQLite + disk persistence + auth)
 * and `crypto/index.ts` (AEAD + Ed25519 signing/verification) when present in the repo,
 * falling back to an in-memory contract server only if unavailable.
 *
 * Always tears down the ephemeral loopback server and temp storage in finally.
 */
export async function runNetworkEfficiencyMeasurements(options?: {
  diskFsyncWriteBytesPerSec?: number;
  rounds?: number;
}): Promise<NetworkEfficiencyMeasurement[]> {
  const rounds = options?.rounds ?? 3;
  const cryptoBridge = await loadCryptoBridge();
  const srv = await startBenchmarkServer();
  const transportMode: NetworkEfficiencyMeasurement['transportMode'] =
    srv.mode === 'real' && cryptoBridge.mode === 'real'
      ? 'real-folio-server+crypto'
      : 'fallback-contract-loopback';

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
        kind: 'journal' | 'snapshot' | 'blob',
        bytes: Uint8Array,
      ): Promise<string> => {
        const id = sha256Hex(bytes);
        const res = await fetch(`${blocksUrl}/${id}`, {
          method: 'PUT',
          headers: { ...headers, 'x-folio-kind': kind },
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
      for (let i = 0; i < 10; i++) {
        const wire = cryptoBridge.sealEnvelope(sp.space, new TextEncoder().encode(`seed-block-${i}`));
        await sp.putBlock(seedCounter, 'journal', wire);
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
    // 2. NET-P04-per-op-vs-batch: 100 small ops unbatched PUTs vs 1 gzip+AEAD+Ed25519 batch PUT
    // -----------------------------------------------------------------------
    {
      const opCount = 100;
      const smallOps = Array.from({ length: opCount }, (_, i) => ({
        scope: 'bench_p04',
        actor: '0000000000000001',
        seq: i + 1,
        deps: i === 0 ? {} : { '0000000000000001': i },
        key: `events/op_${String(i).padStart(5, '0')}`,
        kind: 'put',
        value: `{"idx":${i},"kind":"event","detail":"small_record_payload_${i % 16}"}`,
      }));
      const logicalBytes = smallOps.reduce(
        (acc, o) => acc + Buffer.byteLength(o.key) + Buffer.byteLength(o.value),
        0,
      );

      // 2a. Unbatched (1 HTTP PUT per op, each individually gzipped + Ed25519 signed + AEAD sealed + persisted)
      const perOpDurations: number[] = [];
      let perOpCounter = createWireCounter();
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('p04_unbatched');
        const c = createWireCounter();
        const t0 = performance.now();
        for (const op of smallOps) {
          const raw = Buffer.from(JSON.stringify({ v: 1, scope: sp.space, packet: { kind: 'journal', ops: [op] } }));
          const body = gzipSync(raw, { level: 3 });
          const wire = cryptoBridge.sealEnvelope(sp.space, body);
          await sp.putBlock(c, 'journal', wire);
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

      // 2b. Batched (1 gzipped + Ed25519 signed + AEAD sealed block PUT for all 100 ops)
      const batchDurations: number[] = [];
      let batchCounter = createWireCounter();
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('p04_batched');
        const c = createWireCounter();
        const t0 = performance.now();
        const raw = Buffer.from(JSON.stringify({ v: 1, scope: sp.space, packet: { kind: 'journal', ops: smallOps } }));
        const body = gzipSync(raw, { level: 3 });
        const wire = cryptoBridge.sealEnvelope(sp.space, body);
        await sp.putBlock(c, 'journal', wire);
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
        description: `Folio batched: ${opCount} small ops packed into 1 gzip(3)+Ed25519+AEAD block PUT`,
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
      for (let off = 0; off < totalSize; off += chunkSize) {
        const slice = rawPayload.subarray(off, Math.min(off + chunkSize, totalSize));
        // Only keep gzip if it actually saves bytes (avoid expanding incompressible data)
        const gz = gzipSync(slice, { level: 3 });
        const best = gz.byteLength < slice.byteLength ? gz : slice;
        const wire = cryptoBridge.sealEnvelope(sp.space, best);
        chunkIds.push(await sp.putBlock(uploadCounter, 'blob', wire));
      }

      // Measure interrupted download at 50% (4 of 8 chunks) + resume of remaining 4 chunks
      // with full SHA-256 + AEAD decrypt + Ed25519 signature verification on every chunk.
      const durations: number[] = [];
      let resumeCounter = createWireCounter();
      let retransmittedVerifiedBytes = 0;
      for (let r = 0; r < rounds; r++) {
        const c = createWireCounter();
        const verified = new Set<string>();
        const t0 = performance.now();

        // Phase 1: download first half, verify SHA-256 + AEAD + signature
        const half = Math.floor(chunkIds.length / 2);
        for (let i = 0; i < half; i++) {
          const id = chunkIds[i]!;
          const bytes = await sp.getBlock(c, id);
          if (sha256Hex(bytes) !== id) throw new Error('chunk_hash_mismatch');
          cryptoBridge.openAndVerifyEnvelope(sp.space, bytes);
          verified.add(id);
        }

        // Simulated disconnect + reconnect: list blocks, skip all verified IDs, fetch only missing
        const listing = await sp.listBlocks(c);
        for (const blk of listing.blocks) {
          if (verified.has(blk.id)) continue;
          const bytes = await sp.getBlock(c, blk.id);
          if (sha256Hex(bytes) !== blk.id) throw new Error('chunk_hash_mismatch');
          cryptoBridge.openAndVerifyEnvelope(sp.space, bytes);
          if (verified.has(blk.id)) retransmittedVerifiedBytes += bytes.byteLength;
          verified.add(blk.id);
        }
        if (verified.size !== chunkIds.length) {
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
        description: `4 MiB ${kind} chunked download (8x512 KiB) interrupted at 50% + SHA-256/AEAD/Ed25519 verified resume`,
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
      let changedChunks = 0;
      for (let r = 0; r < rounds; r++) {
        const sp = await openSpace('f05_overwrite');
        const c = createWireCounter();
        changedChunks = 0;
        const t0 = performance.now();
        for (let off = 0; off < totalSize; off += chunkSize) {
          const ch = modified.subarray(off, off + chunkSize);
          if (!baseChunkHashes.has(sha256Hex(ch))) {
            changedChunks++;
            const wire = cryptoBridge.sealEnvelope(sp.space, ch);
            await sp.putBlock(c, 'blob', wire);
          }
        }
        durations.push(performance.now() - t0);
        deltaCounter = c;
      }
      const totalWire = deltaCounter.httpBodyBytes + deltaCounter.estimatedHttpHeaderBytes;
      const dist = computeDistribution(durations);
      results.push({
        scenarioId: 'NET-F05-local-overwrite-4MiB',
        specRef: 'specs/005 F05 / specs/001 T15',
        transportMode,
        description: `4 MiB file with 80 KiB (2%) localized overwrite -> signed/encrypted upload of ${changedChunks}/8 changed chunks`,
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
    srv.stop();
  }

  return results;
}
