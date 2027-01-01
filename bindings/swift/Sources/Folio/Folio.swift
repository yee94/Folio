import CFolio
import Foundation

/// Fixed-width status codes matching `core/folio.h`.
public enum FolioStatus: Int32, Sendable, Equatable {
    case ok = 0
    case invalidArg = -1
    case bufferTooSmall = -2
    case invalidHandle = -3
    case busy = -4
    case malformedJson = -5
    case scopeMismatch = -6
    case missingDeps = -7
    case invalidState = -8
    case noPending = -9
    case pendingExists = -10
    case conflictDup = -11
    case internalError = -12
    case unsupported = -13
    case staleBase = -14
    case prunedHistory = -15
    case unauthorized = -16
    case corruptCheckpoint = -17
    case incomparable = -18
    case cancelled = -19
    case frameTooLarge = -20
}

/// Errors thrown by the Swift Folio binding.
public enum FolioError: Error, Sendable, Equatable, CustomStringConvertible {
    case incompatibleAbi(expected: UInt32, actual: UInt32)
    case missingCapabilities(required: UInt64, actual: UInt64)
    case nativeTrap(code: Int32, message: String)
    case status(FolioStatus, detail: String?)
    case unknownStatus(Int32)
    case invalidUtf8
    case chunkReadStalled
    case chunkOverflow

    public var description: String {
        switch self {
        case let .incompatibleAbi(expected, actual):
            return "Folio ABI major mismatch: expected \(expected), got \(actual)"
        case let .missingCapabilities(required, actual):
            return "Folio missing required capabilities: required=0x\(String(required, radix: 16)), actual=0x\(String(actual, radix: 16))"
        case let .nativeTrap(code, message):
            return "Folio Blood runtime trap (code=\(code)): \(message)"
        case let .status(code, detail):
            if let detail, !detail.isEmpty {
                return "Folio error \(code) (\(code.rawValue)): \(detail)"
            }
            return "Folio error \(code) (\(code.rawValue))"
        case let .unknownStatus(raw):
            return "Folio unknown status code \(raw)"
        case .invalidUtf8:
            return "Folio output was not valid UTF-8"
        case .chunkReadStalled:
            return "Folio chunked read made zero progress"
        case .chunkOverflow:
            return "Folio chunked read exceeded reported total length"
        }
    }
}

/// ABI version and capability summary reported by the linked native core.
public struct FolioAbiInfo: Sendable, Equatable {
    public let major: UInt32
    public let minor: UInt32
    public let capabilities: UInt64
}

/// Decoded progress snapshot returned by `FolioInstance.readProgress()`.
public struct FolioProgress: Codable, Sendable, Equatable {
    public let scope: String
    public let vector: [String: UInt64]
    public let headKeys: UInt64
    public let conflictKeys: UInt64
    public let pending: Bool
    public let committedBatches: UInt64
    public let lastCommittedBatch: String?
}

/// Capability constants mirrored from `core/folio.h`.
public enum FolioCapabilities {
    public static let jsonReduce: UInt64 = UInt64(FOLIO_CAP_JSON_REDUCE)
    public static let instanceTx: UInt64 = UInt64(FOLIO_CAP_INSTANCE_TX)
    public static let chunkedRead: UInt64 = UInt64(FOLIO_CAP_CHUNKED_READ)
    public static let deltaTx: UInt64 = UInt64(FOLIO_CAP_DELTA_TX)
    public static let checkpointStream: UInt64 = UInt64(FOLIO_CAP_CHECKPOINT_STREAM)
    public static let replication: UInt64 = UInt64(FOLIO_CAP_REPLICATION)
    public static let planner = UInt64(FOLIO_CAP_PLANNER)
    public static let partRead = UInt64(FOLIO_CAP_PART_READ)
    public static let allV1: UInt64 = jsonReduce | instanceTx | chunkedRead
    public static let allReplication: UInt64 = allV1 | deltaTx | checkpointStream | replication
}

