package dev.yee94.folio

import java.nio.charset.StandardCharsets

/** Fixed-width status codes mirrored from `core/folio.h`. */
enum class FolioStatus(val code: Int) {
    OK(0),
    INVALID_ARG(-1),
    BUFFER_TOO_SMALL(-2),
    INVALID_HANDLE(-3),
    BUSY(-4),
    MALFORMED_JSON(-5),
    SCOPE_MISMATCH(-6),
    MISSING_DEPS(-7),
    INVALID_STATE(-8),
    NO_PENDING(-9),
    PENDING_EXISTS(-10),
    CONFLICT_DUP(-11),
    INTERNAL(-12),
    UNSUPPORTED(-13),
    STALE_BASE(-14),
    PRUNED_HISTORY(-15),
    UNAUTHORIZED(-16),
    CORRUPT_CHECKPOINT(-17),
    INCOMPARABLE(-18),
    CANCELLED(-19),
    FRAME_TOO_LARGE(-20);

    companion object {
        fun fromCode(code: Int): FolioStatus? = values().firstOrNull { it.code == code }
    }
}

/** Capability bitmask constants mirrored from `core/folio.h`. */
object FolioCapabilities {
    const val JSON_REDUCE: Long = 1L shl 0
    const val INSTANCE_TX: Long = 1L shl 1
    const val CHUNKED_READ: Long = 1L shl 2
    const val DELTA_TX: Long = 1L shl 3
    const val CHECKPOINT_STREAM: Long = 1L shl 4
    const val REPLICATION: Long = 1L shl 5
    const val PLANNER: Long = 1L shl 6
    const val PART_READ: Long = 1L shl 7
    const val ALL_V1: Long = JSON_REDUCE or INSTANCE_TX or CHUNKED_READ
    const val ALL_REPLICATION: Long = ALL_V1 or DELTA_TX or CHECKPOINT_STREAM or REPLICATION
}

data class FolioAbiInfo(
    val major: Int,
    val minor: Int,
    val capabilities: Long,
)

class FolioException(
    val statusCode: Int,
    val status: FolioStatus? = FolioStatus.fromCode(statusCode),
    val detail: String? = null,
    message: String = buildString {
        append("Folio error ")
        append(status?.name ?: "UNKNOWN")
        append(" (")
        append(statusCode)
        append(")")
        if (!detail.isNullOrEmpty()) {
            append(": ")
            append(detail)
        }
    },
    cause: Throwable? = null,
) : RuntimeException(message, cause)

/**
 * ABI version/capability verification and stateless JSON reduction.
 */
object FolioAbi {
    const val EXPECTED_MAJOR: Int = 1
    const val EXPECTED_MINOR: Int = 2

    fun info(): FolioAbiInfo {
        FolioNative.ensureLoaded()
        return FolioAbiInfo(
            major = FolioNative.abiMajor(),
            minor = FolioNative.abiMinor(),
            capabilities = FolioNative.capabilities(),
        )
    }

    /**
     * Validates ABI major version and required capability bits before opening storage (ABI02).
     * Never falls back to an external process.
     */
    fun verify(requiredCapabilities: Long = FolioCapabilities.ALL_V1): FolioAbiInfo {
        val current = try {
            info()
        } catch (t: UnsatisfiedLinkError) {
            throw FolioException(
                statusCode = FolioStatus.INVALID_STATE.code,
                detail = "Missing required Folio native library or symbol",
                cause = t,
            )
        }
        if (current.major != EXPECTED_MAJOR) {
            throw FolioException(
                statusCode = FolioStatus.INVALID_STATE.code,
                detail = "Incompatible Folio ABI major version: expected $EXPECTED_MAJOR, got ${current.major}",
            )
        }
        if ((current.capabilities and requiredCapabilities) != requiredCapabilities) {
            throw FolioException(
                statusCode = FolioStatus.INVALID_STATE.code,
                detail = "Missing Folio ABI capabilities: required=0x${requiredCapabilities.toString(16)}, actual=0x${current.capabilities.toString(16)}",
            )
        }
        return current
    }

    /**
     * Stateless one-shot JSON causal MV-register reducer.
     * Automatically resizes the native output buffer on `FOLIO_ERR_BUFFER_TOO_SMALL`.
     */
    fun reduceJson(input: ByteArray, initialCap: Int = 4096): ByteArray {
        verify(FolioCapabilities.JSON_REDUCE)
        val statusOut = IntArray(1)
        val out = FolioNative.reduceJson(input, initialCap, statusOut)
        if (statusOut[0] != FolioStatus.OK.code || out == null) {
            throw FolioException(statusOut[0])
        }
        return out
    }

    fun reduceJson(input: String, initialCap: Int = 4096): String =
        String(reduceJson(input.toByteArray(StandardCharsets.UTF_8), initialCap), StandardCharsets.UTF_8)
}

class FolioPlanner(config: String) : AutoCloseable {
    private var handle: Long
    init {
        if (FolioAbi.verify().capabilities and FolioCapabilities.PLANNER == 0L) {
            throw FolioException(FolioStatus.UNSUPPORTED.code)
        }
        val status = IntArray(1)
        handle = FolioNative.plannerOpen(config.toByteArray(), status)
        if (status[0] != 0) throw FolioException(status[0])
    }

    @Synchronized fun command(json: String): String {
        val status = IntArray(1)
        val data = FolioNative.plannerCommand(handle, json.toByteArray(), status)
        if (data == null || status[0] != 0) throw FolioException(status[0])
        return String(data, StandardCharsets.UTF_8)
    }

    @Synchronized override fun close() {
        if (handle == 0L) return
        val rc = FolioNative.plannerClose(handle)
        if (rc != 0) throw FolioException(rc)
        handle = 0L
    }
}

