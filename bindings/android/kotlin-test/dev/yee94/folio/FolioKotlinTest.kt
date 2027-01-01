package dev.yee94.folio

import java.nio.charset.StandardCharsets

private fun requireCheck(condition: Boolean, message: String) {
    if (!condition) {
        throw AssertionError("FAIL: $message")
    }
}

private inline fun <reified T : Throwable> requireThrows(label: String, block: () -> Unit): T {
    try {
        block()
    } catch (t: Throwable) {
        if (t is T) return t
        throw AssertionError("FAIL: $label expected ${T::class.java.simpleName}, got ${t::class.java.name}: ${t.message}", t)
    }
    throw AssertionError("FAIL: $label did not throw ${T::class.java.simpleName}")
}

fun main() {
    // 1. Enum & capability constants sanity check
    for (st in FolioStatus.values()) {
        requireCheck(FolioStatus.fromCode(st.code) == st, "FolioStatus.fromCode mismatch for $st")
    }
    requireCheck(FolioStatus.fromCode(-999) == null, "unknown status code should return null")

    // 2. ABI negotiation via FolioAbi.verify() (loads libfolio + libfolio_jni via FolioNative.ensureLoaded())
    val abi = FolioAbi.verify()
    FolioPlanner("""{"binding":"test","policyEpoch":1,"targets":[{"scope":"P","required":null}],"durableState":[],"budget":{"maxBatchBytes":512,"maxStagedBytes":512,"maxInFlightBytes":512}}""").use {
        requireCheck(it.command("""{"kind":"next","now":0}""").contains("unknown_target"), "planner target")
        requireCheck(it.command("""{"kind":"progress"}""").contains("targetKnown"), "planner progress")
    }
    println("[PASS] Kotlin planner/1")
    requireCheck(abi.major == FolioAbi.EXPECTED_MAJOR, "unexpected ABI major: ${abi.major}")
    requireCheck(abi.minor >= FolioAbi.EXPECTED_MINOR, "unexpected ABI minor: ${abi.minor}")
    requireCheck(
        (abi.capabilities and FolioCapabilities.ALL_V1) == FolioCapabilities.ALL_V1,
        "missing v1 capabilities: 0x${abi.capabilities.toString(16)}",
    )
    println("[PASS] Kotlin FolioAbi.verify() version=${abi.major}.${abi.minor} caps=0x${abi.capabilities.toString(16)}")

    // 3. Stateless JSON reducer with tiny initialCap (forces native buffer resize)
    val reduceReq = """
        {"state":{"scope":"kt-s1","vector":{},"heads":{}},"ops":[
          {"scope":"kt-s1","actor":"android","seq":1,"deps":{},"key":"k1","kind":"put","value":"va"},
          {"scope":"kt-s1","actor":"mac","seq":1,"deps":{},"key":"k1","kind":"put","value":"vm"},
          {"scope":"kt-s1","actor":"android","seq":1,"deps":{},"key":"k1","kind":"put","value":"va"}
        ]}
    """.trimIndent()
    val reduced = FolioAbi.reduceJson(reduceReq, initialCap = 2)
    requireCheck(reduced.contains("\"va\"") && reduced.contains("\"vm\""), "missing concurrent heads: $reduced")
    println("[PASS] Kotlin FolioAbi.reduceJson() with buffer resize")

    // 4. Transactional FolioInstance lifecycle (submit, pending guard, chunked read, commit, abort, error detail, close)
    val persistedState: ByteArray
    val closedRef: FolioInstance
    FolioInstance.open("kotlin-aar-space").use { inst ->
        closedRef = inst
        requireCheck(!inst.isClosed, "fresh instance must not be closed")

        val ops = """
            [
              {"scope":"kotlin-aar-space","actor":"pixel","seq":1,"deps":{},"key":"doc","kind":"put","value":"from-kotlin"},
              {"scope":"kotlin-aar-space","actor":"mac","seq":1,"deps":{},"key":"doc","kind":"put","value":"from-mac"},
              {"scope":"kotlin-aar-space","actor":"pixel","seq":1,"deps":{},"key":"doc","kind":"put","value":"from-kotlin"}
            ]
        """.trimIndent()
        val totalLen = inst.submitBatch(ops)
        requireCheck(totalLen > 0L, "submitBatch totalLen must be > 0")

        // Second submit while pending must throw PENDING_EXISTS
        val dupErr = requireThrows<FolioException>("duplicate submit while pending") {
            inst.submitBatch(ops)
        }
        requireCheck(dupErr.status == FolioStatus.PENDING_EXISTS, "expected PENDING_EXISTS, got ${dupErr.status}")

        // Multi-chunk readResultString (15-byte chunks) matches exact reported length
        val resBytes = inst.readResult(chunkSize = 15)
        requireCheck(resBytes.size.toLong() == totalLen, "readResult length mismatch: ${resBytes.size} != $totalLen")
        val resStr = inst.readResultString(chunkSize = 19)
        requireCheck(resStr == String(resBytes, StandardCharsets.UTF_8), "repeated readResultString mismatch")

        inst.commit()

        // Second commit with no pending batch must throw NO_PENDING
        val noPendingErr = requireThrows<FolioException>("second commit") {
            inst.commit()
        }
        requireCheck(noPendingErr.status == FolioStatus.NO_PENDING, "expected NO_PENDING, got ${noPendingErr.status}")

        val progress = inst.readProgressString(chunkSize = 17)
        requireCheck(progress.contains("\"committedBatches\":1"), "expected committedBatches=1: $progress")
        requireCheck(progress.contains("\"conflictKeys\":1"), "expected conflictKeys=1: $progress")

        // Submit + abort must preserve committed state
        val abortedOps = """[{"scope":"kotlin-aar-space","actor":"pixel","seq":2,"deps":{"pixel":1,"mac":1},"key":"tmp","kind":"put","value":"discarded"}]"""
        inst.submitBatch(abortedOps)
        inst.abort()

        // Scope mismatch error path should throw FolioException with SCOPE_MISMATCH
        val wrongScopeOps = """[{"scope":"other-space","actor":"pixel","seq":2,"deps":{"pixel":1,"mac":1},"key":"doc","kind":"put","value":"bad"}]"""
        val scopeErr = requireThrows<FolioException>("scope mismatch submit") {
            inst.submitBatch(wrongScopeOps)
        }
        requireCheck(scopeErr.status == FolioStatus.SCOPE_MISMATCH, "expected SCOPE_MISMATCH, got ${scopeErr.status}")

        persistedState = inst.readState(chunkSize = 23)
        val stateStr = String(persistedState, StandardCharsets.UTF_8)
        requireCheck(
            stateStr.contains("from-kotlin") && stateStr.contains("from-mac"),
            "missing heads in committed state: $stateStr",
        )
        requireCheck(!stateStr.contains("discarded"), "aborted data leaked into state: $stateStr")
    }

    // 5. Post-close checks: idempotent close + stale handle rejection
    requireCheck(closedRef.isClosed, "instance must report isClosed=true after use{}")
    closedRef.close() // idempotent
    val closedErr = requireThrows<FolioException>("readState after close") {
        closedRef.readState()
    }
    requireCheck(closedErr.status == FolioStatus.INVALID_HANDLE, "expected INVALID_HANDLE, got ${closedErr.status}")

    // 6. Reopen from persisted state and resolve conflict
    FolioInstance.openWithState(persistedState).use { reopened ->
        val resolveOps = """[{"scope":"kotlin-aar-space","actor":"pixel","seq":2,"deps":{"pixel":1,"mac":1},"key":"doc","kind":"resolve","value":"merged-kotlin"}]"""
        reopened.submitBatch(resolveOps)
        reopened.commit()
        val resolvedProg = reopened.readProgressString(chunkSize = 32)
        requireCheck(resolvedProg.contains("\"conflictKeys\":0"), "expected conflictKeys=0 after resolve: $resolvedProg")
        val resolvedState = reopened.readStateString(chunkSize = 32)
        requireCheck(resolvedState.contains("merged-kotlin"), "missing resolved value in state: $resolvedState")
    }

    println("[PASS] Kotlin FolioInstance tx, chunked read, abort, error mapping, close & reopen")
    println("ALL KOTLIN AAR TESTS PASSED")
}
