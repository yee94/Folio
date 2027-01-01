import {
  openPlanner,
  openReplica,
  type PlannerAction,
  type PlannerSource,
  type Op,
  type Vector,
} from "./replication.ts";
import { deepStrictEqual, ok } from "node:assert/strict";

/** Deterministic document transport. Only `now` advances the planner clock. */
export function simulate(seed: number, documents = 24, single = false) {
  const start = performance.now();
  let rng = seed;
  const random = () => {
    rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
    return rng;
  };
  const scope = "library";
  const ops: Op[] = Array.from(
    { length: documents },
    (_, i): Op => ({
      scope,
      actor: "a",
      seq: i + 1,
      deps: i ? { a: i } : {},
      key: `doc-${i}`,
      kind: i === 1 ? "delete" : "put",
      value: i === 1 ? "" : `text-${i}`,
    })
  );
  const concurrent: Op = { scope, actor: "b", seq: 1, deps: {}, key: "doc-0", kind: "put", value: "other" };
  const target = { a: documents, b: 1 };
  const offer = (ref: string, fromInclusive: number, throughInclusive: number): PlannerSource => ({
    ref,
    expiresAt: 1_000_000,
    policyEpoch: 1,
    coverage: [
      {
        scope,
        formatEpoch: 1,
        applied: target,
        available: [
          { actor: "a", fromInclusive, throughInclusive },
          { actor: "b", fromInclusive: 1, throughInclusive: 1 },
        ],
      },
    ],
  });
  const sources = single
    ? [offer("C", 1, documents)]
    : [
        offer("A", 1, Math.ceil(documents / 2)),
        offer("B", Math.ceil(documents / 2) + 1, documents),
        offer("C", 1, documents),
      ];
  const budget = {
    maxSources: single ? 1 : 2,
    maxInFlightBytes: 8192,
    maxStagedBytes: 12288,
    maxBatchBytes: 4096,
    maxBatchOps: 3,
    leaseMs: 100,
  };
  const p = openPlanner({
    binding: "demo",
    policyEpoch: 1,
    budget,
    durableState: [],
    targets: [{ scope, formatEpoch: 1, required: target }],
  });
  const replica = openReplica({ scope });
  const pending: Extract<PlannerAction, { type: "fetch" }>[] = [];
  const events: string[] = [];
  let peakBytes = 0,
    now = 0,
    revision = 0,
    failed = false;
  let durable: Vector = {};
  try {
    p.update(sources, 0);
    for (let steps = 0; steps < documents * 8; steps++) {
      const actions = p.next(now);
      const stat = p.progress()[0]!;
      ok(stat.inFlightBytes <= budget.maxInFlightBytes && stat.activeSources <= budget.maxSources);
      peakBytes = Math.max(peakBytes, stat.inFlightBytes + stat.stagedBytes);
      ok(peakBytes <= budget.maxStagedBytes);
      for (const a of actions) {
        if (a.type === "fetch") pending.push(a);
        if (a.type === "commit") {
          deepStrictEqual(a.expectedRevision, revision);
          const tx = replica.stage(a.batchRef, durable, a.ops);
          deepStrictEqual(tx.candidate.duplicates, []);
          tx.commit();
          durable = tx.candidate.nextVector;
          p.report(
            { type: "committed", batchRef: a.batchRef, durableRevision: ++revision, applied: durable },
            now
          );
          events.push(`${now} committed ${a.batchRef.split("-").at(-1)}`);
        }
        if (a.type === "complete") {
          deepStrictEqual(a.durableCut, { [scope]: target });
          deepStrictEqual(durable, target);
          deepStrictEqual(
            replica.get("doc-0").map((x) => x.value),
            ["text-0", "other"]
          );
          deepStrictEqual(
            replica.get("doc-1").map((x) => x.kind),
            ["delete"]
          );
          deepStrictEqual(stat.uniqueAppliedOps, documents + 1);
          deepStrictEqual(stat.stagedBytes + stat.inFlightBytes + pending.length, 0);
          deepStrictEqual(p.next(now + 10000), []);
          const state = replica.readState();
          return {
            state,
            events,
            metrics: {
              seed,
              documents,
              peakBytes,
              peakRssBytes: process.resourceUsage().maxRSS * 1024,
              duplicateBytes: stat.duplicateBytes,
              reassignedBytes: stat.reassignedBytes,
              virtualMs: now,
              elapsedMs: performance.now() - start,
            },
          };
        }
      }
      if (!pending.length) continue;
      const [task] = pending.splice(random() % pending.length, 1);
      const r = task!.ranges[0]!;
      now += random() % 3;
      events.push(`${now} ${task!.sourceRef} ${r.actor} ${r.fromInclusive}-${r.throughInclusive}`);
      if (!single && !failed && seed & 1 && task!.sourceRef !== "C") {
        failed = true;
        p.report({ type: "failed", lease: task!.lease, reason: "offline" }, now);
        continue;
      }
      const batch = r.actor === "a" ? ops.slice(r.fromInclusive - 1, r.throughInclusive) : [concurrent];
      const bytes = Buffer.byteLength(JSON.stringify(batch));
      const received = { type: "received" as const, lease: task!.lease, ops: batch, bytes };
      p.report(received, now);
      if (!single && random() % 5 === 0) p.report(received, now);
    }
    throw Error("step limit exceeded");
  } catch (error) {
    throw Error(JSON.stringify({ seed, events, durable, progress: p.progress(), error: String(error) }), {
      cause: error,
    });
  } finally {
    replica.close();
    p.close();
  }
}

if (import.meta.main) {
  const count = Number(process.argv[2] ?? 240);
  const single = simulate(7, count, true),
    multi = simulate(7, count);
  deepStrictEqual(multi.state, single.state);
  console.log(JSON.stringify({ single: single.metrics, multi: multi.metrics }, null, 2));
}