/**
 * Thread-safe, serially driven Kotlin wrapper around an opaque `folio_handle_t`.
 * Business code never touches raw pointers or native handles directly.
 */
class FolioInstance private constructor(
    private var handle: Long,
) : AutoCloseable {
    private val lock = Any()
    private var closed: Boolean = false

    companion object {
        fun open(scope: String): FolioInstance {
            FolioAbi.verify(FolioCapabilities.ALL_V1)
            val statusOut = IntArray(1)
            val h = FolioNative.open(scope.toByteArray(StandardCharsets.UTF_8), statusOut)
            if (statusOut[0] != FolioStatus.OK.code || h == 0L) {
                throw FolioException(statusOut[0])
            }
            return FolioInstance(h)
        }

        fun openWithState(stateJson: ByteArray): FolioInstance {
            FolioAbi.verify(FolioCapabilities.ALL_V1)
            val statusOut = IntArray(1)
            val h = FolioNative.openWithState(stateJson, statusOut)
            if (statusOut[0] != FolioStatus.OK.code || h == 0L) {
                throw FolioException(statusOut[0])
            }
            return FolioInstance(h)
        }

        fun openWithState(stateJson: String): FolioInstance =
            openWithState(stateJson.toByteArray(StandardCharsets.UTF_8))
    }

    val isClosed: Boolean
        get() = synchronized(lock) { closed }

    /**
     * Atomically validates and stages a batch of Ops (`Op[]` UTF-8 JSON).
     * Returns the exact byte length of the buffered result JSON (readable via [readResult]).
     */
    fun submitBatch(opsJson: ByteArray): Long = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val statusOut = IntArray(1)
        val totalLen = FolioNative.submitBatch(h, opsJson, statusOut)
        if (statusOut[0] == FolioStatus.OK.code) {
            return totalLen
        }
        var detail: String? = null
        if (totalLen > 0L) {
            val errStatus = IntArray(1)
            val errBytes = FolioNative.readResultAll(h, 4096, errStatus)
            if (errStatus[0] == FolioStatus.OK.code && errBytes != null) {
                detail = String(errBytes, StandardCharsets.UTF_8)
            }
        }
        throw FolioException(statusOut[0], detail = detail)
    }

    fun submitBatch(opsJson: String): Long =
        submitBatch(opsJson.toByteArray(StandardCharsets.UTF_8))

    /** Stage an incremental delta transaction (`{batchId?, expectedVector?, ops}` JSON, Spec 006 F1). */
    fun submitDelta(reqJson: ByteArray): Long = synchronized(lock) {
        FolioAbi.verify(FolioCapabilities.DELTA_TX)
        val h = requireOpenHandleLocked()
        val statusOut = IntArray(1)
        val totalLen = FolioNative.submitDelta(h, reqJson, statusOut)
        if (statusOut[0] == FolioStatus.OK.code) {
            return totalLen
        }
        var detail: String? = null
        if (totalLen > 0L) {
            val errStatus = IntArray(1)
            val errBytes = FolioNative.readResultAll(h, 4096, errStatus)
            if (errStatus[0] == FolioStatus.OK.code && errBytes != null) {
                detail = String(errBytes, StandardCharsets.UTF_8)
            }
        }
        throw FolioException(statusOut[0], detail = detail)
    }

    fun submitDelta(reqJson: String): Long =
        submitDelta(reqJson.toByteArray(StandardCharsets.UTF_8))

    /** Read buffered submit result using chunked reads; never re-executes the batch. */
    fun readResult(chunkSize: Int = 65536): ByteArray = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val statusOut = IntArray(1)
        val bytes = FolioNative.readResultAll(h, chunkSize, statusOut)
        if (statusOut[0] != FolioStatus.OK.code || bytes == null) {
            throw FolioException(statusOut[0])
        }
        bytes
    }

    fun readResultString(chunkSize: Int = 65536): String =
        String(readResult(chunkSize), StandardCharsets.UTF_8)

    fun commit() = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val rc = FolioNative.commit(h)
        if (rc != FolioStatus.OK.code) {
            throw FolioException(rc)
        }
    }

    fun abort() = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val rc = FolioNative.abort(h)
        if (rc != FolioStatus.OK.code) {
            throw FolioException(rc)
        }
    }

    /** Read committed State JSON (`{scope,vector,heads}`) in chunks. */
    fun readState(chunkSize: Int = 65536): ByteArray = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val statusOut = IntArray(1)
        val bytes = FolioNative.readStateAll(h, chunkSize, statusOut)
        if (statusOut[0] != FolioStatus.OK.code || bytes == null) {
            throw FolioException(statusOut[0])
        }
        bytes
    }

    fun readStateString(chunkSize: Int = 65536): String =
        String(readState(chunkSize), StandardCharsets.UTF_8)

    /** Read committed progress JSON in chunks. */
    fun readProgress(chunkSize: Int = 65536): ByteArray = synchronized(lock) {
        val h = requireOpenHandleLocked()
        val statusOut = IntArray(1)
        val bytes = FolioNative.readProgressAll(h, chunkSize, statusOut)
        if (statusOut[0] != FolioStatus.OK.code || bytes == null) {
            throw FolioException(statusOut[0])
        }
        bytes
    }

    fun readProgressString(chunkSize: Int = 65536): String =
        String(readProgress(chunkSize), StandardCharsets.UTF_8)

    override fun close() {
        val h: Long
        synchronized(lock) {
            if (closed) return
            closed = true
            h = handle
            handle = 0L
        }
        if (h != 0L) {
            FolioNative.close(h)
        }
    }

    private fun requireOpenHandleLocked(): Long {
        if (closed || handle == 0L) {
            throw FolioException(FolioStatus.INVALID_HANDLE.code, detail = "instance is closed")
        }
        return handle
    }
}
