import XCTest
@testable import AIDJKit

/// Plays and likes that wait for the server: whose they are, what counts against them, and that a
/// play is sent once, with the time it began.
final class OutboxTests: XCTestCase {
    private var file: URL!
    private let ok = Outbox.Answer.saved(scrobbled: true)
    private let t0 = Date(timeIntervalSince1970: 1_766_000_000)

    override func setUp() {
        file = FileManager.default.temporaryDirectory.appendingPathComponent("outbox-\(UUID().uuidString).json")
    }

    override func tearDown() {
        for f in [file!, file.appendingPathExtension("state"), file.appendingPathExtension("unreadable")] { try? FileManager.default.removeItem(at: f) }
    }

    /// An outbox with `account` signed in; `nil` leaves it unknown.
    private func open(_ account: String? = nil, cap: Int = 1000) -> Outbox {
        let b = Outbox(file: file, cap: cap)
        if let account { b.account = account }
        return b
    }

    private func listen(_ id: String, at pos: Double, of dur: Double = 200, counts: Bool? = nil, skipped: Bool = false,
                        source: String? = nil) -> Outbox.Listen {
        .init(songId: id, title: "T \(id)", artist: "A \(id)", album: "Al", positionSec: pos, durationSec: dur,
              counts: counts ?? PlayRule.counts(positionSec: pos, durationSec: dur), skipped: skipped, genre: "Jazz", source: source)
    }

    /// One round; `server` answers each request. Returns what was asked, as "route id".
    @discardableResult
    private func round(_ b: Outbox, _ server: (Outbox.Request) -> Outbox.Answer) -> [String] {
        var asked: [String] = []
        b.startSending()
        while let r = b.next() {
            asked.append("\(r.path.split(separator: "/").last!) \(r.songId)")
            b.answered(r, server(r))
            XCTAssertLessThan(asked.count, 5000, "a round must end")
        }
        return asked
    }

    private func json(_ s: String) -> Data { Data(s.utf8) }
    private func ids(_ b: Outbox) -> [String] { b.items.map(\.action.songId) }

    /// The app writes off its main thread: nothing may go past `write`, and what it got last is all there is.
    func testEverythingIsWrittenThroughWrite() throws {
        let b = Outbox(file: file)
        var disk: [URL: Data] = [:], writes = 0
        b.write = { disk[$1] = $0; writes += 1 }
        let steps: [(String, () -> Void)] = [
            ("signing in", { b.account = "ann" }),
            ("a like", { b.add(.star(songId: "s1")) }),
            ("a play that counts", { b.playing(self.listen("s2", at: 120), now: self.t0) }),
            ("its end", { b.played(self.listen("s2", at: 200), now: self.t0) }),
            ("another, left", { b.playing(self.listen("s3", at: 120), now: self.t0); b.playOver() }),
            ("one that moved to another device", { b.playing(self.listen("s4", at: 120), now: self.t0); b.playMoved() }),
            ("a failed send", { b.failed(seqs: [b.items[0].seq]) }),
            ("a sent one", { b.remove(seqs: [b.items[0].seq]) }),
        ]
        for (name, step) in steps {
            let before = writes
            step()
            XCTAssertGreaterThan(writes, before, name)
            XCTAssertFalse(FileManager.default.fileExists(atPath: file.path), name)
            // The app is closed here, with all of it written.
            for (url, data) in disk { try data.write(to: url) }
            let again = Outbox(file: file)
            XCTAssertEqual(again.items, b.items, name)
            again.add(.star(songId: "whose"))
            XCTAssertEqual(again.items.last?.account, "ann", name)
            for url in [file!, file.appendingPathExtension("state")] { try? FileManager.default.removeItem(at: url) }
        }
        XCTAssertEqual(ids(b), ["s2", "s3"])
    }

    // MARK: Whose

