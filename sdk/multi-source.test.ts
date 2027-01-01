import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulate } from "./simulate.ts";
import {
  openPlanner,
  openReplica,
  openSqliteHost,
  generateKeyPair,
  type Op,
  type PlannerAction,
  type PlannerSource,
  type Coverage,
  type PlannerOptions,
  type Vector,
} from "./replication.ts";

const seeds = process.env.FOLIO_NIGHTLY === "1" ? 1000 : 32;
const declared = {
  FR01: [
    ...Array.from({ length: seeds }, (_, i) => `document parity seed=${i}`),
    "BBA same",
    "BBA ordered",
    "ABB same",
    "ABB ordered",
    "BAB same",
    "BAB ordered",
  ],
  FR02: [
    "AC same",
    "AC ordered",
    "CA same",
    "CA ordered",
    "partial prefix, gap, source cost and shared exit",
    "closed instance lease never addresses restarted plan",
  ],
  FR03: ["progress at 9", "progress at 10", "progress at 11", "cancel at 9", "cancel at 10", "cancel at 11"],
  FR04: [
    "Q bypasses blocked commit with reserved prefix",
    "one-slot recursive dependency makes progress",
    "storage failure waits for explicit retry and ignores late ack",
  ],
  FR05: ["before_stage", "during_db_tx", "after_db_before_commit", "after_commit_before_ack", "after_ack"],
  FR06: ["checkpoint switch preserves concurrent offline edit and deletion"],
  FR07: [
    "revoke before commit",
    "commit before revoke",
    "scope, identity conflict, stale revision and released handles",
  ],
  FR08: [
    "pruned branch requires baseline before catch-up",
    "real prune, concurrent authors, checkpoint, tail versus single source",
  ],
  FR09: [
    "unknown and no-source idle, legacy then recovery",
    "explicit empty cut versus absent target set",
    "legacy vector probes only one source with standard want",
  ],
  FR10: [
    "fixed cut then tail and per-peer acknowledgement",
    "local advance beyond cut preserves frozen target",
  ],
};
const scheduled = new Set<string>(),
  passed = new Set<string>();
function scenario(id: string, name: string, run: () => unknown) {
  const key = `${id} ${name}`;
  if (scheduled.has(key)) throw Error(key);
  scheduled.add(key);
  test(key, async () => {
    await run();
    passed.add(key);
    console.log("PASS", key);
  });
}
afterAll(() => {
  const expected = Object.entries(declared).flatMap(([id, variants]) =>
    variants.map((name) => `${id} ${name}`)
  );
  expect([...scheduled].sort()).toEqual(expected.sort());
  expect([...scheduled].filter((k) => !passed.has(k))).toEqual([]);
});
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
const budget = {
  maxSources: 2,
  maxInFlightBytes: 2048,
  maxStagedBytes: 3072,
  maxBatchBytes: 1024,
  maxBatchOps: 3,
  leaseMs: 10,
};
const target = (required: Vector | null = { a: 6 }, scope = "P") => ({ scope, formatEpoch: 1, required });
function plan(options: Partial<PlannerOptions> = {}) {
  const p = openPlanner({
    binding: "fixture",
    policyEpoch: 1,
    durableState: [],
    targets: [target()],
    budget,
    ...options,
  });
  cleanup.push(() => p.close());
  return p;
}
function src(
  ref: string,
  fromInclusive: number,
  throughInclusive: number,
  scope = "P",
  actor = "a"
): Omit<PlannerSource, "coverage"> & { coverage: Coverage[] } {
  return {
    ref,
    policyEpoch: 1,
    expiresAt: 1000,
    coverage: [
      {
        scope,
        formatEpoch: 1,
        applied: { [actor]: throughInclusive },
        available: [{ actor, fromInclusive, throughInclusive }],
      },
    ],
  };
}
const A = src("A", 1, 3),
  B = src("B", 4, 6),
  C = src("C", 1, 6),
  Q = src("Q", 1, 1, "Q");
const op = (seq: number, scope = "P", actor = "a"): Op => ({
  scope,
  actor,
  seq,
  key: "k" + seq,
  kind: seq === 3 ? "delete" : "put",
  value: seq === 3 ? "" : "v" + seq,
  deps: seq === 1 ? {} : { [actor]: seq - 1 },
});
const first = [op(1), op(2), op(3)],
  second = [op(4), op(5), op(6)];
