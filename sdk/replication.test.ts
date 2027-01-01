import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FOLIO_ABI_MAJOR,
  FOLIO_ABI_MINOR,
  FOLIO_CAP_CHECKPOINT_STREAM,
  FOLIO_CAP_DELTA_TX,
  FOLIO_CAP_REPLICATION,
  FOLIO_CONTRACT_ID,
  FOLIO_REPLICATION_CAPS,
  FOLIO_STATUS,
  FolioError,
  ExchangeLinkScheduler,
  covers,
  createExchange,
  generateKeyPair,
  importCheckpoint,
  issueGrant,
  loadFolioLibrary,
  openReplica,
  openSqliteHost,
  restoreReplica,
  signEnvelope,
  verifyEnvelope,
  verifyGrant,
  type AuthPolicy,
  type CrashPoint,
  type Op,
  type SignedEnvelope,
  type SignedGrant,
} from "./replication.ts";
import { reduce } from "../core/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

function makeOp(
  scope: string,
  actor: string,
  seq: number,
  key: string,
  kind: "put" | "delete" | "resolve",
  value: string,
  deps?: Record<string, number>
): Op {
  return {
    scope,
    actor,
    seq,
    deps: deps ?? (seq > 1 ? { [actor]: seq - 1 } : {}),
    key,
    kind,
    value,
  };
}