@inline(__always)
private func checkBloodTrap() throws {
    let code = blood_last_trap_code()
    if code != 0 {
        let msg: String
        if let ptr = blood_last_trap_msg() {
            msg = String(cString: ptr)
        } else {
            msg = "unknown trap"
        }
        throw FolioError.nativeTrap(code: code, message: msg)
    }
}

@inline(__always)
private func mapError(_ rc: Int32, detail: String? = nil) -> FolioError {
    if let status = FolioStatus(rawValue: rc) {
        return .status(status, detail: detail)
    }
    return .unknownStatus(rc)
}

/// Serialize commands and close on the owning executor. Commands use the planner/1 JSON contract.
public final class FolioPlanner {
    private var handle: UInt64 = 0

    public init(config: Data) throws {
        let abi = try FolioABI.verify()
        guard abi.capabilities & FolioCapabilities.planner != 0 else { throw mapError(-13) }
        var h: UInt64 = 0
        let rc = config.withUnsafeBytes { folio_planner_open($0.bindMemory(to: UInt8.self).baseAddress, $0.count, &h) }
        try checkBloodTrap()
        guard rc == 0 else { throw mapError(rc) }
        handle = h
    }

    public func command(_ json: Data) throws -> Data {
        var length: UInt64 = 0
        let rc = json.withUnsafeBytes { folio_planner_submit(handle, $0.bindMemory(to: UInt8.self).baseAddress, $0.count, &length) }
        try checkBloodTrap()
        guard rc == 0 else { throw mapError(rc) }
        guard length > 0 else { return Data() }
        guard let count = Int(exactly: length) else { throw FolioError.chunkOverflow }
        var out = Data(count: count)
        var written: UInt64 = 0
        let status = out.withUnsafeMutableBytes {
            folio_planner_read(handle, 0, $0.bindMemory(to: UInt8.self).baseAddress, count, &written, &length)
        }
        try checkBloodTrap()
        guard status == 0 else { throw mapError(status) }
        return out
    }

    public func close() throws {
        if handle == 0 { return }
        let rc = folio_planner_close(handle)
        try checkBloodTrap()
        guard rc == 0 else { throw mapError(rc) }
        handle = 0
    }
    deinit { try? close() }
}

/// ABI verification and stateless JSON reducer entry points.
public enum FolioABI {
    public static let expectedMajor: UInt32 = FOLIO_ABI_MAJOR
    public static let expectedMinor: UInt32 = FOLIO_ABI_MINOR

    /// Inspect ABI version and capability bits exported by the statically linked library.
    public static func info() throws -> FolioAbiInfo {
        let major = folio_abi_major()
        try checkBloodTrap()
        let minor = folio_abi_minor()
        try checkBloodTrap()
        let caps = folio_capabilities()
        try checkBloodTrap()
        return FolioAbiInfo(major: major, minor: minor, capabilities: caps)
    }

    /// Verify major ABI version and required capability bitmask before opening storage.
    @discardableResult
    public static func verify(requiredCapabilities: UInt64 = FolioCapabilities.allV1) throws -> FolioAbiInfo {
        let current = try info()
        guard current.major == expectedMajor else {
            throw FolioError.incompatibleAbi(expected: expectedMajor, actual: current.major)
        }
        guard (current.capabilities & requiredCapabilities) == requiredCapabilities else {
            throw FolioError.missingCapabilities(required: requiredCapabilities, actual: current.capabilities)
        }
        return current
    }

    /// Stateless one-shot causal MV-register reducer over UTF-8 JSON bytes.
    /// Automatically resizes the caller-owned output buffer on `FOLIO_ERR_BUFFER_TOO_SMALL`.
    public static func reduceJSON(_ input: Data, initialCapacity: Int = 4096) throws -> Data {
        try verify(requiredCapabilities: FolioCapabilities.jsonReduce)

        var cap = max(initialCapacity, 0)
        var outBuf = [UInt8](repeating: 0, count: cap)

        for _ in 0..<4 {
            var needed: UInt64 = 0
            let rc: Int32 = input.withUnsafeBytes { rawIn in
                let inPtr = rawIn.bindMemory(to: UInt8.self).baseAddress
                let inLen = rawIn.count
                if outBuf.isEmpty {
                    return folio_reduce_json(inPtr, inLen, nil, 0, &needed)
                }
                return outBuf.withUnsafeMutableBufferPointer { outPtr in
                    folio_reduce_json(inPtr, inLen, outPtr.baseAddress, outPtr.count, &needed)
                }
            }
            try checkBloodTrap()

            if rc == FOLIO_OK {
                return Data(outBuf.prefix(Int(needed)))
            }
            if rc == FOLIO_ERR_BUFFER_TOO_SMALL {
                cap = max(Int(needed), 1)
                outBuf = [UInt8](repeating: 0, count: cap)
                continue
            }
            throw mapError(rc)
        }

        throw FolioError.status(.bufferTooSmall, detail: "output buffer did not converge")
    }

