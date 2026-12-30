import XCTest
@testable import Folio

final class FolioTests: XCTestCase {
    func testAbiVerification() throws {
        let info = try FolioABI.verify()
        XCTAssertEqual(info.major, FolioABI.expectedMajor)
        XCTAssertEqual(info.capabilities & FolioCapabilities.allV1, FolioCapabilities.allV1)

        XCTAssertThrowsError(try FolioABI.verify(requiredCapabilities: UInt64(1) << 62)) { error in
            guard case FolioError.missingCapabilities = error else {
                XCTFail("Expected missingCapabilities, got \(error)")
                return
            }
        }
    }

    func testInstanceLifecycleAndChunkedRead() throws {
        let inst = try FolioInstance(scope: "xctest-space")
        defer { inst.close() }

        let ops = """
        [
          {"scope":"xctest-space","actor":"a","seq":1,"deps":{},"key":"k","kind":"put","value":"v1"},
          {"scope":"xctest-space","actor":"b","seq":1,"deps":{},"key":"k","kind":"put","value":"v2"}
        ]
        """
        let total = try inst.submitBatch(ops)
        XCTAssertGreaterThan(total, 0)

        let chunked = try inst.readResult(chunkSize: 16)
        let full = try inst.readResult(chunkSize: 4096)
        XCTAssertEqual(UInt64(chunked.count), total)
        XCTAssertEqual(chunked, full)

        try inst.commit()
        let progress = try inst.readProgress(chunkSize: 16)
        XCTAssertEqual(progress.committedBatches, 1)
        XCTAssertEqual(progress.conflictKeys, 1)
        XCTAssertFalse(progress.pending)

        let persisted = try inst.readState(chunkSize: 16)
        inst.close()

        XCTAssertThrowsError(try inst.readProgress()) { error in
            guard case FolioError.status(.invalidHandle, _) = error else {
                XCTFail("Expected invalidHandle after close, got \(error)")
                return
            }
        }

        let reopened = try FolioInstance(stateJSON: persisted)
        defer { reopened.close() }
        let reopenedProgress = try reopened.readProgress()
        XCTAssertEqual(reopenedProgress.conflictKeys, 1)
    }
}
