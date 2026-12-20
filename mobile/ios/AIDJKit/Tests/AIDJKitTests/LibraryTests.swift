import XCTest
@testable import AIDJKit

final class LibraryTests: XCTestCase {
    private func data(_ s: String) -> Data { Data(s.utf8) }

    func testStarredSongsAreLiked() throws {
        let songs = try Subsonic.starredSongs(data("""
        {"subsonic-response":{"status":"ok","starred2":{"song":[
          {"id":"s1","title":"Creep","artist":"Radiohead","album":"Pablo Honey","albumId":"al1","duration":235,"track":2},
          {"id":"s2","title":"No artist"},
          {"title":"no id"}
        ]}}}
        """))
        XCTAssertEqual(songs.map(\.id), ["s1", "s2"])
        XCTAssertEqual(songs[0], LibrarySong(id: "s1", title: "Creep", artist: "Radiohead", album: "Pablo Honey",
                                             albumId: "al1", durationSec: 235, starred: true, track: 2))
        XCTAssertTrue(songs[1].starred)
        XCTAssertEqual(songs[1].artist, "")
    }

    func testServerErrorIsThrown() {
        XCTAssertThrowsError(try Subsonic.playlists(data("""
        {"subsonic-response":{"status":"failed","error":{"code":40,"message":"Wrong username or password"}}}
        """))) { XCTAssertEqual($0 as? SubsonicError, .failed("Wrong username or password")) }
        XCTAssertThrowsError(try Subsonic.playlists(data("<html>"))) { XCTAssertEqual($0 as? SubsonicError, .notJSON) }
    }

    func testPlaylistsAndTheirSongs() throws {
        let lists = try Subsonic.playlists(data("""
        {"subsonic-response":{"status":"ok","playlists":{"playlist":[{"id":"p1","name":"Gym","songCount":12,"duration":2400}]}}}
        """))
        XCTAssertEqual(lists, [LibraryPlaylist(id: "p1", name: "Gym", songCount: 12, durationSec: 2400)])
        let songs = try Subsonic.playlistSongs(data("""
        {"subsonic-response":{"status":"ok","playlist":{"id":"p1","entry":[
          {"id":"a","title":"A","starred":"2026-01-01T00:00:00Z"},{"id":"b","title":"B"}]}}}
        """))
        XCTAssertEqual(songs.map(\.id), ["a", "b"])
        XCTAssertEqual(songs.map(\.starred), [true, false])
    }