type Plan = ReturnType<typeof plan>;
function fetches(p: Plan, now = 0) {
  return p.next(now).filter((a) => a.type === "fetch");
}
function commits(p: Plan, now = 0) {
  return p.next(now).filter((a) => a.type === "commit");
}
function receive(p: Plan, lease: string, ops: Op[], now = 0, bytes = 512) {
  p.report({ type: "received", lease, bytes, ops }, now);
}
function ack(p: Plan, c: Extract<PlannerAction, { type: "commit" }>, applied: Vector, now = 0) {
  p.report({ type: "committed", batchRef: c.batchRef, durableRevision: c.expectedRevision + 1, applied }, now);
}
function host(actor: string, dbPath = ":memory:", crash = "") {
  const h = openSqliteHost({
    actor,
    dbPath,
    crashHook(point) {
      if (point === crash) throw Error("crash " + point);
    },
  });
  cleanup.push(() => h.close());
  return h;
}
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "folio007-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (let seed = 0; seed < seeds; seed++) {
  const n = seed;
  scenario("FR01", `document parity seed=${n}`, () => {
    const multi = simulate(n);
    expect(multi.state).toEqual(simulate(n, 24, true).state);
    expect(multi.events).toEqual(simulate(n).events);
  });
}

for (const order of ["BBA", "BAB", "ABB"])
  for (const same of [true, false])
    scenario("FR01", `${order} ${same ? "same" : "ordered"}`, () => {
      const p = plan();
      p.update([A, B], 0);
      const f = fetches(p);
      expect(f.map((a) => a.sourceRef)).toEqual(["A", "B"]);
      expect(f.flatMap((a) => a.ranges)).toEqual([A.coverage[0]!.available[0]!, B.coverage[0]!.available[0]!]);
      const replica = openReplica({ scope: "P" });
      cleanup.push(() => replica.close());
      const t = same ? 0 : 2;
      for (const [i, source] of [...order].entries()) {
        const at = same ? 0 : i;
        receive(p, f[source === "A" ? 0 : 1]!.lease, source === "A" ? first : second, at);
        if (i < order.indexOf("A")) {
          expect(commits(p, at)).toEqual([]);
          expect(replica.progress().vector).toEqual({});
        }
      }
      for (const [n, ops] of [first, second].entries()) {
        const batch = commits(p, t);
        expect(batch.length).toBe(1);
        const c = batch[0]!;
        expect(c.ops).toEqual(ops);
        expect(c.expectedRevision).toBe(n);
        const tx = replica.stage(c.batchRef, n ? { a: 3 } : {}, c.ops);
        expect(p.progress()[0]!.uniqueAppliedOps).toBe(n * 3);
        expect(commits(p, t)).toEqual([]);
        tx.commit();
        ack(p, c, tx.candidate.nextVector, t);
        ack(p, c, tx.candidate.nextVector, t);
      }
      expect(p.next(t)).toEqual([{ type: "complete", durableCut: { P: { a: 6 } } }]);
      expect(replica.progress().vector).toEqual({ a: 6 });
      expect(replica.get("k3")[0]?.kind).toBe("delete");
      expect(p.progress()[0]).toMatchObject({
        uniqueAppliedOps: 6,
        duplicateBytes: 512,
        stagedBytes: 0,
        inFlightBytes: 0,
      });
    });
for (const lateFirst of [true, false])
  for (const same of [true, false])
    scenario("FR02", `${lateFirst ? "AC" : "CA"} ${same ? "same" : "ordered"}`, () => {
      const p = plan();
      p.update([A, B], 0);
      const f = fetches(p);
      expect(f.length).toBe(2);
      receive(p, f[1]!.lease, second);
      p.update([B, C], 1);
      const a = p.next(1);
      expect(a.filter((x) => x.type === "release").map((x) => x.lease)).toEqual([f[0]!.lease]);
      const retry = a.filter((x) => x.type === "fetch");
      expect(retry.map((x) => x.ranges)).toEqual([A.coverage[0]!.available]);
      const old = f[0]!.lease,
        fresh = retry[0]!.lease;
      expect(fresh).not.toBe(old);
      receive(p, lateFirst ? old : fresh, first, 1);
      if (lateFirst) expect(commits(p, 1)).toEqual([]);
      const t = same ? 1 : 2;
      receive(p, lateFirst ? fresh : old, first, t);
      const [c] = commits(p, t);
      expect(c?.batchRef).toBe(fresh);
      ack(p, c!, { a: 3 }, t);
      ack(p, commits(p, t)[0]!, { a: 6 }, t);
      expect(p.progress()[0]).toMatchObject({ reassignedBytes: 1024, uniqueAppliedOps: 6 });
    });
