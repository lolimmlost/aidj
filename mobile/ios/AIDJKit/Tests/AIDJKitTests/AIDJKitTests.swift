import XCTest
@testable import AIDJKit

final class BeatGridTests: XCTestCase {
    private func fixtureGrid() throws -> BeatGrid {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "grid", withExtension: "json", subdirectory: "Fixtures"))
        let o = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        return try XCTUnwrap(AIDJClient.parseGrid(o))
    }

    func testParsesARealGridFile() throws {
        let g = try fixtureGrid()
        XCTAssertEqual(g.bpm, 97, accuracy: 0.01)
        XCTAssertEqual(g.nBars, 152)
        XCTAssertEqual(g.drop, 15)
        XCTAssertNotNil(g.energy)
    }

    func testAutoCuesAreStartDropAndMixOut() throws {
        let g = try fixtureGrid()
        XCTAssertEqual(g.autoCues.map(\.label), ["Start", "Drop", "Mix out"])
        XCTAssertEqual(g.autoCues[1].sec, g.barTime(15), accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(g.mixOutCue), g.barTime(147 - 16), accuracy: 1e-9)
    }

    func testSnapAndNextBar() {
        let g = BeatGrid(bpm: 120, bar0: 1, barLen: 2) // beat = 0.5 s
        XCTAssertEqual(g.snapToBeat(1.74), 1.5)
        XCTAssertEqual(g.snapToBeat(1.76), 2.0)
        XCTAssertEqual(g.nextBar(after: 3.0), 3.0)
        XCTAssertEqual(g.nextBar(after: 3.01), 5.0)
        XCTAssertEqual(g.snapToBeat(0.1), 0, "never before 0")
    }

    func testNoGridWithoutTempo() {
        XCTAssertNil(BeatGrid(analysis: ["bpm": 0, "bar0": 0, "barLen": 2]))
        XCTAssertNil(AIDJClient.parseGrid(["data": NSNull()]))
    }
}

final class MixMathTests: XCTestCase {
    func testSyncRatioAllowsHalfAndDoubleTime() throws {
        XCTAssertEqual(try XCTUnwrap(MixMath.syncRatio(from: 120, to: 126)), 1.05, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(MixMath.syncRatio(from: 70, to: 140)), 1.0, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(MixMath.syncRatio(from: 174, to: 86)), 172.0 / 174.0, accuracy: 1e-9)
        XCTAssertNil(MixMath.syncRatio(from: 100, to: 125), "25% is too far")
        XCTAssertNil(MixMath.syncRatio(from: 0, to: 120))
    }

    func testCrossfaderIsEqualPower() {
        let mid = MixMath.crossfaderGains(0.5)
        XCTAssertEqual(mid.a * mid.a + mid.b * mid.b, 1, accuracy: 1e-9)
        XCTAssertEqual(MixMath.crossfaderGains(0).a, 1, accuracy: 1e-9)
        XCTAssertEqual(MixMath.crossfaderGains(1).b, 1, accuracy: 1e-9)
    }

    func testMixFrameSwapsBassInTheMiddle() {
        let start = MixMath.mixFrame(0), early = MixMath.mixFrame(0.4), late = MixMath.mixFrame(0.6), end = MixMath.mixFrame(1)
        XCTAssertEqual(start.travel, 0)
        XCTAssertEqual(start.incomingLowKill, 1)
        XCTAssertEqual(early.incomingLowKill, 1)
        XCTAssertEqual(early.outgoingFilter, 0)
        XCTAssertEqual(late.incomingLowKill, 0)
        XCTAssertEqual(late.outgoingLowKill, 1)
        XCTAssertEqual(end.travel, 1)
        XCTAssertEqual(end.outgoingFilter, 0.75, accuracy: 1e-9)
    }

    func testRankNextPrefersTempoAndSkipsPlayed() {
        let ref = AIDJSong(id: "r", title: "Ref", artist: "X")
        let close = AIDJSong(id: "c", title: "Close", artist: "Y")
        let far = AIDJSong(id: "f", title: "Far", artist: "Z")
        let played = AIDJSong(id: "p", title: "Played", artist: "W")
        let sameArtist = AIDJSong(id: "s", title: "Same", artist: "X")
        let grids = [
            "c": BeatGrid(bpm: 124, bar0: 0, barLen: 2),
            "f": BeatGrid(bpm: 100, bar0: 0, barLen: 2),
            "p": BeatGrid(bpm: 124, bar0: 0, barLen: 2),
            "s": BeatGrid(bpm: 124, bar0: 0, barLen: 2),
        ]
        let picks = MixMath.rankNext([far, played, sameArtist, close], ref: .init(song: ref, bpm: 124, energy: nil),
                                     grids: grids, played: ["p"], exclude: ["r"])
        XCTAssertEqual(picks.map(\.id), ["c", "s", "f", "p"])
        XCTAssertTrue(picks[0].why.contains("tempo match"))
    }
}

final class ClientParsingTests: XCTestCase {
    func testParsesPlaylistsAndSongs() throws {
        let body = try AIDJClient.subsonicBody([
            "subsonic-response": [
                "status": "ok",
                "playlists": ["playlist": [["id": "p1", "name": "Boo", "songCount": 12]]],
            ],
        ], method: "getPlaylists")
        XCTAssertEqual(AIDJClient.parsePlaylists(body), [AIDJPlaylist(id: "p1", name: "Boo", count: 12)])

        let songs = AIDJClient.parsePlaylist([
            "playlist": ["entry": [
                ["id": "s1", "title": "T", "artist": "A", "albumId": "al", "duration": 201, "suffix": "FLAC", "bpm": 0],
                ["title": "no id"],
            ]],
        ])
        XCTAssertEqual(songs.count, 1)
        XCTAssertEqual(songs[0].suffix, "flac")
        XCTAssertEqual(songs[0].duration, 201)
        XCTAssertNil(songs[0].bpmTag, "bpm 0 means unknown")
    }

    func testSubsonicFailureThrowsItsMessage() {
        XCTAssertThrowsError(try AIDJClient.subsonicBody([
            "subsonic-response": ["status": "failed", "error": ["code": 70, "message": "Playlist not found"]],
        ], method: "getPlaylist")) { e in
            XCTAssertEqual(e as? AIDJClientError, .server("Playlist not found"))
        }
    }

    func testURLsEscapeIds() {
        let c = AIDJClient(origin: URL(string: "https://example.test")!)
        XCTAssertEqual(c.streamURL("a b/c").absoluteString, "https://example.test/api/navidrome/stream/a%20b%2Fc")
        XCTAssertEqual(c.coverArtURL("al&1", size: 300).absoluteString,
                       "https://example.test/api/navidrome/rest/getCoverArt?id=al%261&size=300")
    }

    func testCookieGoesOnEveryRequest() {
        let c = AIDJClient(origin: URL(string: "https://example.test")!, cookieHeader: "s=1")
        XCTAssertEqual(c.request("/api/x").value(forHTTPHeaderField: "Cookie"), "s=1")
    }
}
