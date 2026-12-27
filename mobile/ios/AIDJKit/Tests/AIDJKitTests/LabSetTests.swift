import XCTest
@testable import AIDJKit

/// Whole sets with made-up songs, as quickly as this Mac can: what the speaker would get is listened to.
@MainActor
final class LabSetTests: XCTestCase {
    private static let rate = 16000.0
    private var heard: [Float] = []
    private var broken = Set<String>()

    /// Eight bars without a drop, then a drop of 24, a break of 8 and another drop. `late`: how far its beat is from where
    /// its analysis says.
    private func track(_ id: String, _ bpm: Double, by artist: String? = nil, late: Double = 0) -> LabSet.Track {
        let bar = 240 / bpm, bars = 72, rate = 11025.0, x = LabTests.beats(Double(bars) * bar + 1, rate, bpm: bpm, at: 0.25 + late)
        let levels = (0..<bars).map { b -> Double in (8..<32).contains(b) || (40..<64).contains(b) ? -10 : -28 }
        let a = LabAnalysis(duration: Double(bars) * bar, bpm: bpm, bar0: 0.25, barLen: bar, nBars: bars, gridConf: 0.8, el: levels, kw: levels.map { $0 + 2 },
                            first: 0, last: bars - 1, intro: 8, outro: 8, drop: 8, drops: [8, 40], de: 8)
        let s = x.map { Int16(max(-32768, min(32767, $0 * 32767))) }
        return LabSet.Track(AIDJSong(id: id, title: id, artist: artist ?? id, duration: a.duration), LabSound(sampleRate: rate, left: s, right: s), a)
    }

    private func set(_ tracks: [LabSet.Track]) -> LabSet {
        let set = LabSet(mixer: LabMixer(sampleRate: Self.rate)) { [weak self] song in
            guard self?.broken.contains(song.id) != true, let t = tracks.first(where: { $0.song.id == song.id }) else { throw URLError(.notConnectedToInternet) }
            return t
        }
        set.pool = tracks.map { LabPick.Song($0.song, $0.analysis) }
        heard = []
        return set
    }

    /// Lets it do its work beside the clock.
    private func until(_ what: String, _ isSo: () -> Bool) async {
        for _ in 0..<2000 { if isSo() { return }; try? await Task.sleep(nanoseconds: 5_000_000) }
        XCTFail("never: \(what)")
    }

    private func play(_ set: LabSet, seconds: Double) {
        var left = Int(seconds * Self.rate), l = [Float](repeating: 0, count: 800), r = l
        while left > 0 {
            l.withUnsafeMutableBufferPointer { l in r.withUnsafeMutableBufferPointer { r in set.mixer.render(l.baseAddress!, r.baseAddress!, 800) } }
            heard += l
            left -= 800
            set.tick()
        }
    }

    /// The kicks in what came out, on one straight line: how far the worst is from it, in ms, and the tempo.
    private func beat(from: Double, to: Double, near bpm: Double) -> (off: Double, bpm: Double, count: Int) {
        let part = Array(heard[Int(from * Self.rate)..<min(heard.count, Int(to * Self.rate))]), ear = KickDetector(sampleRate: Self.rate)
        ear.process(part)
        let hits = ear.takeHits().filter { $0 > 2 }, period = 60 / bpm
        guard hits.count > 8, let first = hits.first else { return (.infinity, 0, hits.count) }
        let line = hits.map { (n: (($0 - first) / period).rounded(), t: $0) }, count = Double(hits.count)
        let mn = line.reduce(0) { $0 + $1.n } / count, mt = hits.reduce(0, +) / count
        let slope = line.reduce(0) { $0 + ($1.n - mn) * ($1.t - mt) } / line.reduce(0) { $0 + ($1.n - mn) * ($1.n - mn) }
        return (line.map { abs($0.t - mt - ($0.n - mn) * slope) * 1000 }.max() ?? 0, 60 / slope, hits.count)
    }

