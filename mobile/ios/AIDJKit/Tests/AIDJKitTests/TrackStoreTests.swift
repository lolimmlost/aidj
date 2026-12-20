import XCTest
@testable import AIDJKit

final class TrackStoreTests: XCTestCase {
    private var dir: URL!
    private var clock = Date(timeIntervalSince1970: 1_000_000)

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("trackstore-\(UUID().uuidString)")
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func makeStore() -> TrackStore {
        TrackStore(directory: dir, now: { [unowned self] in self.clock })
    }

    /// Write `bytes` to the song's part file and commit it.
    @discardableResult
    private func put(_ store: TrackStore, _ id: String, bytes: Int, version: String = "original",
                     ext: String = "mp3", kind: TrackStore.Kind = .auto) throws -> TrackStore.Entry {
        let part = store.partURL(songId: id, version: version)
        try Data(repeating: 1, count: bytes).write(to: part)
        clock += 1
        return try store.commit(songId: id, version: version, ext: ext, from: part, expectedBytes: Int64(bytes), kind: kind)
    }

    func testCommitThenLookup() throws {
        let s = makeStore()
        XCTAssertNil(s.file(for: "a"))
        try put(s, "a", bytes: 100)
        let url = try XCTUnwrap(s.file(for: "a"))
        XCTAssertEqual(url.pathExtension, "mp3")
        XCTAssertEqual(s.totals, .init(count: 1, bytes: 100, keptBytes: 0, autoBytes: 100))
    }

    func testPartFilesAreNeverStored() throws {
        let s = makeStore()
        try Data(repeating: 1, count: 50).write(to: s.partURL(songId: "a", version: "original"))
        XCTAssertFalse(s.contains("a"))
        XCTAssertEqual(makeStore().totals.count, 0)
    }