    func testEmptyListsAreEmpty() throws {
        XCTAssertEqual(try Subsonic.playlists(data(#"{"subsonic-response":{"status":"ok","playlists":{}}}"#)), [])
        XCTAssertEqual(try Subsonic.starredSongs(data(#"{"subsonic-response":{"status":"ok","starred2":{}}}"#)), [])
    }

    func testAlbumsArtistsAndSearch() throws {
        let albums = try Subsonic.albumList(data("""
        {"subsonic-response":{"status":"ok","albumList2":{"album":[{"id":"al1","name":"Her","artist":"Arcade Fire","songCount":13,"year":2013}]}}}
        """))
        XCTAssertEqual(albums, [LibraryAlbum(id: "al1", name: "Her", artist: "Arcade Fire", songCount: 13, year: 2013)])
        let r = try Subsonic.search(data("""
        {"subsonic-response":{"status":"ok","searchResult3":{
          "artist":[{"id":"ar1","name":"Sade","albumCount":6}],
          "album":[{"id":"al2","name":"Love Deluxe","artist":"Sade"}],
          "song":[{"id":"s9","title":"Kiss of Life","artist":"Sade","duration":"352"}]}}}
        """))
        XCTAssertEqual(r.artists, [LibraryArtist(id: "ar1", name: "Sade", albumCount: 6)])
        XCTAssertEqual(r.albums.map(\.name), ["Love Deluxe"])
        XCTAssertEqual(r.songs.first?.durationSec, 352)
        XCTAssertTrue(try Subsonic.search(data(#"{"subsonic-response":{"status":"ok","searchResult3":{}}}"#)).isEmpty)
    }

    func testPlayRule() {
        XCTAssertFalse(PlayRule.counts(positionSec: 0, durationSec: 200))
        XCTAssertFalse(PlayRule.counts(positionSec: 99, durationSec: 200))
        XCTAssertTrue(PlayRule.counts(positionSec: 100, durationSec: 200))
        XCTAssertTrue(PlayRule.counts(positionSec: 240, durationSec: 900)) // 4 minutes of a long mix
        XCTAssertFalse(PlayRule.counts(positionSec: 60, durationSec: 0))   // unknown length, short listen
        XCTAssertTrue(PlayRule.counts(positionSec: 60, durationSec: 100, thresholdPercent: 60))
    }

    func testOutboxKeepsOnlyTheLastLikePerSong() {
        let box = Outbox(file: nil)
        box.add(.star(songId: "a"))
        box.add(.scrobble(songId: "a", at: Date(timeIntervalSince1970: 1)))
        box.add(.unstar(songId: "a"))
        box.add(.star(songId: "b"))
        XCTAssertEqual(box.items.map(\.action), [
            .scrobble(songId: "a", at: Date(timeIntervalSince1970: 1)), .unstar(songId: "a"), .star(songId: "b"),
        ])
    }

    func testOutboxSurvivesARestartAndDropsRepeatedFailures() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let box = Outbox(file: file)
        box.add(.scrobble(songId: "a", at: Date(timeIntervalSince1970: 5)))
        box.add(.star(songId: "b"))
        let again = Outbox(file: file)
        XCTAssertEqual(again.items, box.items)
        again.add(.star(songId: "c"))
        XCTAssertEqual(again.items.last?.seq, 3) // numbering continues
        let first = again.items[0].seq
        again.failed(seqs: [first], maxAttempts: 2)
        XCTAssertEqual(again.items.first?.attempts, 1)
        again.failed(seqs: [first], maxAttempts: 2)
        XCTAssertFalse(again.items.contains { $0.seq == first })
        again.remove(seqs: Set(again.items.map(\.seq)))
        XCTAssertTrue(Outbox(file: file).items.isEmpty)
    }

    func testOutboxCap() {
        let box = Outbox(file: nil, cap: 3)
        for i in 0..<5 { box.add(.scrobble(songId: "s\(i)", at: Date())) }
        XCTAssertEqual(box.items.map(\.action.songId), ["s2", "s3", "s4"])
    }

    func testSongDetailsAndFormat() throws {
        let s = try Subsonic.oneSong(data("""
        {"subsonic-response":{"status":"ok","song":{"id":"s1","title":"Her","artist":"Arcade Fire","album":"Her",
          "year":2013,"genre":"Soundtrack","playCount":7,"suffix":"flac","bitRate":1411}}}
        """))
        XCTAssertEqual(s?.subtitle, "Arcade Fire · Her · 2013")
        XCTAssertEqual(s?.format, "FLAC · 1411 kbps")
        XCTAssertEqual(s?.genre, "Soundtrack")
        XCTAssertEqual(s?.playCount, 7)
        XCTAssertEqual(LibrarySong(id: "x", title: "T").subtitle, "")
        XCTAssertNil(LibrarySong(id: "x", title: "T").format)
    }

    func testLyricsAndCurrentLine() throws {
        let l = try Lyrics.parse(data("""
        {"lyrics":"a\\nb","syncedLyrics":[{"time":12.5,"text":"second"},{"time":3,"text":"first"},{"time":20,"text":"third"}],"source":"lrclib"}
        """))
        XCTAssertEqual(l.synced.map(\.text), ["first", "second", "third"])
        XCTAssertNil(l.lineIndex(at: 1))
        XCTAssertEqual(l.lineIndex(at: 3), 0)
        XCTAssertEqual(l.lineIndex(at: 12.4), 0)
        XCTAssertEqual(l.lineIndex(at: 12.5), 1)
        XCTAssertEqual(l.lineIndex(at: 999), 2)
        XCTAssertTrue(try Lyrics.parse(data(#"{"lyrics":null,"syncedLyrics":null,"source":"none"}"#)).isEmpty)
        XCTAssertFalse(try Lyrics.parse(data(#"{"lyrics":null,"syncedLyrics":null,"instrumental":true}"#)).isEmpty)
        let round = try JSONDecoder().decode(Lyrics.self, from: JSONEncoder().encode(l))
        XCTAssertEqual(round, l) // stored on the phone for offline
    }

    func testHistoryPage() throws {
        let page = try History.parse(data("""
        {"history":[
          {"id":"h1","songId":"s1","title":"Creep","artist":"Radiohead","album":"Pablo Honey","playedAt":"2026-12-20T12:00:00.000Z","skipDetected":false},
          {"id":"h2","songId":"s2","title":"Skip me","artist":"X","playedAt":"2026-12-20T11:00:00Z","skipDetected":true},
          {"id":"h3","title":"no song id","playedAt":"2026-12-20T11:00:00Z"}
        ],"hasMore":true,"nextCursor":"2026-12-20T11:00:00.000Z"}
        """))
        XCTAssertEqual(page.entries.map(\.id), ["h1", "h2"])
        XCTAssertEqual(page.entries[0].song.album, "Pablo Honey")
        XCTAssertTrue(page.entries[1].skipped)
        XCTAssertEqual(page.next, "2026-12-20T11:00:00.000Z")
        XCTAssertNil(try History.parse(data(#"{"history":[],"hasMore":false,"nextCursor":null}"#)).next)
    }

    func testOutboxKeepsHistoryRecords() {
        let box = Outbox(file: nil)
        box.add(.history(songId: "a", title: "T", artist: "A", album: nil, durationSec: 200, playedSec: 150, at: Date(timeIntervalSince1970: 9)))
        box.add(.star(songId: "a"))
        box.add(.star(songId: "a"))
        XCTAssertEqual(box.items.count, 2) // a play record is never replaced by a like
    }
}