    func testWhatOneMadeIsNeverSentAsAnother() {
        let b = open("ann")
        b.add(.star(songId: "s1"))
        b.played(listen("s2", at: 190), now: t0)
        b.account = "ben" // before it could be sent
        b.add(.star(songId: "s3"))
        XCTAssertEqual(round(b) { _ in ok }, ["star s3"])
        XCTAssertEqual(ids(b), ["s1", "s2"], "Ann's stay")
        // Also after a restart, until she is back.
        let again = open("ben")
        XCTAssertEqual(round(again) { _ in ok }, [])
        again.account = "ann"
        XCTAssertEqual(round(again) { _ in ok }, ["star s1", "record s2"])
        XCTAssertTrue(open().items.isEmpty)
    }

    /// The cookie of a round is read when it begins: Ben's things must not go out with Ann's.
    func testSomeoneElseSigningInEndsTheRound() {
        let b = open("ben")
        b.add(.star(songId: "b1"))
        b.account = "ann"
        for i in 1...3 { b.add(.star(songId: "a\(i)")) }
        XCTAssertEqual(round(b) { _ in b.account = "ben"; return ok }, ["star a1"])
        XCTAssertEqual(ids(b), ["b1", "a2", "a3"])
        XCTAssertEqual(round(b) { _ in ok }, ["star b1"])
        XCTAssertEqual(round(b) { _ in b.account = nil; return ok }, [])
    }

    func testTheLastLikeCountsPerAccount() {
        let b = open("ann")
        b.add(.star(songId: "x"))
        b.account = "ben"
        b.add(.star(songId: "x"))
        b.add(.unstar(songId: "x"))
        XCTAssertEqual(b.items.map(\.account), ["ann", "ben"])
        XCTAssertEqual(b.items.map(\.action), [.star(songId: "x"), .unstar(songId: "x")], "Ben's unlike leaves Ann's like alone")
    }

    /// The web page saves likes when it is there. They are kept here all the same until it has.
    func testLikesTheWebPageIsSaving() {
        var b = open("ann")
        let x = b.add(.star(songId: "x")), y = b.add(.unstar(songId: "y"))
        XCTAssertEqual(b.waitingLike("x"), true)
        XCTAssertEqual(b.waitingLike("y"), false)
        XCTAssertNil(b.waitingLike("z"))
        b.startSending(leaving: [x, y])
        XCTAssertNil(b.next())
        b.remove(seqs: [x]) // the page has saved it
        XCTAssertNil(b.waitingLike("x"))
        b = open("ann") // and then the app was killed
        XCTAssertEqual(round(b) { _ in ok }, ["unstar y"])
        b.add(.star(songId: "x"))
        b.account = "ben"
        XCTAssertNil(b.waitingLike("x"), "Ann's")
    }

    func testNothingIsSentWhileTheAccountIsUnknown() {
        let b = open()
        b.add(.star(songId: "s1"))
        XCTAssertEqual(round(b) { _ in ok }, [])
        XCTAssertNil(b.items[0].account)
        b.account = ""
        XCTAssertNil(b.account, "an empty id is no account")
        XCTAssertEqual(round(b) { _ in ok }, [])
        b.account = "ann"
        XCTAssertEqual(b.items[0].account, "ann", "the first account known gets it")
        XCTAssertEqual(round(b) { _ in ok }, ["star s1"])
    }