    /// Convenience UTF-8 String overload for `reduceJSON(_:)`.
    public static func reduceJSON(_ input: String, initialCapacity: Int = 4096) throws -> String {
        let out = try reduceJSON(Data(input.utf8), initialCapacity: initialCapacity)
        guard let str = String(data: out, encoding: .utf8) else {
            throw FolioError.invalidUtf8
        }
        return str
    }

    /// Evaluate `covers(have, need)` against native replication core (Spec 006 F3).
    public static func coversJSON(_ requestJSON: Data, initialCapacity: Int = 1024) throws -> Data {
        try verify(requiredCapabilities: FolioCapabilities.replication)
        var cap = max(initialCapacity, 64)
        var outBuf = [UInt8](repeating: 0, count: cap)
        for _ in 0..<4 {
            var needed: UInt64 = 0
            let rc: Int32 = requestJSON.withUnsafeBytes { rawIn in
                let inPtr = rawIn.bindMemory(to: UInt8.self).baseAddress
                return outBuf.withUnsafeMutableBufferPointer { outPtr in
                    folio_covers(inPtr, rawIn.count, outPtr.baseAddress, outPtr.count, &needed)
                }
            }
            try checkBloodTrap()
            if rc == FOLIO_OK {
                return Data(outBuf.prefix(Int(needed)))
            }
            if rc == FOLIO_ERR_BUFFER_TOO_SMALL {
                cap = max(Int(needed), 1)
                outBuf = [UInt8](repeating: 0, count: cap)
                continue
            }
            throw mapError(rc)
        }
        throw FolioError.status(.bufferTooSmall, detail: "covers output buffer did not converge")
    }
}

/// Thread-safe, serially driven wrapper around an opaque `folio_handle_t` instance.
/// Business code never touches raw C pointers.
public final class FolioInstance: @unchecked Sendable {
    private let lock = NSLock()
    private var handle: folio_handle_t
    private var isClosed: Bool = false

    /// Open a new empty instance bound to `scope`.
    public init(scope: String) throws {
        try FolioABI.verify(requiredCapabilities: FolioCapabilities.allV1)
        let scopeData = Data(scope.utf8)
        var rawHandle: folio_handle_t = 0
        let rc: Int32 = scopeData.withUnsafeBytes { rawBuf in
            folio_open(rawBuf.bindMemory(to: UInt8.self).baseAddress, rawBuf.count, &rawHandle)
        }
        try checkBloodTrap()
        guard rc == FOLIO_OK, rawHandle != 0 else {
            throw mapError(rc)
        }
        self.handle = rawHandle
    }

    /// Open a new instance restored from persisted State JSON (`{scope,vector,heads}`).
    public init(stateJSON: Data) throws {
        try FolioABI.verify(requiredCapabilities: FolioCapabilities.allV1)
        var rawHandle: folio_handle_t = 0
        let rc: Int32 = stateJSON.withUnsafeBytes { rawBuf in
            folio_open_with_state(rawBuf.bindMemory(to: UInt8.self).baseAddress, rawBuf.count, &rawHandle)
        }
        try checkBloodTrap()
        guard rc == FOLIO_OK, rawHandle != 0 else {
            throw mapError(rc)
        }
        self.handle = rawHandle
    }

    public convenience init(stateJSON: String) throws {
        try self.init(stateJSON: Data(stateJSON.utf8))
    }