for (const t of [9, 10, 11])
  for (const cancel of [false, true])
    scenario("FR03", `${cancel ? "cancel" : "progress"} at ${t}`, () => {
      const p = plan({ targets: [target({ a: 3 })] });
      p.update([A], 0);
      const f = fetches(p);
      expect(f.map((x) => x.expiresAt)).toEqual([10]);
      const lease = f[0]!.lease;
      p.report({ type: "progress", lease, bytes: 32 }, t);
      if (cancel) p.cancel();
      const a = p.next(t);
      if (cancel || t >= 10) {
        expect(a.filter((x) => x.type === "release").length).toBe(1);
        receive(p, lease, first, t);
        expect(commits(p, t)).toEqual([]);
      } else {
        expect(a.find((x) => x.type === "wait")?.nextWake).toBe(19);
        expect(p.next(18)).toEqual([]);
        expect(p.next(19).some((x) => x.type === "release")).toBe(true);
      }
      expect(p.next(10000)).toEqual([]);
    });
scenario("FR04", "Q bypasses blocked commit with reserved prefix", () => {
  const p = plan({ targets: [target(), target({ a: 1 }, "Q")] });
  p.update([A, B], 0);
  const f = fetches(p);
  expect(f.length).toBe(2);
  receive(p, f[1]!.lease, second, 0, 1024);
  receive(p, f[0]!.lease, first, 0, 1024);
  const [blocked] = commits(p);
  p.update([A, B, Q], 1);
  const [q] = fetches(p, 1);
  expect(q?.scope).toBe("Q");
  receive(p, q!.lease, [op(1, "Q")], 1, 1024);
  expect(p.progress().reduce((n, s) => n + s.stagedBytes, 0)).toBe(3072);
  const [other] = commits(p, 1);
  expect(other?.scope).toBe("Q");
  ack(p, other!, { a: 1 }, 1);
  ack(p, blocked!, { a: 3 }, 1);
  ack(p, commits(p, 1)[0]!, { a: 6 }, 1);
  expect(p.next(1)[0]?.type).toBe("complete");
});
for (const point of [
  "before_stage",
  "during_db_tx",
  "after_db_before_commit",
  "after_commit_before_ack",
  "after_ack",
])
  scenario("FR05", point, async () => {
    const path = join(folder(), "disk");
    const a = host("a");
    await a.write("P", [{ key: "k", value: "x" }], { targets: ["b", "c"] });
    const env = a.listOutbox("P", "b").map((r) => r.envelope);
    const b = host("b", path, point);
    const apply = b.applyRemoteBatch("P", "first", env, { forwardTargets: ["d"] });
    if (point === "after_ack") {
      await apply;
      a.ackOutbox("P", "b", b.vector("P"));
    } else await expect(apply).rejects.toThrow("crash " + point);
    b.close();
    const restart = host("b", path);
    const durable = point.startsWith("after");
    expect(restart.vector("P")).toEqual(durable ? { a: 1 } : {});
    expect(restart.listOutbox("P")).toHaveLength(durable ? 1 : 0);
    const again = await restart.applyRemoteBatch("P", "retry", env, { forwardTargets: ["d"] });
    expect(again.accepted).toHaveLength(durable ? 0 : 1);
    expect(restart.get("P", "k")).toEqual(["x"]);
    expect(restart.listOutbox("P")).toHaveLength(1);
    expect(a.listOutbox("P", "b")).toHaveLength(point === "after_ack" ? 0 : 1);
    expect(a.listOutbox("P", "c")).toHaveLength(1);
    const p = plan({
      durableState: [{ scope: "P", revision: 1, vector: restart.vector("P") }],
      targets: [target({ a: 1 })],
    });
    expect(p.next(0)).toEqual([{ type: "complete", durableCut: { P: { a: 1 } } }]);
  });