    func testSignedOutItBelongsToTheOneSignedInLast() {
        open("ann").account = nil
        let b = open() // the session ran out, the app was started again
        b.played(listen("s1", at: 190), now: t0)
        XCTAssertEqual(b.items[0].account, "ann")
        XCTAssertEqual(round(b) { _ in ok }, [])
        b.account = "ben"
        XCTAssertEqual(round(b) { _ in ok }, [], "whoever signs in next doesn't get Ann's play")
        b.account = "ann"
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])
    }

    // MARK: Files

    /// As the app wrote it before items had an account (Dec 20, 2026).
    private let oldFile = """
    [{"seq":4,"action":{"scrobble":{"songId":"a","at":787700000.25}},"attempts":0},
     {"seq":5,"action":{"history":{"songId":"a","title":"T","artist":"","durationSec":200,"playedSec":150.5,"at":787700000.25}},"attempts":3},
     {"seq":6,"action":{"star":{"songId":"b"}},"attempts":0},{"seq":7,"action":{"unstar":{"songId":"c"}},"attempts":9}]
    """

    func testAFileFromBeforeLoadsAndGoesToTheFirstAccountKnown() throws {
        try json(oldFile).write(to: file)
        let b = open()
        XCTAssertEqual(b.items.count, 4)
        XCTAssertEqual(b.items.map(\.attempts), [0, 3, 0, 9])
        XCTAssertEqual(b.items[1].action, .history(songId: "a", title: "T", artist: "", album: nil, durationSec: 200, playedSec: 150.5,
                                                   at: Date(timeIntervalSinceReferenceDate: 787700000.25)))
        XCTAssertEqual(round(b) { _ in ok }, [], "nobody known yet")
        b.account = "ann"
        XCTAssertEqual(Set(b.items.map(\.account)), ["ann"])
        b.account = "ben"
        XCTAssertEqual(Set(open().items.map(\.account)), ["ann"], "the next one doesn't take them")
        b.account = "ann"
        XCTAssertEqual(round(b) { _ in ok }, ["scrobble a", "record a", "star b", "unstar c"])
        b.add(.star(songId: "d"))
        XCTAssertEqual(b.items.last?.seq, 8, "numbering goes on")
    }

    func testAnOldLikeGivesWayToANewerOne() throws {
        try json(#"[{"seq":1,"action":{"star":{"songId":"b"}},"attempts":0}]"#).write(to: file)
        try json(#"{"owner":"ann"}"#).write(to: file.appendingPathExtension("state"))
        let b = open()
        b.add(.unstar(songId: "b"))
        XCTAssertEqual(b.items.count, 2)
        b.account = "ann"
        XCTAssertEqual(b.items.map(\.action), [.unstar(songId: "b")])
    }

    /// An app from before accounts reads what this one writes: it knows only these three keys.
    func testAnOlderAppCanReadTheFile() throws {
        struct Old: Decodable { let seq: Int; let action: Outbox.Action; let attempts: Int }
        let b = open("ann")
        b.played(listen("s1", at: 190), now: t0)
        b.add(.star(songId: "s2"))
        let old = try JSONDecoder().decode([Old].self, from: Data(contentsOf: file))
        XCTAssertEqual(old.map(\.action.songId), ["s1", "s2"])
    }

    func testWhatANewerAppAddedIsKeptForIt() throws {
        try json("""
        [{"seq":1,"action":{"star":{"songId":"a"}},"attempts":0,"account":"ann","color":"red"},
         {"seq":2,"action":{"rate":{"songId":"b","stars":5}},"attempts":0,"account":"ann"}, 17, null, "x", [1],
         {"seq":9,"action":{"shelf":{}},"extra":{"n":1.5,"yes":true}}]
        """).write(to: file)
        let b = open("ann")
        XCTAssertEqual(ids(b), ["a"])
        b.add(.star(songId: "c"))
        XCTAssertEqual(b.items.last?.seq, 10, "not a number the newer app uses")
        XCTAssertEqual(round(b) { _ in ok }, ["star a", "star c"])
        let left = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [Any])
        XCTAssertEqual(left.count, 6)
        XCTAssertEqual((left[0] as? [String: Any])?["action"] as? NSDictionary, ["rate": ["songId": "b", "stars": 5]])
        XCTAssertEqual((left[5] as? [String: Any])?["extra"] as? NSDictionary, ["n": 1.5, "yes": true])
    }

    func testAFileItCantReadIsPutAside() throws {
        for bad in ["{\"version\":3,\"queue\":[]}", "[{\"seq\":1,", "", "\u{0}\u{1}", "null"] {
            try json(bad).write(to: file)
            let b = open("ann")
            XCTAssertTrue(b.items.isEmpty)
            XCTAssertEqual(try Data(contentsOf: file.appendingPathExtension("unreadable")), json(bad))
            b.add(.star(songId: "a"))
            XCTAssertEqual(ids(open()), ["a"], bad)
        }
    }

    // MARK: What counts against an item

    func testSignedOutCountsAgainstNothing() {
        let b = open("ann")
        b.add(.star(songId: "s1"))
        b.played(listen("s2", at: 190), now: t0)
        for _ in 0..<30 { round(b) { _ in .signedOut } }
        XCTAssertEqual(open().items.map(\.attempts), [0, 0])
        XCTAssertEqual(round(b) { _ in ok }, ["star s1", "record s2"])
    }

    func testNoConnectionEndsTheRoundAndCountsNothing() {
        let b = open("ann")
        for i in 1...5 { b.add(.star(songId: "s\(i)")) }
        for a in [Outbox.Answer.noSignal, .lost] {
            for _ in 0..<30 { XCTAssertEqual(round(b) { _ in a }, ["star s1"]) }
        }
        XCTAssertEqual(open().items.map(\.attempts), [0, 0, 0, 0, 0])
    }

    func testAServerThatIsDownCountsAgainstNothing() {
        let b = open("ann")
        b.add(.star(songId: "s1"))
        b.add(.star(songId: "s2"))
        b.played(listen("s3", at: 190), now: t0)
        XCTAssertEqual(round(b) { _ in .trouble("HTTP 502") }, ["star s1", "record s3"], "one of each kind, not a thousand")
        for _ in 0..<30 { round(b) { _ in .trouble("HTTP 502") } }
        XCTAssertEqual(open().items.map(\.attempts), [0, 0, 0])
        XCTAssertEqual(Set(round(b) { _ in ok }), ["star s1", "star s2", "record s3"])
    }

    func testOneItemTheServerChokesOnDoesntHoldUpTheOthersAndIsGivenUp() {
        let b = open("ann")
        b.played(listen("bad", at: 190), now: t0)
        b.played(listen("s1", at: 190), now: t0.addingTimeInterval(200))
        let server = { (r: Outbox.Request) -> Outbox.Answer in r.songId == "bad" ? .trouble("HTTP 500") : self.ok }
        XCTAssertEqual(round(b, server), ["record bad"])
        XCTAssertEqual(round(b, server), ["record s1", "record bad"], "the others first now")
        XCTAssertEqual(b.items.map(\.attempts), [1], "the server took another one: it is the item")
        var rounds = 1
        while !b.items.isEmpty, rounds < 100 {
            b.played(listen("n\(rounds)", at: 190), now: t0.addingTimeInterval(Double(rounds) * 500))
            round(b, server)
            rounds += 1
        }
        XCTAssertTrue(b.items.isEmpty, "\(b.items.map(\.attempts))")
        XCTAssertGreaterThanOrEqual(rounds, 10)
    }

    func testAnItemTheServerRefusesIsGivenUpAfterTenTries() {
        let b = open("ann")
        b.add(.star(songId: "gone"))
        b.add(.star(songId: "s1"))
        let server = { (r: Outbox.Request) -> Outbox.Answer in r.songId == "gone" ? .refused("Song not found") : self.ok }
        XCTAssertEqual(round(b, server), ["star gone", "star s1"])
        for _ in 0..<8 { round(b, server) }
        XCTAssertEqual(b.items.map(\.attempts), [9])
        b.startSending()
        let r = b.next()!
        XCTAssertEqual(b.answered(r, .refused("Song not found")), "star gone: Song not found, given up")
        XCTAssertTrue(open().items.isEmpty)
    }

    func testALikeTakenBackWhileItWasOnItsWay() {
        let b = open("ann")
        b.add(.star(songId: "s1"))
        let asked = round(b) { r in
            if r.path.hasSuffix("/star") { b.add(.unstar(songId: "s1")) }
            return ok
        }
        XCTAssertEqual(asked, ["star s1", "unstar s1"])
        XCTAssertTrue(b.items.isEmpty)
    }

    // MARK: Plays

    func testAPlayIsKeptFromTheMomentItCountsAndSentOnceItIsOver() {
        let b = open("ann")
        b.playing(listen("s1", at: 99), now: t0)
        XCTAssertTrue(b.items.isEmpty)
        b.playing(listen("s1", at: 100), now: t0)
        XCTAssertEqual(ids(open()), ["s1"], "on disk at once")
        b.playing(listen("s1", at: 101), now: t0.addingTimeInterval(1))
        XCTAssertEqual(b.items.count, 1)
        XCTAssertEqual(round(b) { _ in ok }, [], "still playing")
        // Paused for ten minutes at 150 s, then heard to the end.
        b.played(listen("s1", at: 200), now: t0.addingTimeInterval(700))
        XCTAssertEqual(b.items.count, 1)
        guard case let .history(_, _, _, _, _, played, at) = b.items[0].action else { return XCTFail() }
        XCTAssertEqual(played, 200)
        XCTAssertEqual(at, t0.addingTimeInterval(-100), "its start stays where it was: the server knows it by that")
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])
    }

    func testAPlayCountsAlsoWhenTheAppIsKilledOrAnotherSongIsPicked() {
        var b = open("ann")
        b.playing(listen("s1", at: 120), now: t0)
        b = open("ann") // killed
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])

        b.playing(listen("s2", at: 120), now: t0)
        b.playing(listen("s2", at: 160), now: t0.addingTimeInterval(40))
        b.playOver() // another list was started
        b.playing(listen("s3", at: 1), now: t0.addingTimeInterval(41))
        XCTAssertEqual(ids(b), ["s2"])
        guard case let .history(_, _, _, _, _, played, _) = open().items[0].action else { return XCTFail() }
        XCTAssertEqual(played, 160, "as far as it was heard")
        XCTAssertEqual(round(b) { _ in ok }, ["record s2"])
    }

    func testASongThatMovesToAnotherDeviceIsCountedThere() {
        let b = open("ann")
        b.played(listen("s0", at: 190), now: t0)
        b.playing(listen("s1", at: 120), now: t0.addingTimeInterval(200))
        b.playMoved()
        XCTAssertEqual(ids(open()), ["s0"])
        b.playMoved() // nothing going on: what is over stays
        XCTAssertEqual(ids(b), ["s0"])
        // Played here again from its start, it is this phone's.
        b.playing(listen("s1", at: 100), now: t0.addingTimeInterval(900))
        XCTAssertEqual(ids(b), ["s0", "s1"])
    }

    /// The start is written in two files: it must come back the same from both.
    func testAPlayIsFoundAgainAfterARestartWhateverItsTime() {
        for i in 0..<60 {
            let now = t0.addingTimeInterval(Double(i) * 86_413.777_333_1)
            open("ann").playing(listen("s\(i)", at: 100 + Double(i) / 3), now: now)
            let b = open("ann")
            b.playing(listen("s\(i)", at: 150), now: now.addingTimeInterval(4000))
            XCTAssertEqual(b.items.count, i + 1)
        }
    }

    /// iOS often kills a paused app: the song then goes on where it was.
    func testASongLeftAndTakenUpAgainIsOnePlay() {
        var b = open("ann")
        b.playing(listen("s1", at: 160), now: t0)
        b = open("ann") // killed, and what was kept is sent at the next start
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])
        let later = t0.addingTimeInterval(3600)
        b.playing(listen("s1", at: 161), now: later)
        XCTAssertEqual(round(b) { _ in ok }, [], "going on")
        b.played(listen("s1", at: 200), now: later.addingTimeInterval(39))
        XCTAssertEqual(b.items.count, 1)
        XCTAssertEqual(Outbox.Request(b.items[0]).body?["playedAt"] as? Int64, 1_765_999_840_000, "the same start: the server has it")

        // From its start again it is a new one, also right after a restart.
        b = open("ann")
        for sec in [1.0, 50, 99, 100, 101] { b.playing(listen("s1", at: sec), now: later.addingTimeInterval(1000 + sec)) }
        XCTAssertEqual(b.items.count, 2)
        b = open("ann")
        b.playing(listen("s1", at: 2), now: later.addingTimeInterval(3000))
        b.playing(listen("s1", at: 100), now: later.addingTimeInterval(3098))
        XCTAssertEqual(b.items.count, 3)
    }

    /// The tick of the 1 s timer that still sees the song that has just ended or been skipped.
    func testALateTickDoesntCountTheSongAgain() {
        let b = open("ann")
        b.playing(listen("s1", at: 150), now: t0)
        b.played(listen("s1", at: 150, skipped: true), now: t0)
        b.playing(listen("s1", at: 151), now: t0.addingTimeInterval(1))
        XCTAssertEqual(b.items.count, 1)
        XCTAssertEqual(b.items[0].details?.skipped, true)
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])
        b.playing(listen("s1", at: 152), now: t0.addingTimeInterval(2))
        XCTAssertTrue(b.items.isEmpty)
    }

    func testGoingBackInASongIsStillOnePlay() {
        let b = open("ann")
        b.playing(listen("s1", at: 150), now: t0)
        for sec in 0...120 { b.playing(listen("s1", at: Double(sec)), now: t0.addingTimeInterval(Double(sec))) }
        b.played(listen("s1", at: 200), now: t0.addingTimeInterval(200))
        XCTAssertEqual(b.items.count, 1)
        XCTAssertEqual(b.items[0].details?.counts, true)
    }

    func testAnotherSongCountingEndsTheOneBefore() {
        let b = open("ann")
        b.playing(listen("s1", at: 120), now: t0)
        b.playing(listen("s2", at: 120), now: t0.addingTimeInterval(300))
        XCTAssertEqual(round(b) { _ in ok }, ["record s1"])
        XCTAssertEqual(ids(b), ["s2"])
    }

    func testRepeatingASongMakesAPlayEachTime() {
        let b = open("ann")
        for lap in 0..<3 {
            let end = t0.addingTimeInterval(200 * Double(lap + 1))
            for sec in stride(from: 1.0, to: 200, by: 1) { b.playing(listen("s1", at: sec), now: end.addingTimeInterval(sec - 200)) }
            b.played(listen("s1", at: 200), now: end)
            b.playing(listen("s1", at: 199.9), now: end) // before its seek back to the start is done
        }
        XCTAssertEqual(b.items.count, 3)
        XCTAssertEqual(Set(b.items.compactMap { Outbox.Request($0).body?["playedAt"] as? Int64 }).count, 3)
    }

    func testASkipIsRecordedButDoesntCount() {
        let b = open("ann")
        b.played(listen("s1", at: 20, skipped: true, source: "drip"), now: t0)
        XCTAssertEqual(b.items[0].details, .init(counts: false, skipped: true, genre: "Jazz", source: "ai_dj"))
        // Counted, taken back to its start and skipped there: it did count.
        b.playing(listen("s2", at: 110), now: t0)
        b.played(listen("s2", at: 3, skipped: true), now: t0.addingTimeInterval(20))
        XCTAssertEqual(b.items[1].details, .init(counts: true, skipped: true, genre: "Jazz", source: "manual"))
    }

    // MARK: Requests

    func testRequestsAsTheServerTakesThem() throws {
        let b = open("ann")
        let at = Date(timeIntervalSince1970: 1_766_000_000.5)
        b.add(.scrobble(songId: "a", at: at))
        b.add(.star(songId: "b"))
        b.add(.unstar(songId: "c"))
        b.add(.history(songId: "d", title: "", artist: "", album: nil, durationSec: 200, playedSec: 150.5, at: at)) // an old one
        b.played(listen("e/1", at: 190, source: "radio"), now: at)
        let r = b.items.map(Outbox.Request.init)
        XCTAssertEqual(r.map(\.path), ["api/navidrome/rest/scrobble", "api/navidrome/rest/star", "api/navidrome/rest/unstar",
                                       "api/listening-history/record", "api/listening-history/record"])
        XCTAssertEqual(r[0].query, ["id": "a", "f": "json", "time": "1766000000500", "submission": "true"])
        XCTAssertEqual(r[1].query, ["id": "b", "f": "json"])
        XCTAssertEqual(r[3].body as NSDictionary?, ["songId": "d", "title": "Unknown", "artist": "Unknown", "duration": 200, "playDuration": 150.5,
                                                    "playedAt": 1_766_000_000_500, "source": "native-offline"])
        XCTAssertEqual(r[4].body as NSDictionary?, ["songId": "e/1", "title": "T e/1", "artist": "A e/1", "album": "Al", "genre": "Jazz",
                                                    "duration": 200, "playDuration": 190, "playedAt": 1_765_999_810_500, "source": "radio",
                                                    "userInitiatedSkip": false, "scrobble": true])

        let origin = URL(string: "https://aidj.example.com/")!
        let get = r[1].urlRequest(origin: origin)
        XCTAssertEqual(get.url?.absoluteString, "https://aidj.example.com/api/navidrome/rest/star?f=json&id=b")
        XCTAssertEqual(get.httpMethod, "GET")
        XCTAssertFalse(get.httpShouldHandleCookies)
        let post = r[4].urlRequest(origin: origin)
        XCTAssertEqual(post.httpMethod, "POST")
        XCTAssertEqual(post.url?.absoluteString, "https://aidj.example.com/api/listening-history/record")
        XCTAssertEqual(try JSONSerialization.jsonObject(with: XCTUnwrap(post.httpBody)) as? NSDictionary, r[4].body as NSDictionary?)
    }

    /// The server knows a play by its start, so a retry must send the very same one, also from disk.
    func testTheStartIsTheSameAfterARestart() {
        let b = open("ann")
        for i in 0..<200 {
            b.played(listen("s\(i)", at: 100 + Double(i) / 7), now: t0.addingTimeInterval(Double(i) * 211.123456789))
        }
        let sent = { (b: Outbox) in b.items.map { Outbox.Request($0).body?["playedAt"] as? Int64 } }
        XCTAssertEqual(sent(open()), sent(b))
        // What is kept is exactly what is sent, not a time in between that could round either way.
        for i in b.items {
            guard case let .history(_, _, _, _, _, _, at) = i.action, let ms = Outbox.Request(i).body?["playedAt"] as? Int64 else { return XCTFail() }
            XCTAssertEqual(at, Date(timeIntervalSince1970: Double(ms) / 1000))
        }
    }

    func testNumbersJSONCantHoldDontStopTheSaving() {
        let b = open("ann")
        b.played(listen("s1", at: .nan, of: .infinity, counts: true), now: t0)
        XCTAssertEqual(ids(open()), ["s1"])
        XCTAssertEqual(Outbox.Request(b.items[0]).body?["duration"] as? Double, 0)
    }

    // MARK: Answers

    func testWhatAnswersMean() {
        let a = { (status: Int, body: String) in Outbox.answer(status: status, data: self.json(body)) }
        XCTAssertEqual(a(200, #"{"success":true,"message":"Song play recorded","scrobbled":true}"#), .saved(scrobbled: true))
        XCTAssertEqual(a(200, #"{"success":true,"scrobbled":false}"#), .saved(scrobbled: false))
        XCTAssertEqual(a(200, #"{"success":true,"message":"Song play recorded"}"#), .saved(scrobbled: false), "a server from before")
        XCTAssertEqual(a(200, #"{"subsonic-response":{"status":"ok"}}"#), .saved(scrobbled: true))
        XCTAssertEqual(a(200, #"{"subsonic-response":{"status":"failed","error":{"code":70,"message":"Song not found"}}}"#), .refused("Song not found"))
        XCTAssertEqual(a(401, #"{"error":"Unauthorized"}"#), .signedOut)
        XCTAssertEqual(a(401, "<html>"), .signedOut)
        XCTAssertEqual(a(400, #"{"error":"Missing required fields: songId, artist, title"}"#), .refused("Missing required fields: songId, artist, title"))
        XCTAssertEqual(a(403, #"{"code":"FORBIDDEN","message":"Admin access required"}"#), .refused("Admin access required"))
        // Not the item's fault: kept.
        XCTAssertEqual(a(200, "<html>Sign in to the Wi-Fi</html>"), .trouble("HTTP 200, not from AIDJ"))
        XCTAssertEqual(a(404, "404 page not found"), .trouble("HTTP 404, not from AIDJ")) // the proxy, while the app restarts
        XCTAssertEqual(a(502, "Bad Gateway"), .trouble("HTTP 502, not from AIDJ"))
        XCTAssertEqual(a(500, #"{"error":"connect ECONNREFUSED"}"#), .trouble("connect ECONNREFUSED"))
        XCTAssertEqual(a(503, #"{"code":"NAVIDROME_USER_UNAVAILABLE","message":"Your Navidrome account is unavailable"}"#), .trouble("Your Navidrome account is unavailable"))
        XCTAssertEqual(a(429, #"{"error":"slow down"}"#), .trouble("slow down"))
        XCTAssertEqual(a(200, "{}"), .trouble("unexpected answer"))

        XCTAssertEqual(Outbox.answer(error: URLError(.notConnectedToInternet)), .noSignal)
        XCTAssertEqual(Outbox.answer(error: URLError(.cannotConnectToHost)), .noSignal)
        XCTAssertEqual(Outbox.answer(error: URLError(.timedOut)), .lost)
        XCTAssertEqual(Outbox.answer(error: URLError(.networkConnectionLost)), .lost)
        XCTAssertEqual(Outbox.answer(error: CocoaError(.fileNoSuchFile)), .lost)
    }

    func testALostAnswerNeverCountsAPlayTwice() throws {
        // A play is sent again as it was: the server recognises it.
        let b = open("ann")
        b.played(listen("s1", at: 190), now: t0)
        b.startSending()
        let first = b.next()!
        b.answered(first, .lost)
        XCTAssertNil(b.next(), "no connection: not the next one either")
        b.startSending()
        XCTAssertEqual(b.next()?.body as NSDictionary?, first.body as NSDictionary?)
        b.remove(seqs: [first.seq])
        // A bare scrobble (from an old file) can't be recognised: it isn't sent again.
        b.add(.scrobble(songId: "s2", at: t0))
        XCTAssertEqual(round(b) { _ in .noSignal }, ["scrobble s2"])
        XCTAssertEqual(ids(b), ["s2"], "that one never left")
        XCTAssertEqual(round(b) { _ in .lost }, ["scrobble s2"])
        XCTAssertTrue(open().items.isEmpty)
    }

    func testAPlayNavidromeMissedIsScrobbledByItself() {
        let b = open("ann")
        b.played(listen("s1", at: 190), now: t0)
        b.played(listen("s2", at: 20, skipped: true), now: t0)
        let asked = round(b) { r in r.path.hasSuffix("record") ? .saved(scrobbled: false) : .trouble("Navidrome is down") }
        XCTAssertEqual(asked, ["record s1", "record s2", "scrobble s1"], "the skip doesn't count")
        XCTAssertEqual(b.items.map(\.action), [.scrobble(songId: "s1", at: t0.addingTimeInterval(-190))])
        XCTAssertEqual(b.items[0].account, "ann")
        XCTAssertEqual(round(b) { _ in ok }, ["scrobble s1"])
    }

    func testTheOldestGoFirstWhenItIsFull() {
        let b = open("ann", cap: 3)
        for i in 0..<5 { b.played(listen("s\(i)", at: 190), now: t0.addingTimeInterval(Double(i) * 200)) }
        XCTAssertEqual(ids(open()), ["s2", "s3", "s4"])
    }
}
