import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  LinkLowerBoundEstimate,
  LocalCeilingProbe,
  NetworkProfile,
} from './types.ts';
import { computeDistribution } from './stats.ts';

/**
 * Mandatory network profiles specified in specs/005 §4.2:
 * - LAN: 1 Gbit/s, 1 ms RTT, 0% loss
 * - WAN: 100 Mbit/s, 40 ms RTT, 0% loss
 * - Weak: 10 Mbit/s, 150 ms RTT, 1% loss
 */
export const SPEC_005_NETWORK_PROFILES: readonly NetworkProfile[] = [
  {
    id: 'lan',
    label: 'LAN (1 Gbit/s, 1 ms RTT, 0% loss)',
    bandwidthBitsPerSec: 1_000_000_000,
    rttMs: 1,
    packetLossRate: 0,
  },
  {
    id: 'wan',
    label: 'WAN (100 Mbit/s, 40 ms RTT, 0% loss)',
    bandwidthBitsPerSec: 100_000_000,
    rttMs: 40,
    packetLossRate: 0,
  },
  {
    id: 'weak',
    label: 'Weak (10 Mbit/s, 150 ms RTT, 1% loss)',
    bandwidthBitsPerSec: 10_000_000,
    rttMs: 150,
    packetLossRate: 0.01,
  },
];

/**
 * Computes physical lower bounds per specs/005 §5:
 * - Wire transmission lower bound: (wireBytes * 8 / bandwidthBitsPerSec) * 1000 * lossPenaltyFactor
 * - Serial RTT lower bound: serialRoundTrips * rttMs
 * - Local storage lower bound: (wireBytes / diskFsyncWriteBytesPerSec) * 1000 (if measured)
 * - Overlapped lower bound: max(tx, rtt, disk)
 * - Serialized lower bound: tx + rtt + disk
 */
export function computeLinkLowerBound(
  profile: NetworkProfile,
  wireBytes: number,
  serialRoundTrips: number,
  options?: {
    diskFsyncWriteBytesPerSec?: number;
    fastestComparatorMs?: number | null;
  },
): LinkLowerBoundEstimate {
  const lossPenaltyFactor =
    profile.packetLossRate > 0 && profile.packetLossRate < 1
      ? 1 / (1 - profile.packetLossRate)
      : 1;

  const rawTxMs = ((wireBytes * 8) / profile.bandwidthBitsPerSec) * 1000;
  const txLowerBoundMs = rawTxMs * lossPenaltyFactor;
  const rttLowerBoundMs = serialRoundTrips * profile.rttMs;
  const diskLowerBoundMs =
    options?.diskFsyncWriteBytesPerSec && options.diskFsyncWriteBytesPerSec > 0
      ? (wireBytes / options.diskFsyncWriteBytesPerSec) * 1000
      : 0;

  const overlappedLowerBoundMs = Math.max(txLowerBoundMs, rttLowerBoundMs, diskLowerBoundMs);
  const serializedLowerBoundMs = txLowerBoundMs + rttLowerBoundMs + diskLowerBoundMs;

  let maxTheoreticalSpeedupVsFastestComparator: number | null = null;
  let bandwidthBoundAt100x: boolean | null = null;

  if (
    options?.fastestComparatorMs !== undefined &&
    options.fastestComparatorMs !== null &&
    options.fastestComparatorMs > 0 &&
    overlappedLowerBoundMs > 0
  ) {
    maxTheoreticalSpeedupVsFastestComparator =
      options.fastestComparatorMs / overlappedLowerBoundMs;
    bandwidthBoundAt100x = maxTheoreticalSpeedupVsFastestComparator < 100;
  }

  return {
    profile,
    wireBytes,
    serialRoundTrips,
    txLowerBoundMs,
    rttLowerBoundMs,
    lossPenaltyFactor,
    diskLowerBoundMs,
    overlappedLowerBoundMs,
    serializedLowerBoundMs,
    maxTheoreticalSpeedupVsFastestComparator,
    bandwidthBoundAt100x,
  };
}

export function computeAllProfileLowerBounds(
  wireBytes: number,
  serialRoundTrips: number,
  options?: {
    diskFsyncWriteBytesPerSec?: number;
    fastestComparatorMs?: number | null;
  },
): LinkLowerBoundEstimate[] {
  return SPEC_005_NETWORK_PROFILES.map((profile) =>
    computeLinkLowerBound(profile, wireBytes, serialRoundTrips, options),
  );
}

