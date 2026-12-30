# Folio Benchmarks Baseline Report (specs/005)

- **Overall Acceptance Status**: `failed` — Failed: Folio Core did not reach the specs/005 >= 100x 95% CI lower bound on one or more verified kernel comparators (and full end-to-end acceptance items remain unverified).
- **Timestamp**: 2026-12-30T17:06:00.590Z
- **Git Commit**: `33469d8`
- **Host**: Apple M4 Pro (12 cores, 64 GiB RAM), macOS 27.3 (26C62), Bun 1.5.0
- **Protocol**: profile=`standard`, rounds=10 (paired randomized order), warmup=2, seed=2026005

## Registered Engines

| Engine | Version | Available | Concurrency Model | Notes |
| --- | --- | --- | --- | --- |
| Folio Core (Blood FFI reduce) (`folio-core`) | `abi-1.0` | yes | `mvr-with-delete-tips` | SDK applyDelta invokes Blood on the affected registers and full version vector. Kernel wire estimate uses JSON+gzip(3), excluding encryption and signature costs. |
| Automerge (`automerge`) | `3.6.0` | yes | `mvr-add-wins` | Pinned official @automerge/automerge WASM build. Retains multi-value map conflicts via getConflicts(); uses add-wins for concurrent delete vs put. Snapshot uses A.save()/A.load(); incremental uses A.saveIncremental()/A.loadIncremental(). Explicitly frees WASM doc handles after each round. |
| Loro (`loro`) | `1.21.4` | yes | `lww-map` | Pinned official loro-crdt WASM build. LoroMap is LWW (does not retain losing concurrent branches as MVR conflicts). F01 measures both full snapshot and shallow-snapshot at current frontiers (fastest official mode per specs/005 §2). |

## Kernel Workload Baselines

### F01-init-snapshot (specs/005 F01 / specs/001 P01)

Fresh device initialization (snapshot export + load + tail catch-up) — 3050 measured ops, logical payload 524.4 KiB, seed=2026006.

| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `folio-core` | `ok` (10/10) | 2.355 ms | 2.523 ms | n/a | 1,295,092 op/s | 114.1 KiB (0.22x) | 2.206 ms / 0.136 ms | 431.75 MiB | comparable (live 1000/1000, conflicts 0/0) |
| `automerge` | `ok` (10/10) | 561.78 ms | 581.28 ms | n/a | 5,429 op/s | 302.8 KiB (0.58x) | 563.75 ms / 1.618 ms | 431.75 MiB | comparable (live 1000/1000, conflicts 0/0) |
| `loro` | `ok` (10/10) | 19.96 ms | 20.95 ms | n/a | 152,777 op/s | 825.6 KiB (1.57x) | 22.03 ms / 1.069 ms | 430.33 MiB | comparable (live 1000/1000, conflicts 0/0) |

| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `automerge@3.6.0` | `totalMs` | 2.355 ms | 561.78 ms | 239.93x [231.22x, 251.55x] | `pass`: Paired bootstrap 95% CI lower bound (231.22x) >= 100x. |
| `loro@1.21.4` | `totalMs` | 2.355 ms | 19.96 ms | 8.52x [8.08x, 8.75x] | `fail_below_100x`: Paired bootstrap 95% CI [8.08x, 8.75x] (median 8.52x) is below 100x acceptance threshold. |

- **Link Lower Bounds (min comparator wire bytes)**: LAN >= 2.481 ms (tx 2.481 ms, rtt 1.000 ms, 100x physics-bound) | WAN >= 40.00 ms (tx 24.81 ms, rtt 40.00 ms, 100x physics-bound) | WEAK >= 250.59 ms (tx 250.59 ms, rtt 150.00 ms, 100x physics-bound)

### F02-mixed-delta (specs/005 F02)

Mixed incremental delta (add/update/delete/move across 2 replicas) — 125 measured ops, logical payload 39.9 KiB, seed=2026007.

| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `folio-core` | `ok` (10/10) | 0.857 ms | 0.889 ms | n/a | 145,928 op/s | 9.5 KiB (0.24x) | 0.863 ms / 0.019 ms | 481.72 MiB | comparable (live 1001/1001, conflicts 0/0) |
| `automerge` | `ok` (10/10) | 51.73 ms | 52.88 ms | n/a | 2,416 op/s | 44.1 KiB (1.11x) | 52.12 ms / 0.199 ms | 477.61 MiB | comparable (live 1001/1001, conflicts 0/0) |
| `loro` | `ok` (10/10) | 3.827 ms | 3.971 ms | n/a | 32,661 op/s | 40.5 KiB (1.01x) | 3.976 ms / 0.229 ms | 480.17 MiB | comparable (live 1001/1001, conflicts 0/0) |

| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `automerge@3.6.0` | `totalMs` | 0.857 ms | 51.73 ms | 61.11x [59.83x, 63.54x] | `fail_below_100x`: Paired bootstrap 95% CI [59.83x, 63.54x] (median 61.11x) is below 100x acceptance threshold. |
| `loro@1.21.4` | `totalMs` | 0.857 ms | 3.827 ms | 4.51x [4.37x, 4.73x] | `fail_below_100x`: Paired bootstrap 95% CI [4.37x, 4.73x] (median 4.51x) is below 100x acceptance threshold. |

- **Link Lower Bounds (min comparator wire bytes)**: LAN >= 1.000 ms (tx 0.331 ms, rtt 1.000 ms, 100x physics-bound) | WAN >= 40.00 ms (tx 3.315 ms, rtt 40.00 ms, 100x physics-bound) | WEAK >= 150.00 ms (tx 33.48 ms, rtt 150.00 ms, 100x physics-bound)

### F03-realtime-op (specs/005 F03)

Real-time single-op commit + delta encode + decode + apply (100B & 4KiB) — 100 measured ops, logical payload 205.7 KiB, seed=2026008.

| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `folio-core` | `ok` (10/10) | 2.560 ms | 2.857 ms | 0.041 ms | 39,057 op/s | 67.9 KiB (0.33x) | 2.250 ms / 0.329 ms | 487.58 MiB | comparable (live 100/100, conflicts 0/0) |
| `automerge` | `ok` (10/10) | 248.51 ms | 259.75 ms | 4.931 ms | 402 op/s | 219.8 KiB (1.07x) | 255.74 ms / 1.074 ms | 487.60 MiB | comparable (live 100/100, conflicts 0/0) |
| `loro` | `ok` (10/10) | 2.373 ms | 2.770 ms | 0.030 ms | 42,135 op/s | 214.3 KiB (1.04x) | 4.185 ms / 0.120 ms | 487.88 MiB | comparable (live 100/100, conflicts 0/0) |

| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `automerge@3.6.0` | `p95LatencyMs` | 0.041 ms | 4.931 ms | 122.87x [112.36x, 127.96x] | `pass`: Paired bootstrap 95% CI lower bound (112.36x) >= 100x. |
| `loro@1.21.4` | `p95LatencyMs` | 0.041 ms | 0.030 ms | 0.74x [0.69x, 0.80x] | `fail_below_100x`: Paired bootstrap 95% CI [0.69x, 0.80x] (median 0.74x) is below 100x acceptance threshold. |

- **Link Lower Bounds (min comparator wire bytes)**: LAN >= 100.00 ms (tx 1.755 ms, rtt 100.00 ms, 100x physics-bound) | WAN >= 4.00 s (tx 17.55 ms, rtt 4.00 s, 100x physics-bound) | WEAK >= 15.00 s (tx 177.31 ms, rtt 15.00 s, 100x physics-bound)

### F04-hotspot-concurrent (specs/005 F04 / specs/001 P03)

High-contention hotspot (3 actors, 90% ops on 1% keys + concurrent conflicts & resolve) — 616 measured ops, logical payload 14.0 KiB, seed=2026009.

| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `folio-core` | `ok` (10/10) | 1.677 ms | 1.751 ms | n/a | 367,339 op/s | 7.5 KiB (0.54x) | 1.648 ms / 0.032 ms | 490.89 MiB | comparable (live 103/103, conflicts 11/11) |
| `automerge` | `ok` (10/10) | 103.97 ms | 108.15 ms | n/a | 5,925 op/s | 39.4 KiB (2.81x) | 107.53 ms / 0.399 ms | 491.20 MiB | comparable (live 103/103, conflicts 11/11) |
| `loro` | `ok` (10/10) | 1.510 ms | 1.585 ms | n/a | 407,896 op/s | 10.7 KiB (0.76x) | 1.848 ms / 0.057 ms | 491.20 MiB | partial-semantics (live 103/103, conflicts 0/11) |

| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `automerge@3.6.0` | `totalMs` | 1.677 ms | 103.97 ms | 61.99x [61.08x, 64.91x] | `fail_below_100x`: Paired bootstrap 95% CI [61.08x, 64.91x] (median 61.99x) is below 100x acceptance threshold. |
| `loro@1.21.4` | `totalMs` | 1.677 ms | 1.510 ms | 0.91x [0.87x, 0.93x] | `incomparable`: Semantic boundary mismatch (specs/005 §2): Converges on all non-conflicting keys and selects a valid winner, but LWW Map drops losing concurrent branches on 11/11 unresolved conflict keys (specs/005 §2 semantic boundary). |

- **Link Lower Bounds (min comparator wire bytes)**: LAN >= 1.000 ms (tx 0.088 ms, rtt 1.000 ms, 100x physics-bound) | WAN >= 40.00 ms (tx 0.878 ms, rtt 40.00 ms, 100x physics-bound) | WEAK >= 150.00 ms (tx 8.869 ms, rtt 150.00 ms, 100x physics-bound)

### F06-protocol-batch (specs/005 F06 / specs/001 P04)

Protocol batch throughput (small structured ops encode + decode + apply) — 1000 measured ops, logical payload 85.9 KiB, seed=2026011.

| Engine | Status | Median Total | P95 Total | Per-Op P95 | Median Throughput | Wire Bytes (Amp) | CPU User / Sys | Peak RSS | Correctness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `folio-core` | `ok` (10/10) | 3.142 ms | 3.271 ms | n/a | 318,282 op/s | 16.0 KiB (0.19x) | 3.043 ms / 0.077 ms | 498.33 MiB | comparable (live 1000/1000, conflicts 0/0) |
| `automerge` | `ok` (10/10) | 120.70 ms | 121.97 ms | n/a | 8,285 op/s | 129.5 KiB (1.51x) | 121.33 ms / 0.757 ms | 497.89 MiB | comparable (live 1000/1000, conflicts 0/0) |
| `loro` | `ok` (10/10) | 1.533 ms | 1.604 ms | n/a | 652,227 op/s | 88.9 KiB (1.04x) | 1.695 ms / 0.043 ms | 498.16 MiB | comparable (live 1000/1000, conflicts 0/0) |

| Comparator | Metric | Folio | Comparator | Speedup Median (95% CI) | Verdict |
| --- | --- | --- | --- | --- | --- |
| `automerge@3.6.0` | `totalMs` | 3.142 ms | 120.70 ms | 38.28x [37.76x, 39.84x] | `fail_below_100x`: Paired bootstrap 95% CI [37.76x, 39.84x] (median 38.28x) is below 100x acceptance threshold. |
| `loro@1.21.4` | `totalMs` | 3.142 ms | 1.533 ms | 0.49x [0.47x, 0.51x] | `fail_below_100x`: Paired bootstrap 95% CI [0.47x, 0.51x] (median 0.49x) is below 100x acceptance threshold. |

- **Link Lower Bounds (min comparator wire bytes)**: LAN >= 1.000 ms (tx 0.728 ms, rtt 1.000 ms, 100x physics-bound) | WAN >= 40.00 ms (tx 7.283 ms, rtt 40.00 ms, 100x physics-bound) | WEAK >= 150.00 ms (tx 73.57 ms, rtt 150.00 ms, 100x physics-bound)

## Physical Ceilings & Link Lower Bounds (specs/005 §5)

### Measured Local Hardware Ceilings

| Probe | Measured Value |
| --- | --- |
| Loopback HTTP Throughput (8.00 MiB PUT x4) | 2415.7 MiB/s |
| Loopback HTTP RTT (30 pings) | P50 0.086 ms, P95 0.113 ms, Max 0.133 ms |
| Disk Sequential Write (8.00 MiB) | 12259.7 MiB/s |
| Disk fsync Write (8.00 MiB) | 1279.9 MiB/s |

