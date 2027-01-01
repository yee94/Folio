import Foundation
import Folio

@main
struct SwiftFolioStandaloneTests {
    static func assertTrue(_ cond: Bool, _ msg: String, file: StaticString = #file, line: UInt = #line) {
        if !cond {
            fputs("FAIL \(file):\(line): \(msg)\n", stderr)
            exit(1)
        }
    }

    static func runParity(scope: String, opsPath: String) throws {
        let opsData = try Data(contentsOf: URL(fileURLWithPath: opsPath))
        let inst = try FolioInstance(scope: scope)
        defer { inst.close() }
        let expectedLen = try inst.submitBatch(opsData)
        let res = try inst.readResult(chunkSize: 64)
        assertTrue(UInt64(res.count) == expectedLen, "parity result length mismatch")
        try inst.commit()
        let stateData = try inst.readState(chunkSize: 64)
        let progressData = try inst.readProgressJSON(chunkSize: 64)
        let stateStr = String(data: stateData, encoding: .utf8)!
        let progressStr = String(data: progressData, encoding: .utf8)!
        print("{\"state\":\(stateStr),\"progress\":\(progressStr)}")
    }

    static func main() {
        let args = CommandLine.arguments
        if args.count == 4 && args[1] == "--parity" {
            do {
                try runParity(scope: args[2], opsPath: args[3])
                return
            } catch {
                fputs("PARITY ERROR: \(error)\n", stderr)
                exit(1)
            }
        }
        do {
            // 1. ABI version & capability negotiation (ABI02)
            let abi = try FolioABI.verify()
            assertTrue(abi.major == FolioABI.expectedMajor, "ABI major mismatch")
            assertTrue((abi.capabilities & FolioCapabilities.allV1) == FolioCapabilities.allV1, "Missing v1 caps")
            let planner = try FolioPlanner(config: Data(#"{"binding":"test","policyEpoch":1,"targets":[{"scope":"P","required":null}],"durableState":[],"budget":{"maxBatchBytes":512,"maxStagedBytes":512,"maxInFlightBytes":512}}"#.utf8))
            let waiting = try planner.command(Data(#"{"kind":"next","now":0}"#.utf8))
            assertTrue(String(decoding: waiting, as: UTF8.self).contains("unknown_target"), "planner target")
            try planner.close()
            try planner.close()
            print("[PASS] Swift planner/1")

            var rejectedCaps = false
            do {
                _ = try FolioABI.verify(requiredCapabilities: UInt64(1) << 62)
            } catch FolioError.missingCapabilities {
                rejectedCaps = true
            }
            assertTrue(rejectedCaps, "Unsupported capability bit must fail verification")
            print("[PASS] Swift ABI version & capability negotiation")

            // 2. Stateless reduce with small initial buffer auto-resize (ABI03)
            let req = """
            {"state":{"scope":"swift-s1","vector":{},"heads":{}},"ops":[
              {"scope":"swift-s1","actor":"ios","seq":1,"deps":{},"key":"note","kind":"put","value":"from-ios"},
              {"scope":"swift-s1","actor":"mac","seq":1,"deps":{},"key":"note","kind":"put","value":"from-mac"},
              {"scope":"swift-s1","actor":"ios","seq":1,"deps":{},"key":"note","kind":"put","value":"from-ios"}
            ]}
            """
            let reduced = try FolioABI.reduceJSON(req, initialCapacity: 4)
            assertTrue(reduced.contains("\"from-ios\""), "missing from-ios")
            assertTrue(reduced.contains("\"from-mac\""), "missing from-mac")
            print("[PASS] Swift stateless reduce + resize retry")

            // 3. Stateful instance, chunked reads, abort, close & reopen (ABI01/ABI03/ABI04)
            let inst = try FolioInstance(scope: "ios-space")
            let batch1 = """
            [
              {"scope":"ios-space","actor":"iphone","seq":1,"deps":{},"key":"k1","kind":"put","value":"v-iphone"},
              {"scope":"ios-space","actor":"mac","seq":1,"deps":{},"key":"k1","kind":"put","value":"v-mac"},
              {"scope":"ios-space","actor":"iphone","seq":1,"deps":{},"key":"k1","kind":"put","value":"v-iphone"}
            ]
            """
            let expectedLen = try inst.submitBatch(batch1)
            assertTrue(expectedLen > 0, "expected non-empty result")

            let chunked = try inst.readResult(chunkSize: 11)
            let full = try inst.readResult(chunkSize: 4096)
            assertTrue(UInt64(chunked.count) == expectedLen, "chunked len mismatch")
            assertTrue(chunked == full, "chunked vs full read mismatch")

            try inst.commit()
            let progress1 = try inst.readProgress(chunkSize: 13)
            assertTrue(progress1.scope == "ios-space", "scope mismatch")
            assertTrue(progress1.committedBatches == 1, "committedBatches should be 1")
            assertTrue(progress1.conflictKeys == 1, "conflictKeys should be 1")
            assertTrue(progress1.pending == false, "pending should be false")

            // Submit & abort should leave committed state intact
            let abortedBatch = """
            [{"scope":"ios-space","actor":"iphone","seq":2,"deps":{"iphone":1,"mac":1},"key":"tmp","kind":"put","value":"discard"}]
            """
            _ = try inst.submitBatch(abortedBatch)
            try inst.abort()

            let persistedState = try inst.readState(chunkSize: 17)
            let persistedStr = String(data: persistedState, encoding: .utf8) ?? ""
            assertTrue(persistedStr.contains("v-iphone") && persistedStr.contains("v-mac"), "persisted state missing heads")
            assertTrue(!persistedStr.contains("discard"), "aborted batch leaked into state")

            // Close and confirm stale wrapper rejects further calls (ABI04)
            inst.close()
            assertTrue(inst.closed, "instance should report closed")
            var rejectedClosed = false
            do {
                _ = try inst.readProgress()
            } catch FolioError.status(.invalidHandle, _) {
                rejectedClosed = true
            }
            assertTrue(rejectedClosed, "closed instance must reject subsequent calls")

            // Reopen from persisted state & resolve conflict
            let reopened = try FolioInstance(stateJSON: persistedState)
            let resolveBatch = """
            [{"scope":"ios-space","actor":"iphone","seq":2,"deps":{"iphone":1,"mac":1},"key":"k1","kind":"resolve","value":"resolved-ios"}]
            """
            _ = try reopened.submitBatch(resolveBatch)
            try reopened.commit()
            let progress2 = try reopened.readProgress()
            assertTrue(progress2.conflictKeys == 0, "conflict should be resolved")
            assertTrue(progress2.committedBatches == 1, "reopened committedBatches should be 1")
            reopened.close()

            // 4. Spec 006 F1/F3 delta transaction & covers()
            let deltaInst = try FolioInstance(scope: "ios-delta")
            let d1 = """
            {"batchId":"sb1","expectedVector":{},"ops":[
              {"scope":"ios-delta","actor":"iphone","seq":1,"deps":{},"key":"k1","kind":"put","value":"v1"},
              {"scope":"ios-delta","actor":"iphone","seq":2,"deps":{"iphone":1},"key":"k2","kind":"put","value":"v2"}
            ]}
            """
            _ = try deltaInst.submitDelta(d1)
            try deltaInst.commit()
            let d2 = """
            {"batchId":"sb2","expectedVector":{"iphone":2},"ops":[
              {"scope":"ios-delta","actor":"iphone","seq":3,"deps":{"iphone":2},"key":"k2","kind":"put","value":"v2-upd"}
            ]}
            """
            _ = try deltaInst.submitDelta(d2)
            let d2Cand = String(data: try deltaInst.readResult(chunkSize: 32), encoding: .utf8) ?? ""
            assertTrue(!d2Cand.contains("\"k1\""), "delta should omit untouched k1")
            assertTrue(d2Cand.contains("\"k2\""), "delta should include changed k2")
            try deltaInst.commit()
            let covOut = String(data: try FolioABI.coversJSON(Data("{\"have\":{\"scope\":\"ios-delta\",\"formatEpoch\":1,\"vector\":{\"iphone\":3}},\"need\":{\"scope\":\"ios-delta\",\"formatEpoch\":1,\"vector\":{\"iphone\":2}}}".utf8)), encoding: .utf8) ?? ""
            assertTrue(covOut.contains("\"covers\":true"), "covers should return true")
            deltaInst.close()

            print("[PASS] Swift stateful tx, delta tx, covers, chunked read, abort, stale-handle rejection, and reopen")
            print("ALL SWIFT STATICLIB TESTS PASSED")
        } catch {
            fputs("UNEXPECTED ERROR: \(error)\n", stderr)
            exit(1)
        }
    }
}
