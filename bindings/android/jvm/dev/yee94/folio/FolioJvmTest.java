package dev.yee94.folio;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;

public final class FolioJvmTest {
    private static final int FOLIO_OK = 0;
    private static final int FOLIO_ERR_BUFFER_TOO_SMALL = -2;
    private static final int FOLIO_ERR_INVALID_HANDLE = -3;
    private static final int FOLIO_ERR_NO_PENDING = -9;
    private static final int FOLIO_ERR_PENDING_EXISTS = -10;
    private static final long ALL_V1_CAPS = (1L << 0) | (1L << 1) | (1L << 2);

    private static void require(boolean cond, String msg) {
        if (!cond) {
            throw new AssertionError("FAIL: " + msg);
        }
    }

    private static void runParity(String scope, String opsPath) throws Exception {
        byte[] ops = Files.readAllBytes(Path.of(opsPath));
        int[] status = new int[1];
        long h = FolioNative.open(scope.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK && h != 0L, "open failed: " + status[0]);
        try {
            long totalLen = FolioNative.submitBatch(h, ops, status);
            require(status[0] == FOLIO_OK, "submitBatch failed: " + status[0]);
            byte[] res = FolioNative.readResultAll(h, 64, status);
            require(status[0] == FOLIO_OK && res != null && res.length == totalLen, "readResultAll failed");
            require(FolioNative.commit(h) == FOLIO_OK, "commit failed");
            byte[] state = FolioNative.readStateAll(h, 64, status);
            require(status[0] == FOLIO_OK && state != null, "readStateAll failed");
            byte[] progress = FolioNative.readProgressAll(h, 64, status);
            require(status[0] == FOLIO_OK && progress != null, "readProgressAll failed");
            System.out.println("{\"state\":" + new String(state, StandardCharsets.UTF_8)
                + ",\"progress\":" + new String(progress, StandardCharsets.UTF_8) + "}");
        } finally {
            FolioNative.close(h);
        }
    }