scenario("FR06", "checkpoint switch preserves concurrent offline edit and deletion", async () => {
  const a = host("a"),
    b = host("b");
  const k = generateKeyPair();
  await a.write("P", [
    { key: "old", value: "x" },
    { key: "old", value: null },
  ]);
  const cp = a.exportCheckpoint("P", { signer: k.publicKey, privateKey: k.privateKey, chunkBytes: 128 });
  await b.write("P", [{ key: "local", value: "unsent" }], { targets: ["a"] });
  b.installCheckpoint("P", cp.manifest, cp.parts, { allowIncomparable: true, trustedSigners: [k.publicKey] });
  expect(b.vector("P")).toEqual({ a: 2, b: 1 });
  expect(b.get("P", "local")).toEqual(["unsent"]);
  expect(b.get("P", "old")).toEqual([null]);
  expect(b.listOutbox("P")).toHaveLength(1);
});
for (const before of [true, false])
  scenario("FR07", before ? "revoke before commit" : "commit before revoke", () => {
    const p = plan({ targets: [target({ a: 3 }), target({ a: 1 }, "Q")] });
    p.update([A, Q], 0);
    const f = fetches(p);
    expect(f.length).toBe(2);
    receive(p, f[0]!.lease, first);
    const [c] = commits(p);
    if (!before) ack(p, c!, { a: 3 });
    p.report({ type: "policyChanged", scope: "P", epoch: 2 }, 0);
    ack(p, c!, { a: 3 });
    expect(p.progress()[0]!.uniqueAppliedOps).toBe(before ? 0 : 3);
    receive(p, f[1]!.lease, [op(1, "Q")]);
    ack(p, commits(p)[0]!, { a: 1 });
    p.update([{ ...A, policyEpoch: 2 }], 0);
    if (before) {
      const [newA] = fetches(p);
      expect(newA?.lease).not.toBe(f[0]!.lease);
      receive(p, newA!.lease, first);
      ack(p, commits(p)[0]!, { a: 3 });
    }
    expect(p.next(0)[0]?.type).toBe("complete");
  });
scenario("FR08", "pruned branch requires baseline before catch-up", () => {
  const p = plan({ targets: [target({ a: 3, b: 1 })] });
  p.update([A], 0);
  const f = fetches(p);
  expect(f.length).toBe(1);
  receive(p, f[0]!.lease, first);
  ack(p, commits(p)[0]!, { a: 3 });
  expect(p.next(0).some((x) => x.type === "complete")).toBe(false);
  p.report({ type: "rebase", scope: "P", revision: 2, vector: { a: 3, b: 1 } }, 1);
  expect(p.next(1)[0]?.type).toBe("complete");
});
scenario("FR09", "unknown and no-source idle, legacy then recovery", () => {
  for (const unknown of [true, false]) {
    const p = plan({ targets: [target(unknown ? null : { a: 6 })] });
    p.update([], 0);
    expect(p.next(0)).toEqual([{ type: "wait", reason: unknown ? "unknown_target" : "no_coverage" }]);
    for (const t of [10, 100, 200]) {
      expect(p.progress()).toEqual(p.progress());
      expect(p.next(t)).toEqual([]);
    }
    p.update([{ ...C, coverage: [{ ...C.coverage[0]!, available: [] }] }], 201);
    expect(fetches(p, 201)).toEqual([]);
    p.update([A, B], 202);
    expect(fetches(p, 202).length).toBe(unknown ? 0 : 2);
    p.cancel();
    p.next(203);
    expect(p.next(4000)).toEqual([]);
  }
});
scenario("FR10", "fixed cut then tail and per-peer acknowledgement", async () => {
  const p = plan({ targets: [target({ a: 3 })] });
  p.update([C], 0);
  const f = fetches(p);
  expect(f.map((x) => x.ranges)).toEqual([A.coverage[0]!.available]);
  const a = host("a");
  await a.write(
    "P",
    first.map((x) => ({ key: x.key, value: x.value })),
    { targets: ["b", "c"] }
  );
  receive(p, f[0]!.lease, first);
  await a.write("P", [{ key: "tail", value: "new" }], { targets: ["b", "c"] });
  ack(p, commits(p)[0]!, { a: 3 });
  expect(p.next(0)).toEqual([{ type: "complete", durableCut: { P: { a: 3 } } }]);
  a.ackOutbox("P", "b", { a: 3 });
  expect(a.listOutbox("P", "b").map((x) => x.seq)).toEqual([4]);
  expect(a.listOutbox("P", "c")).toHaveLength(4);
  const tail = plan({
    durableState: [{ scope: "P", revision: 1, vector: { a: 3 } }],
    targets: [target({ a: 4 })],
  });
  tail.update([C], 0);
  expect(fetches(tail)[0]?.ranges).toEqual([{ actor: "a", fromInclusive: 4, throughInclusive: 4 }]);
  tail.update([], 1);
  expect(tail.next(1).some((x) => x.type === "release")).toBe(true);
});

