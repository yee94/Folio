package dev.yee94.folio;

/**
 * Host JVM mirror of `FolioNative.kt` using identical JNI method signatures,
 * allowing end-to-end JNI testing on OpenJDK without requiring kotlinc or an Android emulator.
 */
public final class FolioNative {
    static {
        System.loadLibrary("folio");
        System.loadLibrary("folio_jni");
    }

    public static native int abiMajor();
    public static native int abiMinor();
    public static native long capabilities();

    public static native byte[] reduceJson(byte[] input, int initialCap, int[] statusOut);

    public static native long open(byte[] scopeUtf8, int[] statusOut);
    public static native long openWithState(byte[] stateJson, int[] statusOut);
    public static native long submitBatch(long handle, byte[] opsJson, int[] statusOut);

    public static native byte[] readResultChunk(
        long handle,
        long offset,
        int maxLen,
        long[] metaOut,
        int[] statusOut
    );
    public static native byte[] readResultAll(long handle, int chunkSize, int[] statusOut);

    public static native int commit(long handle);
    public static native int abort(long handle);

    public static native byte[] readStateChunk(
        long handle,
        long offset,
        int maxLen,
        long[] metaOut,
        int[] statusOut
    );
    public static native byte[] readStateAll(long handle, int chunkSize, int[] statusOut);

    public static native byte[] readProgressChunk(
        long handle,
        long offset,
        int maxLen,
        long[] metaOut,
        int[] statusOut
    );
    public static native byte[] readProgressAll(long handle, int chunkSize, int[] statusOut);

    public static native int close(long handle);

    public static native long restoreDelta(byte[] reqJson, int[] statusOut);
    public static native long submitDelta(long handle, byte[] reqJson, int[] statusOut);
    public static native byte[] coversJson(byte[] reqJson, int[] statusOut);
    public static native long plannerOpen(byte[] config, int[] statusOut);
    public static native byte[] plannerCommand(long handle, byte[] json, int[] statusOut);
    public static native int plannerClose(long handle);
}