### specs/005 §5 Sanity Check: 1 GiB Incompressible Fresh Receive (vs 10s comparator)

| Network Profile | Wire Lower Bound | RTT Bound | Disk fsync Bound | Overlapped Bound | Max Speedup vs 10s | 100x Bandwidth-Bound? |
| --- | --- | --- | --- | --- | --- | --- |
| LAN (1 Gbit/s, 1 ms RTT, 0% loss) | 8.59 s | 1.000 ms | 800.09 ms | 8.59 s | 1.16x | YES (physics-bound) |
| WAN (100 Mbit/s, 40 ms RTT, 0% loss) | 85.90 s | 40.00 ms | 800.09 ms | 85.90 s | 0.12x | YES (physics-bound) |
| Weak (10 Mbit/s, 150 ms RTT, 1% loss) | 867.67 s | 150.00 ms | 800.09 ms | 867.67 s | 0.01x | YES (physics-bound) |

## Loopback HTTP Network Efficiency (Folio Block Protocol)

- **Transport Mode**: `real-folio-server+crypto`

| Scenario | Logical Payload | Total Wire (Body + Est. Headers) | Requests / RTTs | Loopback Median | Effective Payload Rate | WAN (100M/40ms) Bound | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `NET-F06-noop-poll` | 0 B | 1.3 KiB (1.0 KiB + 305 B) | 1 / 1 | 0.150 ms | 0.0 MiB/s | 40.11 ms | Single GET /v1/spaces/{space}/blocks confirming no missing blocks (real-folio-server+crypto). |
| `NET-P04-unbatched-100ops` | 7.3 KiB | 94.4 KiB (54.8 KiB + 39.6 KiB) | 100 / 100 | 52.73 ms | 0.1 MiB/s | 4.01 s | Demonstrates serial RTT, per-block fsync, and per-request HTTP + crypto envelope amplification (real-folio-server+crypto). |
| `NET-P04-batched-100ops` | 7.3 KiB | 2.0 KiB (1.6 KiB + 404 B) | 1 / 1 | 0.564 ms | 12.6 MiB/s | 40.17 ms | Reduces HTTP requests 100->1, wire bytes 96620->2059 (46.9x smaller), loopback latency 93.5x faster (real-folio-server+crypto). |
| `NET-F05-resume-4MiB-incompressible` | 4.00 MiB | 4.01 MiB (4.00 MiB + 3.3 KiB) | 9 / 9 | 8.139 ms | 491.4 MiB/s | 699.11 ms | Verified-chunk retransmitted bytes = 0 (must be 0 per specs/001 P04; real-folio-server+crypto). |
| `NET-F05-resume-4MiB-compressible` | 4.00 MiB | 172.0 KiB (168.7 KiB + 3.3 KiB) | 9 / 9 | 1.631 ms | 2452.6 MiB/s | 374.22 ms | Verified-chunk retransmitted bytes = 0 (must be 0 per specs/001 P04; real-folio-server+crypto). |
| `NET-F05-local-overwrite-4MiB` | 80.0 KiB | 512.8 KiB (512.4 KiB + 406 B) | 1 / 1 | 3.316 ms | 1206.4 MiB/s | 82.40 ms | Transferred 512.8 KiB instead of 4096 KiB full file (8.0x traffic reduction; real-folio-server+crypto). |

## Honest Gaps & Acceptance Blockers

- Profile "standard" uses scaled in-memory kernel workloads for fast reproducible baseline tracking; full specs/005 acceptance requires 100k Markdown / 1M SQLite objects (F01/F02), 1,000+ realtime ops/round (F03), 5-min sustained throughput (F04), 1 GiB real link transfers (F05), and 30-min idle tests (F06).
- External end-to-end comparators not yet integrated in this standalone kernel harness: Runmark PeerStore, Syncthing, Obsidian Sync, restic/Borg, and full multi-tenant/cross-language host suites (F07, F08 across Swift/Kotlin/Yuri/Runmark).
- In F04 (concurrent hotspot conflicts), Loro LoroMap uses LWW semantics and drops losing concurrent branches on unresolved conflict keys; marked partial-semantics per specs/005 §2 rather than silently equated with MVR.