    func testASetMixesItself() async throws {
        // The second song's beat is 9 ms from where its analysis says: heard, and put right.
        let tracks = [track("one", 126), track("two", 128, late: 0.009), track("three", 125), track("four", 127, late: -0.006)]
        let set = set(tracks)
        set.start(with: tracks[0].song)
        await until("it plays") { set.status == .playing }
        XCTAssertEqual(set.setBpm, 126)
        for n in 1...3 {
            await until("a next song") { set.next?.stage == .locked }
            let next = try XCTUnwrap(set.next), plan = try XCTUnwrap(next.plan), lock = try XCTUnwrap(next.lock)
            XCTAssertTrue(lock.verified, "\(lock)")
            // Each against the song that plays, which may be off itself.
            let late = ["two": 0.009, "four": -0.006], off = (late[next.song.id] ?? 0) - (late[set.now?.song.id ?? ""] ?? 0)
            XCTAssertEqual(lock.shift, off, accuracy: 0.002, next.song.id)
            set.skipAhead(bars: 4)
            play(set, seconds: 0.3)
            XCTAssertEqual(try XCTUnwrap(set.untilNext), 4 * 240 / 126 - 0.2, accuracy: 0.15)
            let from = Double(heard.count) / Self.rate, whole = Double(plan.N + 5 + 4) * 240 / 126
            play(set, seconds: 4 * 240 / 126 - 1)
            XCTAssertEqual(set.next?.stage, .committed)
            set.another() // too late for that
            XCTAssertEqual(set.next?.song.id, next.song.id)
            play(set, seconds: whole - 4 * 240 / 126 + 1)
            XCTAssertEqual(set.history.count, n + 1)
            XCTAssertEqual(set.now?.song.id, next.song.id)
            // Before, during and after it: the same tempo, and no kick beside the beat.
            let b = beat(from: from, to: from + whole, near: 126)
            XCTAssertLessThan(b.off, 6, "\(next.song.id): \(b)")
            XCTAssertEqual(b.bpm, 126, accuracy: 0.05)
            XCTAssertGreaterThan(Double(b.count), whole * 126 / 60 * 0.6)
        }
        XCTAssertEqual(Set(set.history.map(\.song.id)), ["one", "two", "three", "four"])
        XCTAssertNil(set.next, "all have been played")
        let loudest = heard.map(abs).max() ?? 0
        XCTAssertGreaterThan(loudest, 0.2)
        XCTAssertLessThan(loudest, 0.98)
        let saved = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(set.record)) as? [String: Any])
        XCTAssertNotNil((saved["id"] as? String)?.range(of: "^[a-z0-9]{4,20}$", options: .regularExpression), "as the server wants it")
        XCTAssertEqual((saved["tracks"] as? [[String: Any]])?.count, 4)
        // It ends by itself.
        set.skipAhead(); set.skipAhead(); set.skipAhead(); set.skipAhead()
        play(set, seconds: 60)
        XCTAssertEqual(set.status, .idle)
        XCTAssertNotNil(set.message)
    }

    func testATempoJump() async throws {
        let tracks = [track("house", 126), track("dubstep", 150)], set = set(tracks)
        set.start(with: tracks[0].song)
        await until("the jump") { set.next?.stage == .locked }
        XCTAssertEqual(set.next?.plan?.kind, .jump)
        XCTAssertNil(set.next?.lock, "the beats never meet")
        set.skipAhead(bars: 2)
        play(set, seconds: 45)
        XCTAssertEqual(set.now?.song.id, "dubstep")
        XCTAssertEqual(set.setBpm, 150)
        XCTAssertEqual(set.now?.rate ?? 0, 1, accuracy: 1e-9)
    }

    func testYourPicksComeFirst() async throws {
        let tracks = [track("one", 126), track("two", 126, by: "a"), track("three", 126, by: "b"), track("four", 126, by: "c")], set = set(tracks)
        set.thumbs = [LabThumb(from: .init(tracks[0].song), to: .init(tracks[2].song), up: true)]
        set.start(with: tracks[0].song)
        await until("the liked one") { set.next?.stage == .locked }
        XCTAssertEqual(set.next?.song.id, "three")
        XCTAssertEqual(set.candidates.first?.thumb, true)
        set.lock(tracks[3].song)
        await until("yours instead") { set.next?.stage == .locked }
        XCTAssertEqual(set.next?.song.id, "four")
        set.add(tracks[1].song)
        XCTAssertEqual(set.queue.map(\.id), ["two"])
        set.hard = false // planned anew, with the same song
        await until("the longer way") { set.next?.stage == .locked && set.next?.plan?.kill == 4 }
        XCTAssertEqual(set.next?.song.id, "four")
        set.skipAhead(bars: 2)
        play(set, seconds: 45)
        await until("the one after") { set.next?.stage == .locked }
        XCTAssertEqual([set.now?.song.id, set.next?.song.id], ["four", "two"])
        XCTAssertEqual(set.queue.count, 0)
        set.thumb(up: false, set.history[1])
        XCTAssertEqual(set.thumb(for: set.history[1]), false)
        XCTAssertEqual(set.thumbs.count, 2)
    }

    func testSongsThatDontCome() async throws {
        let tracks = ["one", "two", "three", "four", "five"].map { track($0, 126) }, set = set(tracks)
        broken = ["one"]
        set.start(with: tracks[0].song)
        await until("an answer") { set.status == .idle }
        XCTAssertTrue(set.message?.contains("one") == true)
        broken = ["two", "three"]
        set.start(with: tracks[0].song)
        await until("one that comes") { set.next?.stage == .locked }
        XCTAssertTrue(["four", "five"].contains(set.next?.song.id ?? ""))
        broken = ["two", "three", "four", "five"]
        set.start(with: tracks[0].song)
        await until("it gives up") { set.next?.stage == .failed }
        XCTAssertTrue(set.message?.contains("Pick one") == true)
        broken = []
        set.lock(tracks[3].song)
        await until("yours comes") { set.next?.stage == .locked }
        // One you pick doesn't come: the set goes on with another.
        broken = ["five"]
        set.start(with: tracks[0].song)
        await until("one that comes") { set.next?.stage == .locked }
        set.lock(tracks[4].song)
        await until("another one") { set.next?.stage == .locked && set.next?.song.id != "five" }
        // All the others passed over: rather one of them than silence.
        var offered = Set<String>()
        for _ in 0..<5 {
            offered.insert(try XCTUnwrap(set.next?.song.id))
            set.another()
            await until("one more") { set.next?.stage == .locked }
        }
        XCTAssertEqual(offered, ["two", "three", "four"])
    }

    func testAPauseStopsTheClock() async throws {
        let tracks = [track("one", 126), track("two", 126)], set = set(tracks)
        set.start(with: tracks[0].song)
        await until("a next song") { set.next?.stage == .locked }
        play(set, seconds: 5)
        set.pause()
        play(set, seconds: 0.2)
        let place = set.place, left = try XCTUnwrap(set.untilNext)
        play(set, seconds: 20)
        XCTAssertEqual(set.place, place, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(set.untilNext), left, accuracy: 0.001)
        XCTAssertEqual(heard.suffix(16000).map(abs).max(), 0)
        set.resume()
        play(set, seconds: 5)
        XCTAssertEqual(set.place, place + 5, accuracy: 0.15)
        set.stop()
        play(set, seconds: 1)
        XCTAssertEqual(heard.suffix(8000).map(abs).max() ?? 1, 0, accuracy: 1e-3)
    }
}