scenario("FR08", "real prune, concurrent authors, checkpoint, tail versus single source", async () => {
  const a = host("a"),
    b = host("b"),
    dst = host("mirror"),
    single = host("oracle");
  const k = generateKeyPair();
  await a.write("P", [
    { key: "conflict", value: "one" },
    { key: "removed", value: null },
  ]);
  await b.write("P", [{ key: "conflict", value: "two" }]);
  const ea = a.readJournalRanges("P", a.availableRanges("P")).envelopes;
  const eb = b.readJournalRanges("P", b.availableRanges("P")).envelopes;
  await a.applyRemoteBatch("P", "merged", eb);
  const cp = a.exportCheckpoint("P", { signer: k.publicKey, privateKey: k.privateKey, chunkBytes: 128 });
  a.pruneJournal("P", {
    replacementCheckpointId: cp.manifest.checkpointId,
    confirmedRecoverySources: ["offline"],
    upToVector: { a: 2, b: 1 },
  });
  await a.write("P", [{ key: "tail", value: "three" }]);
  const tail = a.readJournalRanges("P", a.availableRanges("P")).envelopes;
  await single.applyRemoteBatch("P", "all", [...ea, ...eb, ...tail]);
  await dst.applyRemoteBatch("P", "partial", ea);
  const p = plan({
    targets: [target({ a: 3, b: 1 })],
    durableState: [{ scope: "P", revision: 1, vector: dst.vector("P") }],
  });
  const source = src("A", 3, 3);
  source.coverage[0]!.checkpointId = cp.manifest.checkpointId;
  p.update([source], 0);
  const [lease] = fetches(p);
  receive(
    p,
    lease!.lease,
    tail.map((e) => e.op)
  );
  expect(commits(p)).toEqual([]);
  expect(p.progress()[0]!.phase).toBe("baseline");
  dst.installCheckpoint("P", cp.manifest, cp.parts, { trustedSigners: [k.publicKey] });
  p.report({ type: "rebase", scope: "P", revision: 2, vector: dst.vector("P") }, 1);
  const actions = p.next(1);
  expect(actions.some((x) => x.type === "fetch")).toBe(false);
  const candidate = actions.find((x) => x.type === "commit");
  expect(candidate?.ops).toEqual(tail.map((x) => x.op));
  const tx = await dst.applyRemoteBatch("P", "tail", tail, { expectedVector: dst.vector("P") });
  ack(p, candidate!, tx.nextVector, 1);
  expect(p.next(1)[0]?.type).toBe("complete");
  expect(dst.vector("P")).toEqual({ a: 3, b: 1 });
  for (const key of ["removed", "conflict", "tail"])
    expect(dst.getHeads("P", key)).toEqual(single.getHeads("P", key));
  expect(dst.get("P", "conflict")).toEqual(["one", "two"]);
  expect(dst.get("P", "removed")).toEqual([null]);
});

