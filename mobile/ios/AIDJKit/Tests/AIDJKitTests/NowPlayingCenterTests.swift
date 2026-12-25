import ImageIO
import XCTest
@testable import AIDJKit

final class NowPlayingCenterTests: XCTestCase {
    private typealias Center = NowPlayingCenter

    /// The phone: what it was told, and its clock, which runs by itself.
    private final class LockScreen: Center.Screen {
        var onPress: (Center.Button, Double?) -> Center.Answer = { _, _ in .failed }
        var on = Set<Center.Button>()
        var info: Center.Info?
        var picture: Center.Picture?
        let now: () -> Date
        private var toldAt = Date.distantPast
        /// How often it was told something.
        var told = 0

        init(now: @escaping () -> Date) { self.now = now }

        func enable(_ buttons: Set<Center.Button>) { on = buttons }
        func show(_ info: Center.Info, _ picture: Center.Picture?) {
            (self.info, self.picture, toldAt) = (info, picture, now())
            told += 1
        }
        func clear() {
            (info, picture) = (nil, nil)
            told += 1
        }

        /// Where its scrubber is.
        var clock: Double {
            guard let info else { return 0 }
            return min(info.elapsed + info.rate * now().timeIntervalSince(toldAt), info.duration ?? .infinity)
        }
    }

    /// The server's covers: they come when the test says so.
    private final class Server {
        var asked: [URL] = []
        private var answers: [URL: (Data?, URLResponse?, Error?) -> Void] = [:]

        func fetch(_ url: URL, _ answer: @escaping (Data?, URLResponse?, Error?) -> Void) {
            asked.append(url)
            answers[url] = answer
        }

        func answer(_ url: URL, _ data: Data?, status: Int = 200) {
            answers.removeValue(forKey: url)?(data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil), nil)
        }

