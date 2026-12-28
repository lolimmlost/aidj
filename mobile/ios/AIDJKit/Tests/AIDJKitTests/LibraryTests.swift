import XCTest
@testable import AIDJKit

final class LibraryTests: XCTestCase {
    private func data(_ s: String) -> Data { Data(s.utf8) }

    /// The newest songs come from Navidrome's own list: an array, with likes that aren't yours.
    func testNavidromesOwnList() throws {
        let songs = try Subsonic.nativeSongs(Data(#"[{"id":"s1","title":"Fresh","artist":"A","album":"[Unknown Album]","albumId":"al","duration":151.4,"starred":true,"bitRate":136,"suffix":"mp3"},{"title":"no id"},{"id":"s2","title":"Newer","starred":false}]"#.utf8))
        XCTAssertEqual(songs.map(\.id), ["s1", "s2"])
        XCTAssertEqual(songs[0].durationSec, 151.4)
        XCTAssertEqual(songs.map(\.starred), [false, false])
        XCTAssertThrowsError(try Subsonic.nativeSongs(Data("<html>".utf8)))
    }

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

    func testRadioSongsFromBothRoutes() {
        let radio = #"{"success":true,"data":{"songs":[{"id":"a","name":"Song A","artist":"X","album":"Al","albumId":"al1","duration":200,"track":1,"url":"/s/a"},{"id":"","name":"bad"}]}}"#
        let songs = Radio.songs(Data(radio.utf8))
        XCTAssertEqual(songs.map(\.id), ["a"])
        XCTAssertEqual(songs[0].title, "Song A")
        XCTAssertEqual(songs[0].albumId, "al1")
        XCTAssertEqual(songs[0].durationSec, 200)
        XCTAssertNil(songs[0].artistId)

        let recs = #"{"recommendations":[{"id":"b","title":"B","name":"ignored","artist":"Y","duration":0,"reason":"x"}],"source":"lastfm"}"#
        let r = Radio.songs(Data(recs.utf8))
        XCTAssertEqual(r.map(\.title), ["B"])
        XCTAssertNil(r[0].durationSec)
        XCTAssertEqual(Radio.songs(Data("nope".utf8)), [])
    }

    func testRefillOnlyWhenNativeMust() {
        XCTAssertTrue(Radio.shouldRefill(enabled: true, upcoming: 1, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertTrue(Radio.shouldRefill(enabled: true, upcoming: 0, online: true, webCanRefill: false, lastAskedAgo: 20))
        XCTAssertFalse(Radio.shouldRefill(enabled: false, upcoming: 0, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldRefill(enabled: true, upcoming: 2, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldRefill(enabled: true, upcoming: 0, online: false, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldRefill(enabled: true, upcoming: 0, online: true, webCanRefill: true, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldRefill(enabled: true, upcoming: 0, online: true, webCanRefill: false, lastAskedAgo: 5))
        // The AI DJ's own threshold: top up with 2 left, not with 3.
        XCTAssertTrue(Radio.shouldRefill(enabled: true, upcoming: 2, at: 2, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldRefill(enabled: true, upcoming: 3, at: 2, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertTrue(Radio.shouldRefill(enabled: true, upcoming: 0, at: 0, online: true, webCanRefill: false, lastAskedAgo: nil))
    }

    func testBrowseLists() throws {
        let artists = #"{"subsonic-response":{"status":"ok","artists":{"index":[{"name":"A","artist":[{"id":"1","name":"ABBA","albumCount":3}]},{"name":"B","artist":[{"id":"2","name":"Bjork"},{"name":"no id"}]}]}}}"#
        XCTAssertEqual(try Subsonic.artistsIndex(data(artists)).map(\.name), ["ABBA", "Bjork"])

        let genres = #"{"subsonic-response":{"status":"ok","genres":{"genre":[{"value":"Jazz","songCount":5,"albumCount":1},{"value":"Rock","songCount":50,"albumCount":4},{"value":"","songCount":9}]}}}"#
        XCTAssertEqual(try Subsonic.genres(data(genres)).map(\.name), ["Rock", "Jazz"])

        let byGenre = #"{"subsonic-response":{"status":"ok","songsByGenre":{"song":[{"id":"s","title":"T","artistId":"ar"}]}}}"#
        XCTAssertEqual(try Subsonic.songsByGenre(data(byGenre)).first?.artistId, "ar")
        let random = #"{"subsonic-response":{"status":"ok","randomSongs":{"song":[{"id":"r","title":"R"}]}}}"#
        XCTAssertEqual(try Subsonic.randomSongs(data(random)).map(\.id), ["r"])

        let albums = #"{"subsonic-response":{"status":"ok","albumList2":{"album":[{"id":"al","name":"N","artist":"X","artistId":"ax"}]}}}"#
        XCTAssertEqual(try Subsonic.albumList(data(albums)).first?.artistId, "ax")
        XCTAssertThrowsError(try Subsonic.ok(data(#"{"subsonic-response":{"status":"failed","error":{"message":"nope"}}}"#)))
    }

    func testAIDJPlaylists() throws {
        let list = #"{"data":{"playlists":[{"id":"p1","name":"Mine","navidromeId":"n1","songCount":2,"actualSongCount":3,"smartPlaylistCriteria":null,"isLikedSongs":false},{"id":"p2","name":"Liked","isLikedSongs":true},{"id":"p3","name":"Smart","smartPlaylistCriteria":{"a":1},"navidromeId":null}]}}"#
        let p = try AIDJPlaylists.list(data(list))
        XCTAssertEqual(p.map(\.id), ["p1", "p2", "p3"])
        XCTAssertEqual(p.map(\.editable), [true, false, false])
        XCTAssertEqual(p[0].songCount, 3)
        XCTAssertEqual(p[0].navidromeId, "n1")
        XCTAssertNil(p[2].navidromeId)

        let one = #"{"data":{"id":"p1","songs":[{"songId":"a","songArtistTitle":"Daft Punk - One More Time - Live","duration":320,"albumId":"al","artistId":"ar","starred":true},{"songId":"b","songArtistTitle":"Untitled"},{"songArtistTitle":"x - y"}]}}"#
        let songs = try AIDJPlaylists.songs(data(one))
        XCTAssertEqual(songs.map(\.id), ["a", "b"])
        XCTAssertEqual(songs[0].artist, "Daft Punk")
        XCTAssertEqual(songs[0].title, "One More Time - Live")
        XCTAssertEqual(songs[0].durationSec, 320)
        XCTAssertTrue(songs[0].starred)
        XCTAssertEqual(songs[1].artist, "")
        XCTAssertEqual(songs[1].title, "Untitled")
        XCTAssertEqual(AIDJPlaylists.splitArtistTitle("Unknown - Song").artist, "")
    }

    func testUnshuffleRestoresOrderAndKeepsNewSongsLast() {
        let original = ["a", "b", "c", "d"]
        let shuffled = ["c", "x", "a", "d"] // b played, x added while shuffled
        XCTAssertEqual(QueueOrder.unshuffle(shuffled, id: { $0 }, original: original), ["a", "c", "d", "x"])
        XCTAssertEqual(QueueOrder.unshuffle(["y", "x"], id: { $0 }, original: []), ["y", "x"])
    }

    func testSleepTimer() {
        let now = Date(timeIntervalSince1970: 1000)
        let t = SleepTimer.at(now.addingTimeInterval(14 * 60 + 10))
        XCTAssertFalse(t.due(now: now))
        XCTAssertTrue(t.due(now: now.addingTimeInterval(15 * 60)))
        XCTAssertEqual(t.label(now: now), "Stops in 15 min")
        XCTAssertEqual(SleepTimer.at(now.addingTimeInterval(20)).label(now: now), "Stops in 1 min")
        XCTAssertFalse(SleepTimer.endOfSong("a").due(now: now))
        XCTAssertEqual(SleepTimer.endOfSong("a").label(now: now), "Stops after this song")
    }

    func testDripEveryFewSongsOnlyWhenTheWebAppCant() {
        XCTAssertTrue(Radio.shouldDrip(enabled: true, played: 3, every: 3, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: true, played: 2, every: 3, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: true, played: 3, every: 3, online: true, webCanRefill: true, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: false, played: 9, every: 3, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: true, played: 9, every: 0, online: true, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: true, played: 3, every: 3, online: false, webCanRefill: false, lastAskedAgo: nil))
        XCTAssertFalse(Radio.shouldDrip(enabled: true, played: 3, every: 3, online: true, webCanRefill: false, lastAskedAgo: 5))
    }

    func testDripGoesAfterYourPlayNextSongs() {
        XCTAssertEqual(Radio.dripIndex(sources: [nil, nil]), 0)
        XCTAssertEqual(Radio.dripIndex(sources: ["next", "next", "queue", nil]), 2)
        XCTAssertEqual(Radio.dripIndex(sources: ["next"]), 1)
        XCTAssertEqual(Radio.dripIndex(sources: []), 0)
    }

    func testTempoTag() throws {
        let one = { (bpm: String) in Data(#"{"subsonic-response":{"status":"ok","song":{"id":"a","title":"A"\#(bpm)}}}"#.utf8) }
        XCTAssertEqual(try Subsonic.oneSong(one(#","bpm":128"#))?.bpm, 128)
        XCTAssertNil(try Subsonic.oneSong(one(#","bpm":0"#))?.bpm) // Navidrome sends 0 for no tag
        XCTAssertNil(try Subsonic.oneSong(one(""))?.bpm)
    }
}