describe("Folio 006 Embedded Replication SDK (F1-F5 / FR01-FR06, FR08)", () => {
  test("Capability negotiation: v1.0-only library loads cleanly and rejects v1.1 delta/checkpoint/exchange with UNSUPPORTED", () => {
    expect(FOLIO_CONTRACT_ID).toBe("folio.replication/1");
    const lib = loadFolioLibrary();
    try {
      expect(lib.abiMajor).toBe(FOLIO_ABI_MAJOR);
      expect(lib.abiMinor).toBeGreaterThanOrEqual(FOLIO_ABI_MINOR);
      expect((lib.capabilities & FOLIO_REPLICATION_CAPS) === FOLIO_REPLICATION_CAPS).toBe(true);
    } finally {
      lib.close();
    }

    // Compile a real v1.0-only C shared library (capabilities = 7, NO v1.1 symbols!)
    const dir = mkdtempSync(join(tmpdir(), "folio-v10-compat-"));
    try {
      const ext = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
      const src = join(dir, "v10.c");
      const out = join(dir, process.platform === "win32" ? "folio_v10.dll" : `libfolio_v10.${ext}`);
      const exportAttr = process.platform === "win32" ? "__declspec(dllexport) " : "";
      writeFileSync(
        src,
        `
        #include <stdint.h>
        #include <stddef.h>
        ${exportAttr}uint32_t folio_abi_major(void) { return 1; }
        ${exportAttr}uint32_t folio_abi_minor(void) { return 0; }
        ${exportAttr}uint64_t folio_capabilities(void) { return 7; }
        ${exportAttr}int32_t folio_reduce_json(const uint8_t *a, size_t b, uint8_t *c, size_t d, uint64_t *e) { (void)a;(void)b;(void)c;(void)d;*e=0; return 0; }
        ${exportAttr}int32_t folio_open(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;*c=1; return 0; }
        ${exportAttr}int32_t folio_open_with_state(const uint8_t *a, size_t b, uint64_t *c) { (void)a;(void)b;*c=1; return 0; }
        ${exportAttr}int32_t folio_submit_batch(uint64_t a, const uint8_t *b, size_t c, uint64_t *d) { (void)a;(void)b;(void)c;*d=0; return 0; }
        ${exportAttr}int32_t folio_read_result(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        ${exportAttr}int32_t folio_commit(uint64_t a) { (void)a; return 0; }
        ${exportAttr}int32_t folio_abort(uint64_t a) { (void)a; return 0; }
        ${exportAttr}int32_t folio_read_state(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        ${exportAttr}int32_t folio_read_progress(uint64_t a, uint64_t b, uint8_t *c, size_t d, uint64_t *e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;*e=0;*f=0; return 0; }
        ${exportAttr}int32_t folio_close(uint64_t a) { (void)a; return 0; }
        ${exportAttr}int32_t blood_thread_enter(void) { return 0; }
        ${exportAttr}void blood_thread_leave(void) {}
        ${exportAttr}int32_t blood_last_trap_code(void) { return 0; }
        ${exportAttr}const char *blood_last_trap_msg(void) { return ""; }
        ${exportAttr}int32_t blood_cdylib_last_trap(void) { return 0; }
        `,
        "utf8"
      );
      const flags = process.platform === "win32" ? [] : ["-fPIC"];
      const cc = Bun.spawnSync(["clang", "-shared", ...flags, src, "-o", out], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (cc.exitCode !== 0) {
        throw new Error(`clang failed (${cc.exitCode}): ${new TextDecoder().decode(cc.stderr)}`);
      }

      // Run fixture loader in a child process so Windows releases the DLL file lock before cleanup.
      const probe = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
          import {
            FOLIO_CAP_CHECKPOINT_STREAM,
            FOLIO_CAP_DELTA_TX,
            FOLIO_CAP_REPLICATION,
            FOLIO_STATUS,
            FolioError,
            createExchange,
            loadFolioLibrary,
            openPlanner,
            openReplica,
          } from "./sdk/replication.ts";

            const v10Lib = loadFolioLibrary(process.argv[1]);
          try {
            if ((v10Lib.capabilities & FOLIO_CAP_DELTA_TX) !== 0n) throw new Error("unexpected DELTA_TX");
            if ((v10Lib.capabilities & FOLIO_CAP_CHECKPOINT_STREAM) !== 0n) throw new Error("unexpected CHECKPOINT_STREAM");
            if ((v10Lib.capabilities & FOLIO_CAP_REPLICATION) !== 0n) throw new Error("unexpected REPLICATION");
            if (v10Lib.hasCapability(64n) || v10Lib.hasCapability(128n)) throw new Error('unexpected 1.2 features');
            let plannerError;
            try { openPlanner({lib:v10Lib}); } catch (error) { plannerError = error; }
            if (plannerError?.code !== FOLIO_STATUS.ERR_UNSUPPORTED) throw new Error('expected unsupported planner');

            let errDelta = null;
            try {
              openReplica({ scope: "s", lib: v10Lib });
            } catch (e) {
              errDelta = e;
            }
            if (!(errDelta instanceof FolioError) || errDelta.code !== FOLIO_STATUS.ERR_UNSUPPORTED) {
              throw new Error("expected ERR_UNSUPPORTED for openReplica");
            }

            let errEx = null;
            try {
              createExchange({
                scope: "s",
                transferId: "t",
                role: "initiator",
                policyEpoch: 1,
                grantRef: "g",
                lib: v10Lib,
              });
            } catch (e) {
              errEx = e;
            }
            if (!(errEx instanceof FolioError) || errEx.code !== FOLIO_STATUS.ERR_UNSUPPORTED) {
              throw new Error("expected ERR_UNSUPPORTED for createExchange");
            }
          } finally {
            v10Lib.close();
          }
          `,
          out,
        ],
        { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" }
      );
      if (probe.exitCode !== 0) {
        throw new Error(
          `v1.0 compat probe failed (${probe.exitCode}): ${new TextDecoder().decode(probe.stderr)}`
        );
      }
      expect(probe.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FR01: full vs delta parity across out-of-order, duplicates, concurrent edits, deletes, and resolves", () => {
    const scope = "fr01-scope";
    const ops1: Op[] = [
      makeOp(scope, "b", 1, "k1", "put", "b1"),
      makeOp(scope, "a", 1, "k1", "put", "a1"),
      makeOp(scope, "a", 2, "k2", "put", "a2", { a: 1 }),
    ];
    const ops2: Op[] = [
      // Duplicate a:1
      makeOp(scope, "a", 1, "k1", "put", "a1"),
      // Concurrent delete vs edit on k2
      makeOp(scope, "b", 2, "k2", "delete", "", { a: 2, b: 1 }),
      makeOp(scope, "c", 1, "k2", "put", "c1", { a: 2 }),
      // Resolve k1 observing a:1 and b:1
      makeOp(scope, "a", 3, "k1", "resolve", "merged-k1", { a: 2, b: 1 }),
    ];

    const full1 = reduce({ scope, vector: {}, heads: {} }, ops1);
    const full2 = reduce(full1, ops2);

    const rep = openReplica({ scope });
    try {
      const tx1 = rep.stage("batch-1", {}, ops1);
      expect(tx1.candidate.changed.map((c) => c.key)).toEqual(["k1", "k2"]);
      // Chunked read stability
      const chunk1 = tx1.read(0, 24);
      const chunk2 = tx1.read(chunk1.nextOffset!, 4096);
      expect(chunk1.bytes.byteLength + chunk2.bytes.byteLength).toBe(chunk1.totalBytes);
      tx1.commit();

      const tx2 = rep.stage("batch-2", { a: 2, b: 1 }, ops2);
      expect(tx2.candidate.duplicates).toEqual([{ actor: "a", seq: 1 }]);
      expect(tx2.candidate.changed.map((c) => c.key)).toEqual(["k1", "k2"]);
      tx2.commit();

      const deltaFullState = rep.readState();
      expect(JSON.stringify(deltaFullState)).toBe(JSON.stringify(full2));
      expect(rep.progress().lastCommittedBatch).toBe("batch-2");
      expect(rep.progress().conflictKeys).toBe(1); // k2 has delete + put
      expect(rep.get("k1").map((o) => o.value)).toEqual(["merged-k1"]);
    } finally {
      rep.close();
    }
  });

  test("FR03: F2 crash recovery at every interruption point, idempotent resend, and account/epoch switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-fr03-"));
    const dbPath = join(dir, "host.sqlite");
    const scope = "fr03-scope";
    const issuer = generateKeyPair();
    const devA = generateKeyPair();
    const grantA = issueGrant(
      {
        issuer: "iss",
        tenant: "t1",
        app: "yuri",
        space: "sp1",
        scopes: [scope],
        actor: devA.actor,
        publicKey: devA.publicKey,
        operations: ["read", "write", "forward", "checkpoint"],
        policyEpoch: 1,
        expiresAt: Date.now() + 3_600_000,
      },
      issuer.privateKey
    );

    const basePolicy = {
      issuer: "iss",
      tenant: "t1",
      app: "yuri",
      space: "sp1",
      policyEpoch: 1,
      trustedIssuers: [issuer.publicKey],
    };

    try {
      // Seed initial committed key
      const host0 = openSqliteHost({ dbPath, actor: devA.actor, privateKey: devA.privateKey, grant: grantA, policy: basePolicy });
      await host0.write(scope, [{ key: "seed", value: "v0" }], { targets: ["peer-b"] });
      expect(host0.vector(scope)).toEqual({ [devA.actor]: 1 });
      host0.close();

      // Test crash points before DB commit: old view preserved, zero sequence gap, zero subscriber side effects!
      for (const cp of ["before_stage", "during_read_candidate", "during_db_tx"] as CrashPoint[]) {
        let notified = 0;
        const h = openSqliteHost({
          dbPath,
          actor: devA.actor,
          privateKey: devA.privateKey,
          grant: grantA,
          policy: basePolicy,
          crashHook: (p) => {
            if (p === cp) throw new Error(`simulated_crash:${cp}`);
          },
        });
        h.subscribe(() => {
          notified += 1;
        });
        await expect(h.write(scope, [{ key: `k-${cp}`, value: "should-rollback" }])).rejects.toThrow(
          `simulated_crash:${cp}`
        );
        expect(notified).toBe(0);
        expect(h.vector(scope)).toEqual({ [devA.actor]: 1 });
        expect(h.get(scope, `k-${cp}`)).toEqual([]);
        h.close();
      }

      // Crash AFTER DB commit, BEFORE in-memory commit:
      // Handle becomes mismatched/disabled; reopen rebuilds memory from disk with new version, outbox preserved, NO duplicate side effects!
      let sideEffects = 0;
      const hAfterDb = openSqliteHost({
        dbPath,
        actor: devA.actor,
        privateKey: devA.privateKey,
        grant: grantA,
        policy: basePolicy,
        crashHook: (p) => {
          if (p === "after_db_before_commit") throw new Error("simulated_crash:after_db_before_commit");
        },
      });
      hAfterDb.subscribe(() => {
        sideEffects += 1;
      });
      await expect(
        hAfterDb.write(scope, [{ key: "durable-key", value: "persisted-v2" }], { targets: ["peer-b"] })
      ).rejects.toThrow("simulated_crash:after_db_before_commit");
      expect(sideEffects).toBe(0);
      hAfterDb.close();

      // Reopen recovers durable-key at seq 2 without replaying subscriber side effects, and outbox still holds seq 1 & 2!
      const hReopened = openSqliteHost({
        dbPath,
        actor: devA.actor,
        privateKey: devA.privateKey,
        grant: grantA,
        policy: basePolicy,
      });
      let reopenEvents = 0;
      hReopened.subscribe(() => {
        reopenEvents += 1;
      });
      expect(hReopened.vector(scope)).toEqual({ [devA.actor]: 2 });
      expect(hReopened.get(scope, "durable-key")).toEqual(["persisted-v2"]);
      expect(hReopened.listOutbox(scope, "peer-b").length).toBe(2);
      expect(reopenEvents).toBe(0);

      // Simulate lost ack -> peer receives same original signed envelopes twice -> idempotent, zero duplicate writes!
      const { envelopes } = hReopened.readJournalRanges(scope, [
        { actor: devA.actor, fromInclusive: 1, throughInclusive: 2 },
      ]);
      const peerDb = join(dir, "peer.sqlite");
      const devB = generateKeyPair();
      const peer = openSqliteHost({ dbPath: peerDb, actor: devB.actor, policy: basePolicy });
      let peerSubCalls = 0;
      peer.subscribe(() => {
        peerSubCalls += 1;
      });
      const r1 = await peer.applyRemoteBatch(scope, "rem-1", envelopes, { readOnly: true });
      expect(r1.nextVector).toEqual({ [devA.actor]: 2 });
      expect(peerSubCalls).toBe(1);
      // Duplicate redelivery (lost applied ack)
      const r2 = await peer.applyRemoteBatch(scope, "rem-1-retry", envelopes, { readOnly: true });
      expect(r2.nextVector).toEqual({ [devA.actor]: 2 });
      expect(r2.changed).toEqual([]);
      expect(r2.duplicates.length).toBe(2);
      expect(peerSubCalls).toBe(1); // NO second side effect on duplicate-only!

      // Policy epoch bump / account switch -> late old-epoch callback rejected!
      peer.updatePolicy({ policyEpoch: 2 });
      await expect(peer.applyRemoteBatch(scope, "late-old-epoch", envelopes)).rejects.toThrow(FolioError);

      peer.close();
      hReopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FR04: 3-replica multi-hop, gap stop & heal, source switch, forwarding preserves original identity, revocation & partition isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-fr04-"));
    const scopeMain = "fr04-main";
    const scopeOther = "fr04-other";
    const issuer = generateKeyPair();
    const kA = generateKeyPair();
    const kB = generateKeyPair();
    const kC = generateKeyPair();

    const makeGrant = (kp: ReturnType<typeof generateKeyPair>, scopes: string[], epoch = 1): SignedGrant =>
      issueGrant(
        {
          issuer: "iss",
          tenant: "t1",
          app: "yuri",
          space: "sp1",
          scopes,
          actor: kp.actor,
          publicKey: kp.publicKey,
          operations: ["read", "write", "forward", "checkpoint"],
          policyEpoch: epoch,
          expiresAt: Date.now() + 3_600_000,
        },
        issuer.privateKey
      );

    const gA = makeGrant(kA, [scopeMain, scopeOther]);
    const gB = makeGrant(kB, [scopeMain, scopeOther]);
    const gC = makeGrant(kC, [scopeMain, scopeOther]);
    const basePolicy = {
      issuer: "iss",
      tenant: "t1",
      app: "yuri",
      space: "sp1",
      policyEpoch: 1,
      trustedIssuers: [issuer.publicKey],
    };

    try {
      const hostA = openSqliteHost({ dbPath: join(dir, "a.sqlite"), actor: kA.actor, privateKey: kA.privateKey, grant: gA, policy: basePolicy });
      const hostB = openSqliteHost({ dbPath: join(dir, "b.sqlite"), actor: kB.actor, privateKey: kB.privateKey, grant: gB, policy: basePolicy });
      const hostC = openSqliteHost({ dbPath: join(dir, "c.sqlite"), actor: kC.actor, privateKey: kC.privateKey, grant: gC, policy: basePolicy });

      // A writes seq 1, 2, 3 in scopeMain and seq 1 in scopeOther
      await hostA.write(scopeMain, [{ key: "m1", value: "a1" }]);
      await hostA.write(scopeMain, [{ key: "m2", value: "a2" }]);
      await hostA.write(scopeMain, [{ key: "m3", value: "a3" }]);
      await hostA.write(scopeOther, [{ key: "o1", value: "other-ok" }]);

      // Hop 1: A -> B via exchange (only seq 1..2 first, leaving seq 3 on A)
      const a12 = hostA.readJournalRanges(scopeMain, [{ actor: kA.actor, fromInclusive: 1, throughInclusive: 2 }]);
      const a3 = hostA.readJournalRanges(scopeMain, [{ actor: kA.actor, fromInclusive: 3, throughInclusive: 3 }]);

      await hostB.applyRemoteBatch(scopeMain, "b-from-a-12", a12.envelopes, { forwardTargets: ["peer-c"] });
      // Verify B's outbox to C preserved A's original identity and signature verbatim (NOT rewritten to B!)
      const forwarded = hostB.listOutbox(scopeMain, "peer-c");
      expect(forwarded.length).toBe(2);
      expect(forwarded[0]!.envelope.actor).toBe(kA.actor);
      expect(forwarded[0]!.envelope.signer).toBe(kA.publicKey);

      // Deliver seq 3 directly to C first -> gap! Must stop before gap (vector stays empty)
      let gapErr: FolioError | null = null;
      try {
        await hostC.applyRemoteBatch(scopeMain, "c-gap", a3.envelopes);
      } catch (e) {
        gapErr = e as FolioError;
      }
      expect(gapErr).toBeInstanceOf(FolioError);
      expect(gapErr!.code).toBe(FOLIO_STATUS.ERR_MISSING_DEPS);
      expect(hostC.vector(scopeMain)).toEqual({});

      // Switch source to B for 1..2 (forwarded with A's original envelopes), then heal with A's 3!
      await hostC.applyRemoteBatch(scopeMain, "c-from-b", forwarded.map((f) => f.envelope));
      expect(hostC.vector(scopeMain)).toEqual({ [kA.actor]: 2 });
      await hostC.applyRemoteBatch(scopeMain, "c-heal-3", a3.envelopes);
      expect(hostC.vector(scopeMain)).toEqual({ [kA.actor]: 3 });
      expect(hostC.get(scopeMain, "m3")).toEqual(["a3"]);

      // Duplicate forwarding from A of 1..2 is idempotent
      const dupRes = await hostC.applyRemoteBatch(scopeMain, "c-dup", a12.envelopes);
      expect(dupRes.changed).toEqual([]);
      expect(dupRes.duplicates.length).toBe(2);

      // Revoke A on C -> A's new write in scopeMain is rejected & quarantined, while B's write in scopeOther continues unaffected!
      await hostA.write(scopeMain, [{ key: "m4", value: "after-revoke" }]);
      const a4 = hostA.readJournalRanges(scopeMain, [{ actor: kA.actor, fromInclusive: 4, throughInclusive: 4 }]);
      hostC.updatePolicy({ revokedActors: [kA.actor] });
      await expect(hostC.applyRemoteBatch(scopeMain, "c-revoked", a4.envelopes)).rejects.toThrow(FolioError);
      expect(hostC.get(scopeMain, "m4")).toEqual([]);
      expect(hostC.listQuarantined(scopeMain).length).toBe(1);

      // Other partition continues with B (not revoked) and scheduler handles independent backpressure
      await hostB.write(scopeOther, [{ key: "o2", value: "b-other-ok" }]);
      const bOther = hostB.readJournalRanges(scopeOther, [{ actor: kB.actor, fromInclusive: 1, throughInclusive: 1 }]);
      await hostC.applyRemoteBatch(scopeOther, "c-other-ok", bOther.envelopes);
      expect(hostC.get(scopeOther, "o2")).toEqual(["b-other-ok"]);

      // Verify ExchangeLinkScheduler interactive priority + rate cap
      const sched = new ExchangeLinkScheduler({ maxBytesPerSec: 10000 });
      sched.enqueue("bg-part", 100, "background", () => "bg");
      sched.enqueue("ui-part", 50, "interactive", () => "ui");
      const first = sched.drainNext(1000);
      expect(first?.result).toBe("ui");
      const second = sched.drainNext(1000);
      expect(second?.result).toBe("bg");

      hostA.close();
      hostB.close();
      hostC.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FR05: mobile readOnlyPartial never acks partition applied; incomparable node switch prevents version regression", () => {
    const scope = "fr05-catalog";
    // Mobile has seen {a: 8, b: 4}; Node C only has {a: 7, b: 6}
    const mobileSeen = { a: 8, b: 4 };
    const nodeC = { a: 7, b: 6 };
    const check1 = covers({ scope, formatEpoch: 1, vector: nodeC }, { scope, formatEpoch: 1, vector: mobileSeen });
    expect(check1.comparable).toBe(true);
    expect(check1.covers).toBe(false);
    expect(check1.missing).toEqual([{ actor: "a", from: 8, through: 8 }]);

    // After Node C catches up to {a: 8, b: 6}, covers() returns true and mobile can switch safely!
    const nodeCCaughtUp = { a: 8, b: 6 };
    const check2 = covers({ scope, formatEpoch: 1, vector: nodeCCaughtUp }, { scope, formatEpoch: 1, vector: mobileSeen });
    expect(check2.covers).toBe(true);
    expect(check2.missing).toEqual([]);

    // Mobile partial-read exchange MUST refuse emitting partition applied
    const mobileEx = createExchange({
      scope,
      formatEpoch: 1,
      transferId: "mobile-page-1",
      role: "initiator",
      policyEpoch: 1,
      grantRef: "g-mobile",
      readOnlyPartial: true,
    });
    try {
      expect(() => mobileEx.provideApplied("page-1", { a: 1 })).toThrow(FolioError);
    } finally {
      mobileEx.close();
    }
  });

  test("FR06: offline edit vs delete, lagging cut protection, corrupt/aborted checkpoint keeps old view, tombstone barrier blocks stale resurrection, verified pruning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-fr06-"));
    const scope = "fr06-snap";
    const issuer = generateKeyPair();
    const kA = generateKeyPair();
    const kB = generateKeyPair();

    const makeGrant = (kp: ReturnType<typeof generateKeyPair>) =>
      issueGrant(
        {
          issuer: "iss",
          tenant: "t1",
          app: "yuri",
          space: "sp1",
          scopes: [scope],
          actor: kp.actor,
          publicKey: kp.publicKey,
          operations: ["read", "write", "forward", "checkpoint"],
          policyEpoch: 1,
          expiresAt: Date.now() + 3_600_000,
        },
        issuer.privateKey
      );

    const basePolicy = {
      issuer: "iss",
      tenant: "t1",
      app: "yuri",
      space: "sp1",
      policyEpoch: 1,
      trustedIssuers: [issuer.publicKey],
    };

    try {
      const hostA = openSqliteHost({ dbPath: join(dir, "a.sqlite"), actor: kA.actor, privateKey: kA.privateKey, grant: makeGrant(kA), policy: basePolicy });
      const hostB = openSqliteHost({ dbPath: join(dir, "b.sqlite"), actor: kB.actor, privateKey: kB.privateKey, grant: makeGrant(kB), policy: basePolicy });

      // A creates key "secret", syncs to B, then A deletes "secret" and exports signed checkpoint
      await hostA.write(scope, [{ key: "secret", value: "sensitive-v1" }]);
      await hostA.write(scope, [{ key: "keep", value: "still-here" }]);
      const initial = hostA.readJournalRanges(scope, [{ actor: kA.actor, fromInclusive: 1, throughInclusive: 2 }]);
      await hostB.applyRemoteBatch(scope, "b-init", initial.envelopes);
      expect(hostB.get(scope, "secret")).toEqual(["sensitive-v1"]);

      // A deletes "secret" (seq 3) and exports signed checkpoint
      await hostA.write(scope, [{ key: "secret", value: null }]);
      const exported = hostA.exportCheckpoint(scope, {
        policyEpoch: 1,
        chunkBytes: 128,
        signer: kA.publicKey,
        privateKey: kA.privateKey,
      });
      expect(exported.manifest.cut).toEqual({ [kA.actor]: 3 });
      expect(exported.manifest.parts.length).toBeGreaterThanOrEqual(2);

      // B makes an offline edit on "local-note" -> now B has {kA: 2, kB: 1}, which is INCOMPARABLE with A's cut {kA: 3}!
      await hostB.write(scope, [{ key: "local-note", value: "offline-unsent" }]);
      // Attempting blind checkpoint install onto B MUST reject with ERR_INCOMPARABLE (preserving B's offline branch!)
      let incompErr: FolioError | null = null;
      try {
        hostB.installCheckpoint(scope, exported.manifest, exported.parts, {
          trustedSigners: [kA.publicKey],
          policyEpoch: 1,
        });
      } catch (e) {
        incompErr = e as FolioError;
      }
      expect(incompErr).toBeInstanceOf(FolioError);
      expect(incompErr!.code).toBe(FOLIO_STATUS.ERR_INCOMPARABLE);
      expect(hostB.get(scope, "local-note")).toEqual(["offline-unsent"]);

      // Missing chunk or corrupted chunk on a clean target keeps previous complete view intact!
      const hostC = openSqliteHost({ dbPath: join(dir, "c.sqlite"), actor: generateKeyPair().actor, policy: basePolicy });
      await hostC.applyRemoteBatch(scope, "c-init", initial.envelopes);
      const missingParts = new Map(exported.parts);
      missingParts.delete(exported.manifest.parts[0]!.partId);
      expect(() =>
        hostC.installCheckpoint(scope, exported.manifest, missingParts, {
          trustedSigners: [kA.publicKey],
          policyEpoch: 1,
        })
      ).toThrow(FolioError);
      expect(hostC.get(scope, "keep")).toEqual(["still-here"]);
      expect(hostC.vector(scope)).toEqual({ [kA.actor]: 2 });

      // Full valid checkpoint installs cleanly onto stale hostC (cut {kA:3} covers {kA:2}) with tombstone barrier!
      hostC.installCheckpoint(scope, exported.manifest, exported.parts, {
        trustedSigners: [kA.publicKey],
        policyEpoch: 1,
      });
      expect(hostC.vector(scope)).toEqual({ [kA.actor]: 3 });
      // Deletion tombstone is preserved: get("secret") returns [null], NOT "sensitive-v1"!
      expect(hostC.get(scope, "secret")).toEqual([null]);
      expect(hostC.getHeads(scope, "secret")[0]?.kind).toBe("delete");

      // Replaying stale pre-delete op (kA seq 1) against pruned checkpoint CANNOT resurrect "sensitive-v1"!
      const stalePreDelete = hostA.readJournalRanges(scope, [{ actor: kA.actor, fromInclusive: 1, throughInclusive: 1 }]);
      await expect(hostC.applyRemoteBatch(scope, "stale-resurrect", stalePreDelete.envelopes)).rejects.toThrow(FolioError);
      expect(hostC.get(scope, "secret")).toEqual([null]);

      // Pruning guard: refuses pruning without replacement checkpoint + recovery confirmations!
      expect(() =>
        hostA.pruneJournal(scope, {
          upToVector: { [kA.actor]: 2 },
          replacementCheckpointId: "unknown-cp",
          confirmedRecoverySources: [],
        })
      ).toThrow(FolioError);

      // Pruning succeeds ONLY when replacement checkpoint, requiredBlocks, and recovery confirmations are verified
      const pruned = hostA.pruneJournal(scope, {
        upToVector: { [kA.actor]: 3 },
        replacementCheckpointId: exported.manifest.checkpointId,
        confirmedRecoverySources: ["host-c"],
      });
      expect(pruned.prunedCount).toBe(3);
      // Deletion barrier head STILL intact after pruning (never removed merely by time/pruning!)
      expect(hostA.getHeads(scope, "secret")[0]?.kind).toBe("delete");

      hostA.close();
      hostB.close();
      hostC.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FR08: dual Blood libraries in same process are isolated, zero CLI spawning, closed handle rejects callbacks", () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-fr08-"));
    try {
      const bloodExe = process.platform === "win32" ? "blood.exe" : "blood";
      const candidates = [
        process.env.BLOOD_BIN,
        Bun.which(bloodExe),
        Bun.which("blood"),
        process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "blood", "bin", bloodExe) : null,
        join(homedir(), ".blood", "bin", bloodExe),
      ].filter((p): p is string => Boolean(p));
      const bloodBin = candidates.find((p) => existsSync(p));
      if (!bloodBin) {
        throw new Error(`blood compiler not found (checked: ${candidates.join(", ")})`);
      }

      // Build a second independent Blood library directly with blood/blood.exe (no bash)
      // and a distinct --rt-prefix so two Blood cdylibs coexist in the same process.
      const secondLibPath = join(
        dir,
        process.platform === "win32"
          ? "folio_peer_rt.dll"
          : process.platform === "darwin"
            ? "libfolio_peer_rt.dylib"
            : "libfolio_peer_rt.so"
      );
      const buildSecond = Bun.spawnSync(
        [
          bloodBin,
          "build",
          "folio_core",
          "--release",
          "--emit",
          "cdylib",
          "--rt-prefix",
          "peer_blood",
          "-o",
          secondLibPath,
        ],
        { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" }
      );
      if (buildSecond.exitCode !== 0) {
        throw new Error(
          `blood build failed (${buildSecond.exitCode}): ${new TextDecoder().decode(buildSecond.stderr)}`
        );
      }
      expect(buildSecond.exitCode).toBe(0);

      // Run dual-library in-process verification in a child process so Windows releases the
      // temporary DLL file lock cleanly when the child exits, before rmSync(dir).
      const probe = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
          import { dlopen, FFIType } from "bun:ffi";
          import { FolioError, loadFolioLibrary, openReplica } from "./sdk/replication.ts";

          const secondLibPath = process.argv[1];
          const primary = loadFolioLibrary();
          const repA = openReplica({ scope: "dual-a", lib: primary });
          const repB = openReplica({ scope: "dual-b", lib: primary });
          try {
            const peerLib = dlopen(secondLibPath, {
              folio_abi_major: { args: [], returns: FFIType.u32 },
              folio_capabilities: { args: [], returns: FFIType.u64 },
              peer_blood_thread_enter: { args: [], returns: FFIType.i32 },
              peer_blood_last_trap_code: { args: [], returns: FFIType.i32 },
            });
            try {
              peerLib.symbols.peer_blood_thread_enter();
              if (peerLib.symbols.folio_abi_major() !== 1) throw new Error("peer abi major mismatch");
              if (peerLib.symbols.peer_blood_last_trap_code() !== 0) throw new Error("peer trap nonzero");

              const txA = repA.stage("b-a", {}, [
                { scope: "dual-a", actor: "a", seq: 1, deps: {}, key: "k", kind: "put", value: "only-a" },
              ]);
              txA.commit();
              if (repA.get("k")[0]?.value !== "only-a") throw new Error("repA missing value");
              if (repB.get("k").length !== 0) throw new Error("repB leaked repA state");
              if (peerLib.symbols.peer_blood_last_trap_code() !== 0) throw new Error("peer trap after tx");
            } finally {
              peerLib.close();
            }
          } finally {
            repA.close();
            repB.close();
            let closedErr = null;
            try {
              repA.progress();
            } catch (e) {
              closedErr = e;
            }
            if (!(closedErr instanceof FolioError)) {
              throw new Error("expected FolioError on closed replica");
            }
            primary.close();
          }
          `,
          secondLibPath,
        ],
        { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" }
      );
      if (probe.exitCode !== 0) {
        throw new Error(
          `dual Blood probe failed (${probe.exitCode}): ${new TextDecoder().decode(probe.stderr)}`
        );
      }
      expect(probe.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("FR04/FR06 e2e: full bidirectional PartitionExchange byte-stream sync with segmented frames and pruned-log checkpoint fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-e2e-ex-"));
    const scope = "e2e-stream-scope";
    const issuer = generateKeyPair();
    const kSrc = generateKeyPair();
    const kDst = generateKeyPair();
    const gSrc = issueGrant(
      {
        issuer: "iss",
        tenant: "t1",
        app: "yuri",
        space: "sp1",
        scopes: [scope],
        actor: kSrc.actor,
        publicKey: kSrc.publicKey,
        operations: ["read", "write", "forward", "checkpoint"],
        policyEpoch: 1,
        expiresAt: Date.now() + 3_600_000,
      },
      issuer.privateKey
    );
    const basePolicy = {
      issuer: "iss",
      tenant: "t1",
      app: "yuri",
      space: "sp1",
      policyEpoch: 1,
      trustedIssuers: [issuer.publicKey],
    };

    try {
      const src = openSqliteHost({ dbPath: join(dir, "src.sqlite"), actor: kSrc.actor, privateKey: kSrc.privateKey, grant: gSrc, policy: basePolicy });
      const dst = openSqliteHost({ dbPath: join(dir, "dst.sqlite"), actor: kDst.actor, policy: basePolicy });

      // Write 3 ops on src, export checkpoint, prune 1..2, then write op 4 in tail
      await src.write(scope, [{ key: "a", value: "v1" }]);
      await src.write(scope, [{ key: "b", value: "v2" }]);
      await src.write(scope, [{ key: "b", value: null }]); // tombstone!
      const cp = src.exportCheckpoint(scope, {
        policyEpoch: 1,
        chunkBytes: 128,
        signer: kSrc.publicKey,
        privateKey: kSrc.privateKey,
      });
      src.pruneJournal(scope, {
        upToVector: { [kSrc.actor]: 3 },
        replacementCheckpointId: cp.manifest.checkpointId,
        confirmedRecoverySources: ["backup-1"],
      });
      await src.write(scope, [{ key: "tail", value: "after-prune" }]);

      const exDst = createExchange({
        scope,
        formatEpoch: 1,
        transferId: "xfer-cp-tail",
        role: "initiator",
        maxFrameBytes: 16384,
        maxBatchBytes: 32768,
        policyEpoch: 1,
        grantRef: "g-dst",
        appliedVector: dst.vector(scope),
        availableRanges: dst.availableRanges(scope),
      });
      const exSrc = createExchange({
        scope,
        formatEpoch: 1,
        transferId: "xfer-cp-tail",
        role: "responder",
        maxFrameBytes: 16384,
        maxBatchBytes: 32768,
        policyEpoch: 1,
        grantRef: gSrc.grantId,
        appliedVector: src.vector(scope),
        availableRanges: src.availableRanges(scope), // starts at seq 4 (1..3 pruned!)
        checkpointId: cp.manifest.checkpointId,
        prunedFloor: { [kSrc.actor]: 3 },
      });

      const deliverSegmented = (target: typeof exSrc, frame: Uint8Array) => {
        for (let off = 0; off < frame.byteLength; off += 19) {
          target.receive(frame.subarray(off, Math.min(frame.byteLength, off + 19)));
        }
      };

      let sawGap = false;
      let installedCp = false;
      let appliedTail = false;

      for (let round = 0; round < 30; round++) {
        // Drive dst
        while (true) {
          const act = exDst.next(16384);
          if (act.action === "send") {
            deliverSegmented(exSrc, act.frame);
          } else if (act.action === "gap") {
            sawGap = true;
            // Src sends manifest + chunks when dst reports pruned gap
            exSrc.provideCheckpointManifest(cp.manifest);
            for (const p of cp.manifest.parts) {
              exSrc.provideCheckpointChunk(p.partId, 0, cp.parts.get(p.partId)!);
            }
          } else if (act.action === "install_checkpoint") {
            dst.installCheckpoint(scope, act.manifest, act.parts, {
              trustedSigners: [kSrc.publicKey],
              policyEpoch: 1,
            });
            installedCp = true;
            exDst.provideApplied("cp-installed", dst.vector(scope), { independentlyRecoverable: true });
            // Now request tail seq 4 from src
            const tailRead = src.readJournalRanges(scope, [{ actor: kSrc.actor, fromInclusive: 4, throughInclusive: 4 }]);
            exSrc.provideLocalOps("tail-4", tailRead.envelopes, tailRead.ranges, false);
          } else if (act.action === "apply_batch") {
            const cand = await dst.applyRemoteBatch(scope, act.batchId, act.envelopes);
            appliedTail = true;
            exDst.provideApplied(act.batchId, cand.nextVector, { independentlyRecoverable: true });
          } else {
            break;
          }
        }
        // Drive src
        while (true) {
          const act = exSrc.next(16384);
          if (act.action === "send") {
            deliverSegmented(exDst, act.frame);
          } else if (act.action === "need_local_ops") {
            const r = src.readJournalRanges(scope, act.ranges, act.byteBudget);
            exSrc.provideLocalOps("src-ops", r.envelopes, r.ranges, r.more);
          } else {
            break;
          }
        }
        if (installedCp && appliedTail) break;
      }

      expect(sawGap).toBe(true);
      expect(installedCp).toBe(true);
      expect(appliedTail).toBe(true);
      expect(dst.vector(scope)).toEqual({ [kSrc.actor]: 4 });
      expect(dst.get(scope, "a")).toEqual(["v1"]);
      expect(dst.get(scope, "b")).toEqual([null]); // Tombstone preserved across checkpoint!
      expect(dst.get(scope, "tail")).toEqual(["after-prune"]);
      expect(exDst.progress().caughtUp).toBe(true);
      expect(exDst.progress().independentlyRecoverable).toBe(true);

      exDst.close();
      exSrc.close();
      src.close();
      dst.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