/**
 * Runs actual local hardware probes (loopback HTTP throughput, loopback RTT, sequential disk write,
 * and fsync disk write) using bounded memory (default 8 MiB) and cleans up all resources.
 */
export async function probeLocalCeilings(probePayloadBytes = 8 * 1024 * 1024): Promise<LocalCeilingProbe> {
  // 1. Loopback HTTP throughput & RTT probe via ephemeral Bun.serve on 127.0.0.1:0
  const payload = new Uint8Array(probePayloadBytes);
  for (let i = 0; i < payload.length; i += 4096) {
    payload[i] = (i >>> 12) & 0xff;
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/ping') {
        return new Response('ok');
      }
      if (url.pathname === '/sink' && req.method === 'PUT') {
        return req.arrayBuffer().then((buf) => new Response(String(buf.byteLength)));
      }
      return new Response('not_found', { status: 404 });
    },
  });

  let loopbackHttpThroughputBytesPerSec = 0;
  const rttSamples: number[] = [];
  try {
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Warmup ping
    await (await fetch(`${baseUrl}/ping`)).text();
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/ping`);
      await res.text();
      rttSamples.push(performance.now() - t0);
    }

    // Throughput probe: 4 consecutive PUTs of probePayloadBytes (total 32 MiB by default)
    const iterations = 4;
    // Warmup 1 MiB
    await (await fetch(`${baseUrl}/sink`, { method: 'PUT', body: payload.subarray(0, 1024 * 1024) })).text();
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      const res = await fetch(`${baseUrl}/sink`, { method: 'PUT', body: payload });
      await res.text();
    }
    const elapsedSec = (performance.now() - t0) / 1000;
    loopbackHttpThroughputBytesPerSec = (probePayloadBytes * iterations) / Math.max(elapsedSec, 1e-6);
  } finally {
    server.stop(true);
  }

  // 2. Local disk sequential write & fsync write throughput probe
  const dir = mkdtempSync(join(tmpdir(), 'folio-bench-phys-'));
  let diskSequentialWriteBytesPerSec = 0;
  let diskFsyncWriteBytesPerSec = 0;
  try {
    const seqPath = join(dir, 'seq.bin');
    const fdSeq = openSync(seqPath, 'w');
    try {
      const t0 = performance.now();
      writeSync(fdSeq, payload);
      const elapsedSec = (performance.now() - t0) / 1000;
      diskSequentialWriteBytesPerSec = probePayloadBytes / Math.max(elapsedSec, 1e-6);
    } finally {
      closeSync(fdSeq);
    }

    const fsyncPath = join(dir, 'fsync.bin');
    const fdSync = openSync(fsyncPath, 'w');
    try {
      const t0 = performance.now();
      writeSync(fdSync, payload);
      fsyncSync(fdSync);
      const elapsedSec = (performance.now() - t0) / 1000;
      diskFsyncWriteBytesPerSec = probePayloadBytes / Math.max(elapsedSec, 1e-6);
    } finally {
      closeSync(fdSync);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  return {
    loopbackHttpThroughputBytesPerSec,
    loopbackHttpThroughputMiBPerSec: loopbackHttpThroughputBytesPerSec / (1024 * 1024),
    loopbackHttpRttMs: computeDistribution(rttSamples),
    diskSequentialWriteBytesPerSec,
    diskSequentialWriteMiBPerSec: diskSequentialWriteBytesPerSec / (1024 * 1024),
    diskFsyncWriteBytesPerSec,
    diskFsyncWriteMiBPerSec: diskFsyncWriteBytesPerSec / (1024 * 1024),
    probePayloadBytes,
  };
}

/**
 * Reproduces the exact specs/005 §5 reference calculation:
 * 1 GiB (1,073,741,824 bytes) incompressible payload over 1 Gbit/s LAN -> ~8.59 s minimum wire time.
 */
export function buildSpec005OneGiBSanityCheck(
  diskFsyncWriteBytesPerSec?: number,
): LinkLowerBoundEstimate[] {
  const oneGiB = 1024 * 1024 * 1024;
  // Comparator = 10,000 ms (10 s) as given in specs/005 §5
  return computeAllProfileLowerBounds(oneGiB, 1, {
    diskFsyncWriteBytesPerSec,
    fastestComparatorMs: 10_000,
  });
}