    func testSizeMismatchIsRejectedAndPartDeleted() throws {
        let s = makeStore()
        let part = s.partURL(songId: "a", version: "original")
        try Data(repeating: 1, count: 80).write(to: part)
        XCTAssertThrowsError(try s.commit(songId: "a", version: "original", ext: "flac", from: part, expectedBytes: 100)) {
            XCTAssertEqual($0 as? TrackStore.StoreError, .sizeMismatch(expected: 100, got: 80))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: part.path))
        XCTAssertFalse(s.contains("a"))
    }

    func testTranscodeWithoutLengthIsAccepted() throws {
        let s = makeStore()
        let part = s.partURL(songId: "a", version: "mp3-320")
        try Data(repeating: 1, count: 80).write(to: part)
        XCTAssertNoThrow(try s.commit(songId: "a", version: "mp3-320", ext: "mp3", from: part, expectedBytes: nil))
        XCTAssertTrue(s.contains("a"))
    }

    func testOriginalPreferredOverTranscode() throws {
        let s = makeStore()
        try put(s, "a", bytes: 10, version: "mp3-320", ext: "mp3")
        try put(s, "a", bytes: 30, version: "original", ext: "flac")
        XCTAssertEqual(s.file(for: "a")?.pathExtension, "flac")
        XCTAssertEqual(s.totals.count, 2)
    }

    func testIndexSurvivesReloadAndVanishedFilesAreForgotten() throws {
        let s = makeStore()
        try put(s, "a", bytes: 10)
        try put(s, "b", bytes: 20)
        let reloaded = makeStore()
        XCTAssertEqual(reloaded.totals.bytes, 30)
        try FileManager.default.removeItem(at: try XCTUnwrap(reloaded.file(for: "a")))
        XCTAssertEqual(makeStore().totals.bytes, 20)
        XCTAssertNil(makeStore().file(for: "a"))
    }

    func testEvictsLeastRecentlyUsedAutoOnly() throws {
        let s = makeStore()
        try put(s, "old", bytes: 100)
        try put(s, "kept", bytes: 100, kind: .kept)
        try put(s, "mid", bytes: 100)
        try put(s, "new", bytes: 100)
        clock += 1
        s.file(for: "old") // played again: now the most recent
        let dropped = s.evict(toFree: 150, protect: [])
        XCTAssertEqual(dropped.map(\.songId), ["mid", "new"])
        XCTAssertTrue(s.contains("old"))
        XCTAssertTrue(s.contains("kept"))
    }

    func testNeverEvictsProtectedSongs() throws {
        let s = makeStore()
        try put(s, "current", bytes: 100)
        try put(s, "next", bytes: 100)
        try put(s, "other", bytes: 100)
        let dropped = s.evict(toFree: 1_000, protect: ["current", "next"])
        XCTAssertEqual(dropped.map(\.songId), ["other"])
        XCTAssertEqual(s.totals.count, 2)
    }

    func testBytesToFreeUsesFloorAndCap() throws {
        let s = makeStore()
        try put(s, "a", bytes: 500)
        var p = TrackStore.Policy(minFreeBytes: 1_000, minFreeFraction: 0.10)
        // 10% of 20_000 = 2_000 floor; 1_500 free → free 500
        XCTAssertEqual(s.bytesToFree(freeBytes: 1_500, volumeBytes: 20_000, policy: p), 500)
        XCTAssertEqual(s.bytesToFree(freeBytes: 5_000, volumeBytes: 20_000, policy: p), 0)
        p.capBytes = 300
        XCTAssertEqual(s.bytesToFree(freeBytes: 5_000, volumeBytes: 20_000, policy: p), 200)
    }

    func testCanFitCountsOnlyDroppableSongs() throws {
        let s = makeStore()
        try put(s, "kept", bytes: 1_000, kind: .kept)
        try put(s, "auto", bytes: 1_000)
        let p = TrackStore.Policy(minFreeBytes: 2_000, minFreeFraction: 0)
        XCTAssertTrue(s.canFit(bytes: 1_500, freeBytes: 2_500, volumeBytes: 10_000, policy: p, protect: []))
        XCTAssertFalse(s.canFit(bytes: 1_500, freeBytes: 2_500, volumeBytes: 10_000, policy: p, protect: ["auto"]))
    }

    func testRemoveAndClear() throws {
        let s = makeStore()
        try put(s, "a", bytes: 10)
        try put(s, "a", bytes: 5, version: "mp3-320")
        try put(s, "b", bytes: 20, kind: .kept)
        XCTAssertEqual(s.remove(songIds: ["a"]), 15)
        XCTAssertEqual(s.removeAll(kind: .auto), 0)
        XCTAssertTrue(s.contains("b"))
        try Data([1]).write(to: s.partURL(songId: "c", version: "original"))
        XCTAssertEqual(s.removeAll(), 20)
        let left = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0 != "index.json" }
        XCTAssertEqual(left, [])
    }

    func testKeptSurvivesRedownload() throws {
        let s = makeStore()
        try put(s, "a", bytes: 10, kind: .kept)
        try put(s, "a", bytes: 10)
        XCTAssertEqual(s.entry(for: "a")?.kind, .kept)
    }

    func testFileExtensionFromContentType() {
        XCTAssertEqual(TrackStore.fileExtension(contentType: "audio/flac"), "flac")
        XCTAssertEqual(TrackStore.fileExtension(contentType: "audio/mpeg; charset=binary"), "mp3")
        XCTAssertEqual(TrackStore.fileExtension(contentType: "audio/mp4"), "m4a")
        XCTAssertNil(TrackStore.fileExtension(contentType: "audio/ogg"))
        XCTAssertNil(TrackStore.fileExtension(contentType: nil))
    }

    func testSongInfoAndCover() throws {
        let s = makeStore()
        let part = s.partURL(songId: "a", version: "original")
        try Data(repeating: 1, count: 10).write(to: part)
        let meta = TrackStore.SongMeta(title: "Song", artist: "Artist", album: "LP", durationSec: 200)
        try s.commit(songId: "a", version: "original", ext: "mp3", from: part, expectedBytes: 10, meta: meta)
        XCTAssertEqual(s.entry(for: "a")?.meta, meta)
        try Data([9]).write(to: s.artURL(songId: "a"))
        s.setArt(songId: "a")
        XCTAssertEqual(makeStore().entry(for: "a")?.artFile, s.artURL(songId: "a").lastPathComponent)
        // A smaller copy later keeps the info and cover.
        try put(s, "a", bytes: 5, version: "mp3-320")
        XCTAssertEqual(s.allEntries.filter { $0.songId == "a" }.map(\.meta), [meta, meta])
        s.remove(songIds: ["a"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.artURL(songId: "a").path))
    }

    func testOldIndexWithoutInfoStillLoads() throws {
        let s = makeStore()
        try put(s, "a", bytes: 10)
        XCTAssertNil(makeStore().entry(for: "a")?.meta)
        s.setMeta(.init(title: "T", artist: "A"), songId: "a")
        XCTAssertEqual(makeStore().entry(for: "a")?.meta?.title, "T")
    }

    func testKeysAreFileSafe() {
        XCTAssertEqual(TrackStore.key(songId: "a/b:c", version: "mp3-320"), "a_b_c~mp3-320")
    }
}

final class DownloadPlanTests: XCTestCase {
    private let wifi = DownloadPlan.Conditions(network: .wifi, lowPower: false)

    func testCurrentFirstThenThreeAhead() {
        let ids = DownloadPlan.order(current: "c", upcoming: ["1", "2", "3", "4"], stored: { _ in false }, c: wifi)
        XCTAssertEqual(ids, ["c", "1", "2", "3"])
    }

    func testSkipsStoredAndRepeats() {
        let ids = DownloadPlan.order(current: "c", upcoming: ["c", "1", "1"], stored: { $0 == "c" }, c: wifi)
        XCTAssertEqual(ids, ["1"])
    }

    func testDepthByConditions() {
        XCTAssertEqual(DownloadPlan.depth(for: .init(network: .cellular, lowPower: true)), 2)
        XCTAssertEqual(DownloadPlan.depth(for: .init(network: .constrained, lowPower: false)), 1)
        XCTAssertEqual(DownloadPlan.depth(for: .init(network: .offline, lowPower: false)), 0)
    }

    func testVersionByNetwork() {
        XCTAssertEqual(DownloadPlan.version(for: wifi).version, "original")
        let cell = DownloadPlan.version(for: .init(network: .cellular, lowPower: false))
        XCTAssertEqual(cell.version, "mp3-320")
        XCTAssertEqual(cell.query["format"], "mp3")
    }
}