        func fail(_ url: URL) { answers.removeValue(forKey: url)?(nil, nil, URLError(.notConnectedToInternet)) }
    }

    /// Someone who plays: a value the test changes, and what was pressed.
    private final class Player {
        var info: Center.Info?
        var pressed: [Center.Press] = []
        var answer = Center.Answer.done
        private(set) var owner: Center.Owner!

        init(_ name: String, _ info: Center.Info?, buttons: Set<Center.Button> = Set(Center.Button.allCases)) {
            self.info = info
            owner = .init(name, buttons: buttons, info: { [unowned self] in self.info }, press: { [unowned self] in pressed.append($0); return answer })
        }
    }

    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    /// Seconds since then: the time for everybody here.
    private var time = 0.0
    private func now() -> Date { start.addingTimeInterval(time) }
    private lazy var screen = LockScreen { [unowned self] in now() }
    private let server = Server()
    private var log: [String] = []
    private lazy var center: Center = {
        let c = Center(screen: screen, fetch: server.fetch) { [unowned self] in now() }
        c.log = { [unowned self] in log.append($0) }
        return c
    }()

    private func refresh(at seconds: Double? = nil) {
        time = seconds ?? time
        center.refresh()
    }

    private func song(_ id: String = "a", elapsed: Double = 0, rate: Double = 1, playing: Bool = true) -> Center.Info {
        .init(songId: id, title: "Song \(id)", artist: "Artist", album: "Album", duration: 200, elapsed: elapsed, rate: rate, isPlaying: playing)
    }

    private func cover(_ id: String) -> URL { URL(string: "https://aidj.example/api/navidrome/rest/getCoverArt?id=\(id)&size=600")! }

    /// A picture `side` pixels wide.
    private func png(_ side: Int) -> Data {
        let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let data = NSMutableData()
        let file = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil)!
        CGImageDestinationAddImage(file, context.makeImage()!, nil)
        CGImageDestinationFinalize(file)
        return data as Data
    }

    /// Covers come in on the main queue, a moment later.
    private func settle() {
        let done = expectation(description: "main queue")
        DispatchQueue.main.async { done.fulfill() }
        wait(for: [done], timeout: 5)
    }

    // MARK: - What it shows

    func testItShowsWhatTheOwnerPlays() {
        let player = Player("player", song(elapsed: 12))
        center.take(player.owner)
        XCTAssertEqual(screen.info, player.info)
        XCTAssertEqual(screen.on, Set(Center.Button.allCases))

        player.info = nil
        refresh(at: 1)
        XCTAssertNil(screen.info, "nothing loaded, nothing shown")
    }

    func testThePhoneIsToldOnlyWhatItDoesntKnow() {
        let player = Player("player", nil)
        center.take(player.owner)
        /// Refreshes at `second` with this and says whether the phone was told.
        func isTold(_ second: Double, _ info: Center.Info?) -> Bool {
            let before = screen.told
            player.info = info
            refresh(at: second)
            return screen.told > before
        }
        XCTAssertFalse(isTold(0, nil), "nothing, as before")
        XCTAssertTrue(isTold(0, song()))
        XCTAssertFalse(isTold(0, song()))
        XCTAssertFalse(isTold(30, song(elapsed: 30)), "its clock runs by itself")
        XCTAssertFalse(isTold(60, song(elapsed: 60.4)))
        XCTAssertTrue(isTold(61, song(elapsed: 120)), "a jump")
        XCTAssertTrue(isTold(62, song(elapsed: 120.4)), "it stands still while the clock would run on")
        XCTAssertTrue(isTold(63, song(elapsed: 121, rate: 0)), "no sound: the clock has to stop")
        XCTAssertFalse(isTold(90, song(elapsed: 121, rate: 0)))
        XCTAssertTrue(isTold(91, song(elapsed: 121, rate: 0, playing: false)), "the button")
        XCTAssertTrue(isTold(200, song(elapsed: 121)))
        XCTAssertFalse(isTold(500, song(elapsed: 200)), "at the end the clock stops")

        var changed = song(elapsed: 200)
        changed.isLiked = true
        XCTAssertTrue(isTold(500, changed))
        changed.duration = 210
        XCTAssertTrue(isTold(500, changed))
        changed.nextCover = cover("next")
        XCTAssertFalse(isTold(500, changed), "the next song isn't shown")
        XCTAssertTrue(isTold(500, song("b", elapsed: 200)))
        XCTAssertTrue(isTold(500, nil))
        XCTAssertFalse(isTold(500, nil))
    }

    /// The DJ's tempo: at 1.05 the clock runs faster.
    func testTheClockRunsAtTheSongsSpeed() {
        let dj = Player("DJ", song(rate: 1.05))
        center.take(dj.owner)
        let before = screen.told
        dj.info?.elapsed = 105
        refresh(at: 100)
        XCTAssertEqual(screen.told, before)
        dj.info?.elapsed = 100
        refresh(at: 100)
        XCTAssertEqual(screen.told, before + 1)
    }

    /// The plugin rewrites the lock screen at every refresh. Nobody may see a difference.
    func testItLooksTheSameAsRewritingItEachTime() {
        var random = AudioSessionPolicyTests.SplitMix(seed: 617)
        let player = Player("player", song()), always = LockScreen { [unowned self] in now() }
        center.take(player.owner)
        always.show(player.info!, nil)
        var at = 0.0, refreshes = 0
        let before = screen.told
        for step in 0..<20_000 {
            // Time passes, and the song with it.
            let passed = [0, 0.1, 0.3, 1, 7, 90].randomElement(using: &random)!
            time += passed
            at = min(200, at + passed * player.info!.rate)
            XCTAssertEqual(screen.clock, always.clock, accuracy: 0.5, "step \(step)")
            XCTAssertEqual(always.clock, at, accuracy: 0.001, "step \(step)")
            switch Int.random(in: 0..<10, using: &random) {
            case 0: at = 0; player.info = song("\(step)", rate: player.info!.rate, playing: player.info!.isPlaying)
            case 1: at = .random(in: 0...200, using: &random)
            case 2: at = min(200, at + .random(in: 0...0.6, using: &random)) // a short one
            case 3: player.info!.isPlaying.toggle()
            case 4, 5: player.info!.rate = 1 - player.info!.rate
            case 6: player.info!.isLiked.toggle()
            default: break // something that changes nothing here
            }
            player.info!.elapsed = at
            always.show(player.info!, nil)
            refreshes += 1
            refresh()
            var (a, b) = (screen.info!, always.info!)
            (a.elapsed, b.elapsed) = (0, 0)
            XCTAssertEqual(a, b, "step \(step)")
        }
        XCTAssertLessThan(screen.told - before, refreshes * 7 / 10, "or it saves nothing")
    }

    // MARK: - One owner at a time

    func testTheDJTakesItAndGivesItBack() {
        let player = Player("player", song(rate: 0, playing: false))
        let dj = Player("DJ", .init(title: "Set", artist: "DJ · Artist", duration: 300, elapsed: 50, rate: 1, isPlaying: true),
                        buttons: [.play, .pause, .toggle, .next])
        center.take(player.owner)
        center.take(dj.owner)
        XCTAssertEqual(screen.info?.title, "Set")
        XCTAssertEqual(screen.on, [.play, .pause, .toggle, .next], "only what works there")

        // Things happen to the player meanwhile, as a late message from the page.
        player.info = song("b", elapsed: 33, rate: 0, playing: false)
        refresh()
        XCTAssertEqual(screen.info?.title, "Set")
        XCTAssertEqual(screen.onPress(.next, nil), .done)
        XCTAssertEqual(dj.pressed, [.next])
        XCTAssertEqual(player.pressed, [])

        center.giveUp(dj.owner)
        XCTAssertEqual(screen.info, player.info, "as the player is now, not as it was")
        XCTAssertEqual(screen.on, Set(Center.Button.allCases))
        XCTAssertEqual(screen.onPress(.next, nil), .done)
        XCTAssertEqual(player.pressed, [.next])

        // The DJ is closed, but a song it was loading comes in.
        dj.info?.title = "Late"
        refresh()
        XCTAssertEqual(screen.info, player.info)
        XCTAssertEqual(log, ["lock screen: player controls", "lock screen: DJ controls", "lock screen: player controls"])
    }

    func testGivingItUpTwiceOrOutOfTurn() {
        let player = Player("player", song()), dj = Player("DJ", song("dj")), other = Player("other", song("other"))
        center.take(player.owner)
        center.take(dj.owner)
        center.take(other.owner)
        let told = screen.told
        center.giveUp(dj.owner)
        XCTAssertEqual(screen.info?.songId, "other", "it wasn't the DJ's")
        XCTAssertEqual(screen.told, told)
        XCTAssertEqual(log.count, 3, "nothing changed hands")
        center.giveUp(other.owner)
        XCTAssertEqual(screen.info?.songId, "a", "the DJ has gone, so it goes to the player")
        center.giveUp(other.owner)
        XCTAssertEqual(screen.info?.songId, "a")
        center.giveUp(player.owner)
        XCTAssertNil(screen.info)
        XCTAssertEqual(screen.on, [])
        XCTAssertEqual(screen.onPress(.play, nil), .failed)
    }

    /// With nothing on its decks the DJ shows nothing: not the player's song with the DJ's buttons.
    func testTheDJWithoutASongShowsNone() {
        let player = Player("player", song()), dj = Player("DJ", nil)
        center.take(player.owner)
        center.take(dj.owner)
        XCTAssertNil(screen.info)
        dj.info = song("dj")
        refresh()
        XCTAssertEqual(screen.info?.songId, "dj")
    }

    // MARK: - Buttons

    func testPressesReachTheOwner() {
        let player = Player("player", song())
        center.take(player.owner)
        for button in Center.Button.allCases { XCTAssertEqual(screen.onPress(button, button == .seek ? 42 : nil), .done, "\(button)") }
        XCTAssertEqual(player.pressed, [.play, .pause, .toggle, .next, .previous, .seek(42), .like(songId: "a", true)])
        player.answer = .failed
        XCTAssertEqual(screen.onPress(.next, nil), .failed)
        XCTAssertEqual(screen.onPress(.seek, nil), .failed, "a scrubber without a place")
        XCTAssertEqual(player.pressed.count, 8)
    }

    func testLikeIsTheOppositeOfWhatIsShown() {
        let player = Player("player", song())
        center.take(player.owner)
        player.info?.isLiked = true
        XCTAssertEqual(screen.onPress(.like, nil), .done)
        XCTAssertEqual(player.pressed, [.like(songId: "a", false)])
        player.info?.songId = ""
        XCTAssertEqual(screen.onPress(.like, nil), .noSong)
        player.info = nil
        XCTAssertEqual(screen.onPress(.like, nil), .noSong)
        XCTAssertEqual(player.pressed.count, 1)
    }

    func testButtonsTheOwnerDoesntHaveDoNothing() {
        let dj = Player("DJ", song(), buttons: [.play, .pause, .toggle, .next])
        center.take(dj.owner)
        for button in [Center.Button.previous, .seek, .like] { XCTAssertEqual(screen.onPress(button, 1), .failed) }
        XCTAssertEqual(dj.pressed, [])
    }

    /// The finger moves the scrubber, the song doesn't follow: the lock screen has to go back.
    func testAfterAPressThePhoneIsToldAgain() {
        let player = Player("player", song(elapsed: 10))
        center.take(player.owner)
        _ = screen.onPress(.seek, 150)
        let told = screen.told
        refresh()
        XCTAssertEqual(screen.told, told + 1)
        refresh()
        XCTAssertEqual(screen.told, told + 1, "once")
    }

    // MARK: - Covers

    func testACoverIsShownOnceItIsHere() {
        let player = Player("player", song())
        player.info?.cover = .at(cover("one"))
        center.take(player.owner)
        XCTAssertNil(screen.picture)
        XCTAssertNotNil(screen.info, "the song doesn't wait for it")
        XCTAssertNil(center.picture(at: cover("one")))
        refresh()
        XCTAssertEqual(server.asked, [cover("one")], "asked for once")

        server.answer(cover("one"), png(3))
        settle()
        XCTAssertEqual(screen.picture?.image.width, 3)
        XCTAssertEqual(center.picture(at: cover("one")), screen.picture, "the app's own screens get the same one")
        let told = screen.told
        refresh()
        XCTAssertEqual(screen.told, told)
        XCTAssertEqual(server.asked.count, 1)
    }

    /// The phone is locked and the next song begins: its cover is there at once.
    func testTheNextSongsCoverIsFetchedAhead() {
        let player = Player("player", song())
        player.info?.cover = .at(cover("one"))
        player.info?.nextCover = cover("two")
        center.take(player.owner)
        XCTAssertEqual(server.asked, [cover("one"), cover("two")])
        server.answer(cover("two"), png(2))
        settle()
        XCTAssertNil(screen.picture, "that is the next song's")

        player.info = song("b")
        player.info?.cover = .at(cover("two"))
        refresh()
        XCTAssertEqual(screen.info?.songId, "b")
        XCTAssertEqual(screen.picture?.image.width, 2)

        server.answer(cover("one"), png(1))
        settle()
        XCTAssertEqual(screen.picture?.image.width, 2, "too late: that song is over")
        XCTAssertEqual(server.asked.count, 2)
    }

    func testSongsOfOneAlbumShareTheirCover() {
        let player = Player("player", song())
        player.info?.cover = .at(cover("one"))
        player.info?.nextCover = cover("one")
        center.take(player.owner)
        server.answer(cover("one"), png(4))
        settle()
        let picture = screen.picture
        player.info?.songId = "b"
        refresh()
        XCTAssertEqual(server.asked, [cover("one")])
        XCTAssertEqual(screen.picture, picture)
    }

    /// The cache is for 20 covers, and it drops what it likes. Not the one that is shown.
    func testTheCoverStaysWhileItsSongPlays() throws {
        let covers = Center.Covers(fetch: server.fetch) { [unowned self] in now() }
        XCTAssertNil(covers.show(cover("one")))
        for (n, id) in (["one"] + (0..<60).map { "\($0)" }).enumerated() {
            covers.load(cover(id))
            server.answer(cover(id), png(n == 0 ? 3 : 1))
            settle()
        }
        try XCTSkipIf(covers.here(cover("0")) != nil, "this Mac's cache dropped nothing")
        XCTAssertEqual(covers.here(cover("one"))?.image.width, 3)
        XCTAssertEqual(server.asked.filter { $0 == cover("one") }.count, 1)
    }

    /// The server has none, or it sends something else: it isn't asked again.
    func testACoverThatIsntThereIsAskedForOnce() {
        for (id, data, status) in [("gone", nil, 404), ("text", Data("{\"subsonic-response\":{}}".utf8), 200), ("empty", Data(), 200)] {
            let player = Player("player", song())
            player.info?.cover = .at(cover(id))
            center.take(player.owner)
            server.answer(cover(id), data, status: status)
            settle()
            XCTAssertNil(screen.picture)
            refresh(at: time + 86400)
            XCTAssertEqual(server.asked.filter { $0 == cover(id) }.count, 1, id)
            XCTAssertEqual(log.last, "artwork unavailable for \(id) (http \(status))", "the cover's id, not the server's address")
            center.giveUp(player.owner)
        }
    }

    /// In a tunnel, or before somebody signed in: that isn't for the rest of the day.
    func testWithoutAnAnswerItIsAskedForAgainLater() {
        for (id, answer) in [("tunnel", { [server] in server.fail($0) }), ("401", { [server] in server.answer($0, nil, status: 401) }),
                             ("503", { [server] in server.answer($0, nil, status: 503) })] as [(String, (URL) -> Void)] {
            let player = Player("player", song())
            player.info?.cover = .at(cover(id))
            center.take(player.owner)
            let asked = { [server, cover] in server.asked.filter { $0 == cover(id) }.count }
            answer(cover(id))
            settle()
            refresh(at: time + 29)
            XCTAssertEqual(asked(), 1, "not at every refresh")
            refresh(at: time + 1)
            XCTAssertEqual(asked(), 2)
            answer(cover(id))
            settle()
            XCTAssertEqual(log.filter { $0.hasPrefix("artwork unavailable for \(id)") }.count, 1, "one line is enough")

            refresh(at: time + 30)
            server.answer(cover(id), png(5))
            settle()
            XCTAssertEqual(screen.picture?.image.width, 5)
            center.giveUp(player.owner)
        }
    }

    /// The DJ has its covers already.
    func testAnOwnersOwnPicture() {
        let image = Center.Picture(data: png(6))!.image
        let dj = Player("DJ", song())
        dj.info?.cover = .picture(.init(image))
        center.take(dj.owner)
        XCTAssertEqual(screen.picture?.image.width, 6)
        let told = screen.told
        dj.info?.cover = .picture(.init(image)) // made anew each time it is asked
        refresh()
        XCTAssertEqual(screen.told, told)
        XCTAssertEqual(server.asked, [])
    }

    /// Without a network: a song stored on the phone has its cover there. This is the real fetch.
    func testACoverFromAFile() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("NowPlayingCenterTests.png")
        try png(7).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let center = Center(screen: screen), player = Player("player", song())
        player.info?.cover = .at(file)
        center.take(player.owner)
        for _ in 0..<500 where screen.picture == nil { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertEqual(screen.picture?.image.width, 7)
    }
}