    public static void main(String[] args) throws Exception {
        if (args.length == 3 && "--parity".equals(args[0])) {
            runParity(args[1], args[2]);
            return;
        }
        // 1. ABI version & capability negotiation (ABI02)
        int major = FolioNative.abiMajor();
        int minor = FolioNative.abiMinor();
        long caps = FolioNative.capabilities();
        require(major == 1, "expected ABI major 1, got " + major);
        require(minor >= 0, "expected ABI minor >= 0, got " + minor);
        require((caps & ALL_V1_CAPS) == ALL_V1_CAPS, "missing v1 caps: " + caps);
        System.out.println("[PASS] JNI ABI version=" + major + "." + minor + " caps=0x" + Long.toHexString(caps));

        // 2. Stateless reduce + auto-resize from tiny initial buffer (ABI03)
        int[] status = new int[1];
        String req = "{\"state\":{\"scope\":\"jni-s1\",\"vector\":{},\"heads\":{}},\"ops\":["
            + "{\"scope\":\"jni-s1\",\"actor\":\"android\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"va\"},"
            + "{\"scope\":\"jni-s1\",\"actor\":\"mac\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"vm\"},"
            + "{\"scope\":\"jni-s1\",\"actor\":\"android\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"va\"}"
            + "]}";
        byte[] reduced = FolioNative.reduceJson(req.getBytes(StandardCharsets.UTF_8), 2, status);
        require(status[0] == FOLIO_OK && reduced != null, "reduceJson failed: " + status[0]);
        String reducedStr = new String(reduced, StandardCharsets.UTF_8);
        require(reducedStr.contains("\"va\"") && reducedStr.contains("\"vm\""), "missing concurrent heads: " + reducedStr);
        System.out.println("[PASS] JNI stateless reduce + buffer resize");

        // 3. Instance lifecycle, manual chunked streaming, abort, close & stale handle (ABI01/ABI03/ABI04)
        long handle = FolioNative.open("android-space".getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK && handle != 0L, "open failed: " + status[0]);

        String ops = "["
            + "{\"scope\":\"android-space\",\"actor\":\"pixel\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"from-android\"},"
            + "{\"scope\":\"android-space\",\"actor\":\"mac\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"from-mac\"},"
            + "{\"scope\":\"android-space\",\"actor\":\"pixel\",\"seq\":1,\"deps\":{},\"key\":\"doc\",\"kind\":\"put\",\"value\":\"from-android\"}"
            + "]";
        long totalLen = FolioNative.submitBatch(handle, ops.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK && totalLen > 0, "submitBatch failed: " + status[0]);

        // Second submit while pending must return FOLIO_ERR_PENDING_EXISTS
        FolioNative.submitBatch(handle, ops.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_ERR_PENDING_EXISTS, "expected PENDING_EXISTS, got " + status[0]);

        // Stream chunk-by-chunk (15 bytes at a time) via readResultChunk and compare against readResultAll
        ByteArrayOutputStream streamed = new ByteArrayOutputStream();
        long offset = 0;
        long[] meta = new long[2];
        int chunks = 0;
        while (true) {
            byte[] part = FolioNative.readResultChunk(handle, offset, 15, meta, status);
            require(status[0] == FOLIO_OK || status[0] == FOLIO_ERR_BUFFER_TOO_SMALL,
                "unexpected readResultChunk status: " + status[0]);
            require(part != null && part.length == meta[0], "chunk written mismatch");
            require(meta[1] == totalLen, "chunk totalLen mismatch");
            streamed.write(part, 0, part.length);
            offset += part.length;
            chunks++;
            if (status[0] == FOLIO_OK) break;
        }
        require(chunks > 1, "expected multi-chunk read");

        byte[] allBytes = FolioNative.readResultAll(handle, 4096, status);
        require(status[0] == FOLIO_OK && Arrays.equals(streamed.toByteArray(), allBytes),
            "chunked vs full result mismatch");

        require(FolioNative.commit(handle) == FOLIO_OK, "commit failed");
        require(FolioNative.commit(handle) == FOLIO_ERR_NO_PENDING, "second commit must fail with NO_PENDING");

        byte[] progBytes = FolioNative.readProgressAll(handle, 19, status);
        require(status[0] == FOLIO_OK && progBytes != null, "readProgressAll failed");
        String progStr = new String(progBytes, StandardCharsets.UTF_8);
        require(progStr.contains("\"committedBatches\":1"), "expected committedBatches=1: " + progStr);
        require(progStr.contains("\"conflictKeys\":1"), "expected conflictKeys=1: " + progStr);

        // Submit + abort preserves committed state
        String aborted = "[{\"scope\":\"android-space\",\"actor\":\"pixel\",\"seq\":2,\"deps\":{\"pixel\":1,\"mac\":1},\"key\":\"tmp\",\"kind\":\"put\",\"value\":\"discarded\"}]";
        FolioNative.submitBatch(handle, aborted.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK, "submit for abort failed");
        require(FolioNative.abort(handle) == FOLIO_OK, "abort failed");

        byte[] stateBytes = FolioNative.readStateAll(handle, 23, status);
        require(status[0] == FOLIO_OK && stateBytes != null, "readStateAll failed");
        String stateStr = new String(stateBytes, StandardCharsets.UTF_8);
        require(stateStr.contains("from-android") && stateStr.contains("from-mac"), "missing heads in state");
        require(!stateStr.contains("discarded"), "aborted data leaked into state");

        // Close and verify stale handle rejection (ABI04)
        require(FolioNative.close(handle) == FOLIO_OK, "close failed");
        require(FolioNative.close(handle) == FOLIO_ERR_INVALID_HANDLE, "double close must fail with INVALID_HANDLE");
        FolioNative.readProgressAll(handle, 64, status);
        require(status[0] == FOLIO_ERR_INVALID_HANDLE, "stale handle must fail with INVALID_HANDLE");

        // Reopen from persisted state & resolve conflict
        long reopened = FolioNative.openWithState(stateBytes, status);
        require(status[0] == FOLIO_OK && reopened != 0L, "openWithState failed: " + status[0]);
        String resolveOps = "[{\"scope\":\"android-space\",\"actor\":\"pixel\",\"seq\":2,\"deps\":{\"pixel\":1,\"mac\":1},\"key\":\"doc\",\"kind\":\"resolve\",\"value\":\"merged-android\"}]";
        FolioNative.submitBatch(reopened, resolveOps.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK, "resolve submit failed: " + status[0]);
        require(FolioNative.commit(reopened) == FOLIO_OK, "resolve commit failed");

        byte[] resolvedProg = FolioNative.readProgressAll(reopened, 64, status);
        require(status[0] == FOLIO_OK && new String(resolvedProg, StandardCharsets.UTF_8).contains("\"conflictKeys\":0"),
            "expected conflictKeys=0 after resolve");
        require(FolioNative.close(reopened) == FOLIO_OK, "close reopened failed");

        // 4. Spec 006 v1.1 delta transaction & covers()
        long replCaps = (1L << 3) | (1L << 4) | (1L << 5);
        require((caps & replCaps) == replCaps, "missing v1.1 replication caps: " + caps);
        long dh = FolioNative.restoreDelta("{\"scope\":\"jni-delta\",\"formatEpoch\":1}".getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK && dh != 0L, "restoreDelta failed: " + status[0]);
        String d1 = "{\"batchId\":\"jb1\",\"expectedVector\":{},\"ops\":["
            + "{\"scope\":\"jni-delta\",\"actor\":\"px\",\"seq\":1,\"deps\":{},\"key\":\"k1\",\"kind\":\"put\",\"value\":\"v1\"},"
            + "{\"scope\":\"jni-delta\",\"actor\":\"px\",\"seq\":2,\"deps\":{\"px\":1},\"key\":\"k2\",\"kind\":\"put\",\"value\":\"v2\"}"
            + "]}";
        FolioNative.submitDelta(dh, d1.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK, "submitDelta 1 failed: " + status[0]);
        require(FolioNative.commit(dh) == FOLIO_OK, "commit delta 1 failed");
        String d2 = "{\"batchId\":\"jb2\",\"expectedVector\":{\"px\":2},\"ops\":["
            + "{\"scope\":\"jni-delta\",\"actor\":\"px\",\"seq\":3,\"deps\":{\"px\":2},\"key\":\"k2\",\"kind\":\"put\",\"value\":\"v2-new\"}"
            + "]}";
        FolioNative.submitDelta(dh, d2.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK, "submitDelta 2 failed: " + status[0]);
        byte[] cand2 = FolioNative.readResultAll(dh, 32, status);
        String cand2Str = new String(cand2, StandardCharsets.UTF_8);
        require(!cand2Str.contains("\"k1\"") && cand2Str.contains("\"k2\""), "unexpected delta candidate: " + cand2Str);
        require(FolioNative.commit(dh) == FOLIO_OK, "commit delta 2 failed");
        require(FolioNative.close(dh) == FOLIO_OK, "close delta handle failed");

        String covReq = "{\"have\":{\"scope\":\"jni-delta\",\"formatEpoch\":1,\"vector\":{\"px\":3}},\"need\":{\"scope\":\"jni-delta\",\"formatEpoch\":1,\"vector\":{\"px\":2}}}";
        byte[] covOut = FolioNative.coversJson(covReq.getBytes(StandardCharsets.UTF_8), status);
        require(status[0] == FOLIO_OK && new String(covOut, StandardCharsets.UTF_8).contains("\"covers\":true"), "coversJson failed");

        System.out.println("[PASS] JNI tx, delta tx, covers, chunked read (" + chunks + " chunks), abort, stale-handle, and reopen");
        System.out.println("ALL JVM JNI TESTS PASSED");
    }
}