    deinit {
        close()
    }

    /// Whether `close()` has been called on this wrapper.
    public var closed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return isClosed
    }

    /// Submit a batch of Ops (`Op[]` JSON). Stages a candidate without modifying committed state.
    /// Returns the exact byte length of the buffered result JSON (readable via `readResult`).
    /// On validation rejection, reads the buffered error JSON and includes it in `FolioError.status`.
    @discardableResult
    public func submitBatch(_ opsJSON: Data) throws -> UInt64 {
        lock.lock()
        defer { lock.unlock() }

        let h = try requireOpenHandleLocked()
        var totalLen: UInt64 = 0
        let rc: Int32 = opsJSON.withUnsafeBytes { rawBuf in
            folio_submit_batch(h, rawBuf.bindMemory(to: UInt8.self).baseAddress, rawBuf.count, &totalLen)
        }
        try checkBloodTrap()

        if rc == FOLIO_OK {
            return totalLen
        }

        var detail: String? = nil
        if totalLen > 0 {
            if let errBytes = try? readAllChunksLocked(handle: h, chunkSize: 4096, reader: folio_read_result),
               let errText = String(data: errBytes, encoding: .utf8) {
                detail = errText
            }
        }
        throw mapError(rc, detail: detail)
    }

    @discardableResult
    public func submitBatch(_ opsJSON: String) throws -> UInt64 {
        try submitBatch(Data(opsJSON.utf8))
    }

    /// Stage an incremental delta transaction (`{batchId?, expectedVector?, ops}` JSON, Spec 006 F1).
    @discardableResult
    public func submitDelta(_ reqJSON: Data) throws -> UInt64 {
        try FolioABI.verify(requiredCapabilities: FolioCapabilities.deltaTx)
        lock.lock()
        defer { lock.unlock() }

        let h = try requireOpenHandleLocked()
        var totalLen: UInt64 = 0
        let rc: Int32 = reqJSON.withUnsafeBytes { rawBuf in
            folio_submit_delta(h, rawBuf.bindMemory(to: UInt8.self).baseAddress, rawBuf.count, &totalLen)
        }
        try checkBloodTrap()

        if rc == FOLIO_OK {
            return totalLen
        }

        var detail: String? = nil
        if totalLen > 0 {
            if let errBytes = try? readAllChunksLocked(handle: h, chunkSize: 4096, reader: folio_read_result),
               let errText = String(data: errBytes, encoding: .utf8) {
                detail = errText
            }
        }
        throw mapError(rc, detail: detail)
    }

    @discardableResult
    public func submitDelta(_ reqJSON: String) throws -> UInt64 {
        try submitDelta(Data(reqJSON.utf8))
    }

    /// Read buffered result JSON from the last `submitBatch` using caller-owned chunks.
    /// Never re-executes the batch.
    public func readResult(chunkSize: Int = 65536) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let h = try requireOpenHandleLocked()
        return try readAllChunksLocked(handle: h, chunkSize: chunkSize, reader: folio_read_result)
    }

    /// Commit the staged candidate batch into committed state.
    public func commit() throws {
        lock.lock()
        defer { lock.unlock() }
        let h = try requireOpenHandleLocked()
        let rc = folio_commit(h)
        try checkBloodTrap()
        guard rc == FOLIO_OK else {
            throw mapError(rc)
        }
    }

    /// Discard any staged candidate batch without affecting committed state.
    public func abort() throws {
        lock.lock()
        defer { lock.unlock() }
        let h = try requireOpenHandleLocked()
        let rc = folio_abort(h)
        try checkBloodTrap()
        guard rc == FOLIO_OK else {
            throw mapError(rc)
        }
    }

    /// Read committed State JSON (`{scope,vector,heads}`) in chunks.
    public func readState(chunkSize: Int = 65536) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let h = try requireOpenHandleLocked()
        return try readAllChunksLocked(handle: h, chunkSize: chunkSize, reader: folio_read_state)
    }

    /// Read committed progress JSON raw bytes in chunks.
    public func readProgressJSON(chunkSize: Int = 65536) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        let h = try requireOpenHandleLocked()
        return try readAllChunksLocked(handle: h, chunkSize: chunkSize, reader: folio_read_progress)
    }

    /// Read and decode committed progress metadata.
    public func readProgress(chunkSize: Int = 65536) throws -> FolioProgress {
        let data = try readProgressJSON(chunkSize: chunkSize)
        return try JSONDecoder().decode(FolioProgress.self, from: data)
    }

    /// Close and release the native instance. Subsequent calls fail with `.status(.invalidHandle)`.
    public func close() {
        lock.lock()
        if isClosed {
            lock.unlock()
            return
        }
        let h = handle
        isClosed = true
        handle = 0
        lock.unlock()

        if h != 0 {
            _ = folio_close(h)
            _ = blood_last_trap_code()
        }
    }

    private func requireOpenHandleLocked() throws -> folio_handle_t {
        if isClosed || handle == 0 {
            throw FolioError.status(.invalidHandle, detail: "instance is closed")
        }
        return handle
    }

    private typealias ChunkReader = (
        folio_handle_t,
        UInt64,
        UnsafeMutablePointer<UInt8>?,
        Int,
        UnsafeMutablePointer<UInt64>?,
        UnsafeMutablePointer<UInt64>?
    ) -> Int32

    private func readAllChunksLocked(
        handle: folio_handle_t,
        chunkSize: Int,
        reader: ChunkReader
    ) throws -> Data {
        let step = max(chunkSize, 1)
        var scratch = [UInt8](repeating: 0, count: step)
        var result = Data()
        var offset: UInt64 = 0
        var reserved = false

        while true {
            var written: UInt64 = 0
            var total: UInt64 = 0
            let rc: Int32 = scratch.withUnsafeMutableBufferPointer { buf in
                reader(handle, offset, buf.baseAddress, buf.count, &written, &total)
            }
            try checkBloodTrap()

            if rc != FOLIO_OK && rc != FOLIO_ERR_BUFFER_TOO_SMALL {
                throw mapError(rc)
            }

            if !reserved {
                result.reserveCapacity(Int(total))
                reserved = true
            }

            if written > 0 {
                if offset + written > total {
                    throw FolioError.chunkOverflow
                }
                result.append(contentsOf: scratch[0..<Int(written)])
                offset += written
            }

            if rc == FOLIO_OK {
                return result
            }

            if written == 0 {
                throw FolioError.chunkReadStalled
            }
        }
    }
}