scenario("FR04", "one-slot recursive dependency makes progress", () => {
  const p = plan({ targets: [target({ a: 1 })], budget: { ...budget, maxStagedBytes: 1024 } });
  const a = src("A", 1, 1),
    b = src("B", 1, 1, "P", "b");
  p.update([a, b], 0);
  const dependent = { ...op(1), deps: { b: 1 } };
  receive(p, fetches(p)[0]!.lease, [dependent], 0, 1024);
  const needed = fetches(p);
  expect(needed.map((x) => x.sourceRef)).toEqual(["B"]);
  receive(p, needed[0]!.lease, [op(1, "P", "b")]);
  ack(p, commits(p)[0]!, { b: 1 });
  const [retry] = fetches(p);
  expect(retry?.sourceRef).toBe("A");
  receive(p, retry!.lease, [dependent]);
  ack(p, commits(p)[0]!, { a: 1, b: 1 });
  expect(p.next(0)[0]?.type).toBe("complete");
});
scenario("FR02", "partial prefix, gap, source cost and shared exit", () => {
  const p = plan();
  p.update(
    [
      { ...C, cost: { setupMs: 100, sharedBudgetRef: "g" } },
      { ...C, ref: "fast", cost: { rttMs: 1, sharedBudgetRef: "g" } },
    ],
    0
  );
  const f = fetches(p);
  expect(f.map((x) => x.sourceRef)).toEqual(["fast"]);
  receive(p, f[0]!.lease, [op(1)]);
  const actions = p.next(0);
  const remainder = actions.find((x) => x.type === "fetch");
  expect(remainder?.ranges[0]?.fromInclusive).toBe(2);
  p.report({ type: "failed", lease: remainder!.lease, reason: "gap" }, 0);
  ack(p, actions.find((x) => x.type === "commit")!, { a: 1 });
  expect(fetches(p)[0]?.ranges[0]?.fromInclusive).toBe(2);
});
scenario("FR07", "scope, identity conflict, stale revision and released handles", () => {
  const p = plan();
  p.update([A, B], 0);
  const f = fetches(p);
  expect(() => receive(p, f[0]!.lease, [op(1, "Q")])).toThrow();
  expect(() => receive(p, f[0]!.lease, second)).toThrow();
  receive(p, f[0]!.lease, first);
  expect(() => receive(p, f[0]!.lease, [{ ...op(1), value: "other" }])).toThrow();
  const c = commits(p)[0]!;
  expect(() => ack(p, c, { a: 6 })).toThrow();
  expect(p.progress()[0]!.uniqueAppliedOps).toBe(0);
  p.close();
  p.close();
  expect(() => p.progress()).toThrow();
});
scenario("FR09", "explicit empty cut versus absent target set", () => {
  expect(plan({ targets: [] }).next(0)).toEqual([{ type: "wait", reason: "unknown_target" }]);
  expect(plan({ targets: [target({})] }).next(0)).toEqual([{ type: "complete", durableCut: { P: {} } }]);
});
scenario("FR02", "closed instance lease never addresses restarted plan", () => {
  const old = plan();
  old.update([A], 0);
  const previous = fetches(old)[0]!.lease;
  old.close();
  const fresh = plan();
  fresh.update([A], 0);
  const active = fetches(fresh)[0]!.lease;
  receive(fresh, previous, first);
  expect(commits(fresh)).toEqual([]);
  receive(fresh, active, first);
  expect(commits(fresh)[0]?.batchRef).toBe(active);
});
scenario("FR04", "storage failure waits for explicit retry and ignores late ack", () => {
  const p = plan({ targets: [target({ a: 3 })] });
  p.update([A], 0);
  receive(p, fetches(p)[0]!.lease, first);
  const c = commits(p)[0]!;
  p.report({ type: "failed", lease: c.batchRef, reason: "storage" }, 0);
  ack(p, c, { a: 3 }, 1);
  expect(commits(p, 1)).toEqual([]);
  expect(p.next(100)).toEqual([]);
  expect(p.progress()[0]!.uniqueAppliedOps).toBe(0);
  p.update([A], 101);
  const [retry] = commits(p, 101);
  expect(retry?.ops).toEqual(first);
  ack(p, retry!, { a: 3 }, 101);
  expect(p.next(101)[0]?.type).toBe("complete");
});
scenario("FR09", "legacy vector probes only one source with standard want", () => {
  const p = plan();
  const old = { scope: "P", formatEpoch: 1, applied: { a: 6 } };
  p.update(
    ["A", "B"].map((ref) => ({ ref, policyEpoch: 1, expiresAt: 1000, coverage: [old] })),
    0
  );
  const probe = fetches(p);
  expect(probe.map((x) => x.ranges)).toEqual([[{ actor: "a", fromInclusive: 1, throughInclusive: 3 }]]);
  p.report({ type: "failed", lease: probe[0]!.lease, reason: "gap" }, 0);
  expect(p.progress()[0]!.uniqueAppliedOps).toBe(0);
  p.cancel();
  p.next(0);
  expect(p.next(100)).toEqual([]);
});
scenario("FR10", "local advance beyond cut preserves frozen target", () => {
  const p = plan({ targets: [target({ a: 3 })] });
  p.update([A], 0);
  fetches(p);
  p.report({ type: "rebase", scope: "P", revision: 3, vector: { a: 4, b: 1 } }, 1);
  expect(p.next(1).filter((x) => x.type === "complete")).toEqual([
    { type: "complete", durableCut: { P: { a: 3 } } },
  ]);
});
