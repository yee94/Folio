package dev.yee94.folio

/**
 * Low-level JNI declarations backed by `libfolio.so` + `libfolio_jni.so`
 * (or `.dylib` on macOS JVM hosts). Business code should use [FolioAbi] and [FolioInstance].
 */
object FolioNative {
    @Volatile
    private var loaded: Boolean = false

    fun ensureLoaded() {
        if (loaded) return
        synchronized(this) {
            if (loaded) return
            // Load Blood core first so Android's linker resolves libfolio.so before libfolio_jni.so.
            System.loadLibrary("folio")
            System.loadLibrary("folio_jni")
            loaded = true
        }
    }

    /** Optional hook for tests that load explicit absolute library paths. */
    fun loadFromPaths(coreLibPath: String, jniLibPath: String) {
        synchronized(this) {
            if (loaded) return
            System.load(coreLibPath)
            System.load(jniLibPath)
            loaded = true
        }
    }

    @JvmStatic external fun abiMajor(): Int
    @JvmStatic external fun abiMinor(): Int
    @JvmStatic external fun capabilities(): Long

    @JvmStatic external fun reduceJson(input: ByteArray, initialCap: Int, statusOut: IntArray): ByteArray?

    @JvmStatic external fun open(scopeUtf8: ByteArray, statusOut: IntArray): Long
    @JvmStatic external fun openWithState(stateJson: ByteArray, statusOut: IntArray): Long
    @JvmStatic external fun submitBatch(handle: Long, opsJson: ByteArray, statusOut: IntArray): Long

    @JvmStatic external fun readResultChunk(
        handle: Long,
        offset: Long,
        maxLen: Int,
        metaOut: LongArray,
        statusOut: IntArray,
    ): ByteArray?

    @JvmStatic external fun readResultAll(handle: Long, chunkSize: Int, statusOut: IntArray): ByteArray?

    @JvmStatic external fun commit(handle: Long): Int
    @JvmStatic external fun abort(handle: Long): Int

    @JvmStatic external fun readStateChunk(
        handle: Long,
        offset: Long,
        maxLen: Int,
        metaOut: LongArray,
        statusOut: IntArray,
    ): ByteArray?

    @JvmStatic external fun readStateAll(handle: Long, chunkSize: Int, statusOut: IntArray): ByteArray?

    @JvmStatic external fun readProgressChunk(
        handle: Long,
        offset: Long,
        maxLen: Int,
        metaOut: LongArray,
        statusOut: IntArray,
    ): ByteArray?

    @JvmStatic external fun readProgressAll(handle: Long, chunkSize: Int, statusOut: IntArray): ByteArray?

    @JvmStatic external fun close(handle: Long): Int

    @JvmStatic external fun restoreDelta(reqJson: ByteArray, statusOut: IntArray): Long
    @JvmStatic external fun submitDelta(handle: Long, reqJson: ByteArray, statusOut: IntArray): Long
    @JvmStatic external fun coversJson(reqJson: ByteArray, statusOut: IntArray): ByteArray?
    @JvmStatic external fun plannerOpen(config: ByteArray, statusOut: IntArray): Long
    @JvmStatic external fun plannerCommand(handle: Long, json: ByteArray, statusOut: IntArray): ByteArray?
    @JvmStatic external fun plannerClose(handle: Long): Int
}