/// Off-main-thread serial runner suitable for iOS/macOS UI hosts (Spec 004).
/// Ensures long batches or snapshot reads never block the UI thread.
public final class FolioSerialQueueRunner: @unchecked Sendable {
    private let instance: FolioInstance
    private let queue: DispatchQueue

    public init(instance: FolioInstance, label: String = "dev.yee94.folio.instance") {
        self.instance = instance
        self.queue = DispatchQueue(label: label, qos: .userInitiated)
    }

    private func withWorkerThread<T>(_ body: () throws -> T) throws -> T {
        _ = blood_thread_enter()
        return try body()
    }

    public func submitAndRead(
        opsJSON: Data,
        chunkSize: Int = 65536
    ) async throws -> Data {
        try await withCheckedThrowingContinuation { cont in
            queue.async {
                do {
                    let data = try self.withWorkerThread {
                        _ = try self.instance.submitBatch(opsJSON)
                        return try self.instance.readResult(chunkSize: chunkSize)
                    }
                    cont.resume(returning: data)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    public func commit() async throws {
        try await withCheckedThrowingContinuation { cont in
            queue.async {
                do {
                    try self.withWorkerThread {
                        try self.instance.commit()
                    }
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    public func readState(chunkSize: Int = 65536) async throws -> Data {
        try await withCheckedThrowingContinuation { cont in
            queue.async {
                do {
                    let data = try self.withWorkerThread {
                        try self.instance.readState(chunkSize: chunkSize)
                    }
                    cont.resume(returning: data)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    public func close() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            queue.async {
                _ = blood_thread_enter()
                self.instance.close()
                cont.resume()
            }
        }
    }
}
