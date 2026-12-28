import XCTest
@testable import AIDJKit

/// Old sets played again, mixes heard again, and what you said about them. The made-up songs are LabSetTests'.
@MainActor
final class LabReplayTests: XCTestCase {
    private let set = LabSetTests()

    /// Plays from now until this many songs have come in, a moment past each.
    private func go(_ lab: LabSet, to songs: Int) async {
        while lab.history.count < songs {
            await set.until("song \(lab.history.count + 1)") { lab.next?.stage == .locked }
            lab.skipAhead(bars: 9)
            while lab.next?.stage != nil, lab.next?.stage != .loading { set.play(lab, seconds: 0.5) }
        }
    }

    private func played(_ tracks: [LabSet.Track]) async throws -> (lab: LabSet, saved: LabSavedSet) {
        let lab = set.set(tracks)
        lab.start(with: tracks[0].song)
        await set.until("it plays") { lab.status == .playing }
        await go(lab, to: tracks.count)
        return (lab, try XCTUnwrap(lab.saved))
    }

    private func same(_ a: LabPlan?, _ b: LabPlan?, _ what: String) {
        func bars(_ p: LabPlan?) -> [String] { p.map { ["\($0.kind)", "\($0.N) \($0.S) \($0.entryA) \($0.cueB) \($0.endA) \($0.deB)", "\($0.bass) \($0.kill) \($0.hold)"] } ?? [] }
        XCTAssertEqual(bars(a), bars(b), what)
        XCTAssertNotNil(a, what)
    }

    func testASetPlaysAgainAsItWas() async throws {
        let tracks = [set.track("one", 126), set.track("two", 128, late: 0.009), set.track("three", 125), set.track("four", 127), set.track("five", 126)]
        let (first, saved) = try await played(tracks), order = saved.tracks.map(\.id)
        XCTAssertEqual(saved.tracks.count, 5)
        XCTAssertEqual(saved.mixes.count, 4)
        XCTAssertNil(saved.stopped(in: [saved]))

        // Another day: short mixes are off, and by itself it would choose others. It plays what it played then.
        let lab = set.set(tracks)
        lab.hard = false
        lab.goesOn = false
        lab.thumbs = [LabThumb(from: .init(tracks[0].song), to: saved.tracks[4].name, up: true)]
        lab.play(try XCTUnwrap(LabSet.Replay(saved, order.map { id in tracks.first { $0.song.id == id }?.song })))
        await set.until("it plays") { lab.status == .playing }
        XCTAssertEqual(lab.replayPlace, 1)
        await set.until("the second one") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.how, .asThen)
        XCTAssertEqual(lab.toCome.map(\.song.id), Array(order[2...]))
        await go(lab, to: 3)
        XCTAssertEqual(lab.replayPlace, 3)
        for i in 1...2 { same(lab.history[i].plan, first.history[i].plan, "song \(i + 1)") }

        // It stops there, and another replay goes on from it, with the song at the bar it had come in at.
        lab.stop()
        let part = try XCTUnwrap(lab.saved), stopped = try XCTUnwrap(saved.stopped(in: [saved, part]))
        XCTAssertEqual(stopped.at, 2)
        XCTAssertEqual(stopped.fromBar, first.history[2].plan?.cueB)
        let more = set.set(tracks), songs = order.map { id in tracks.first { $0.song.id == id }?.song }
        more.goesOn = false
        more.play(try XCTUnwrap(LabSet.Replay(saved, songs, from: stopped.at)), fromBar: stopped.fromBar)
        await set.until("it goes on") { more.status == .playing }
        XCTAssertEqual(more.now?.song.id, order[2])
        XCTAssertEqual(more.replayPlace, 3)
        XCTAssertEqual(more.place, tracks.first { $0.song.id == order[2] }!.analysis.time(ofBar: try XCTUnwrap(stopped.fromBar)), accuracy: 0.2)
        await go(more, to: 3)
        for i in 1...2 { same(more.history[i].plan, first.history[i + 2].plan, "song \(i + 3)") }
        // The last one was played, and it shouldn't go on.
        await set.until("the end of it") { more.replay == nil }
        XCTAssertNil(more.next)
        XCTAssertNil(saved.stopped(in: [saved, part, try XCTUnwrap(more.saved)].map { $0 }), "that one got to the end")
        // Unless you say so.
        more.goesOn = true
        await set.until("one more") { more.next?.stage == .locked }
        XCTAssertEqual(more.next?.how, .byRules)
    }

    func testAReplayWithoutSomeOfItsSongs() async throws {
        let tracks = ["one", "two", "three", "four", "five"].map { set.track($0, 126) }, (_, saved) = try await played(tracks), order = saved.tracks.map(\.id)
        let songs = order.enumerated().map { i, id in i == 1 ? nil : tracks.first { $0.song.id == id }?.song }
        let lab = set.set(tracks), replay = try XCTUnwrap(LabSet.Replay(saved, songs))
        XCTAssertEqual(replay.entries.map(\.place), [1, 3, 4, 5])
        lab.play(replay)
        await set.until("the third one") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.song.id, order[2])
        // One you pick comes in between, and then it goes on.
        lab.add(tracks.first { $0.song.id == order[1] }!.song)
        await go(lab, to: 3)
        XCTAssertEqual(lab.history.map(\.song.id), [order[0], order[2], order[1]])
        XCTAssertEqual(lab.replayPlace, 3)
        await set.until("the fourth one") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.song.id, order[3])
        // "Another song" passes this one over.
        lab.another()
        await set.until("the fifth one") { lab.next?.stage == .locked && lab.next?.song.id == order[4] }
        // Left: what is locked stays, and then it chooses by itself.
        lab.leaveReplay()
        XCTAssertNil(lab.replayPlace)
        XCTAssertEqual(lab.next?.song.id, order[4])
        await go(lab, to: 4)
        await set.until("one of its own") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.song.id, order[3])
        XCTAssertNil(LabSet.Replay(saved, [nil, nil]))
    }

    func testAProvenMixComesFirstAndAsYouLikedIt() async throws {
        let tracks = [set.track("one", 126), set.track("two", 126), set.track("three", 127), set.track("four", 130)], (first, saved) = try await played(tracks)
        let mix = saved.mixes[0], plan = try XCTUnwrap(first.history[1].plan)
        func known(_ from: String, _ to: String, _ status: String, _ plan: LabPlan?, plays: Int = 1) throws -> LabKnown {
            let take = plan.map { ",\"preferred\":{\"kind\":\"\($0.kind.rawValue)\",\"bars\":\($0.N),\"entryA\":\($0.entryA),\"cueB\":\($0.cueB)}" } ?? ""
            return try JSONDecoder().decode(LabKnown.self, from: Data("{\"id\":\"\(from)-\(to)\",\"fromSongId\":\"\(from)\",\"toSongId\":\"\(to)\",\"plays\":\(plays),\"role\":\"build\",\"status\":\"\(status)\"\(take)}".utf8))
        }
        // By itself it would take another: "four" is the furthest from the set's tempo.
        let far = tracks[3].song, lab = set.set(tracks)
        lab.thumbs = [LabThumb(from: mix.from.name, to: .init(tracks[1].song), up: true)]
        lab.book = LabBook([try known("one", "four", "proven", nil), try known("one", "two", "lab", nil), try known("two", "one", "proven", nil)])
        lab.start(with: tracks[0].song)
        await set.until("the proven one") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.song.id, far.id)
        XCTAssertEqual(lab.proven.map(\.song.song.id), ["four"])
        lab.provenFirst = false
        lab.start(with: tracks[0].song)
        await set.until("the one you liked") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.song.id, "two")
        XCTAssertEqual(lab.next?.how, .byRules)

        // Mixed the way you approved, to the bar: here with four bars of bass gone, which no rule would do.
        var mine = plan
        mine.kill = 4
        lab.provenFirst = true
        lab.book = LabBook([try known(mix.from.id, mix.to.id, "proven", mine)])
        lab.takes = [mix.from.id + ">" + mix.to.id: mine]
        lab.start(with: tracks.first { $0.song.id == mix.from.id }!.song)
        await set.until("yours") { lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.how, .proven)
        same(lab.next?.plan, mine, "yours")
        // Without the exact one, the rules find the same bars.
        lab.takes = [:]
        lab.start(with: tracks.first { $0.song.id == mix.from.id }!.song)
        await set.until("the same place") { lab.next?.stage == .locked }
        XCTAssertEqual([lab.next?.plan?.entryA, lab.next?.plan?.cueB, lab.next?.plan?.N], [plan.entryA, plan.cueB, plan.N])
        // One that needs work isn't yours any more, and one you didn't like doesn't come by itself.
        lab.book = LabBook([try known(mix.from.id, mix.to.id, "needs_work", mine)])
        XCTAssertNil(lab.book[mix.from.id, mix.to.id]?.take)
        XCTAssertEqual(lab.proven.count, 0)
    }

    func testWhatIsLeftToReview() async throws {
        let tracks = ["one", "two", "three", "four"].map { set.track($0, 126) }, (lab, _) = try await played(tracks)
        lab.thumb(up: true, lab.history[1])
        lab.thumb(up: false, lab.history[2])
        lab.thumb(up: true, lab.history[3])
        let saved = try XCTUnwrap(lab.saved)
        XCTAssertEqual(saved.tracks.map(\.thumb), [nil, true, false, true])
        XCTAssertEqual(lab.toReview(in: saved).map(\.to.id), [saved.tracks[1].id, saved.tracks[3].id])
        let judged = try JSONDecoder().decode(LabKnown.self, from: Data("{\"id\":\"k\",\"fromSongId\":\"\(saved.tracks[0].id)\",\"toSongId\":\"\(saved.tracks[1].id)\",\"status\":\"needs_work\"}".utf8))
        lab.book.put(judged)
        XCTAssertEqual(lab.toReview(in: saved).map(\.to.id), [saved.tracks[3].id])
        // Another phone knows of your thumbs from the set. What you say there counts more.
        let other = set.set(tracks)
        other.thumb(up: false, from: saved.tracks[0].name, to: saved.tracks[1].name)
        other.learn(from: [saved])
        XCTAssertEqual(saved.mixes.map { other.thumb(from: $0.from.name, to: $0.to.name) }, [false, false, true])
        other.learn(from: [saved])
        XCTAssertEqual(other.thumbs.count, 3)
        XCTAssertEqual(LabKnown.note("From before", add: "Comes in too early. "), "From before\nComes in too early.")
        XCTAssertEqual(LabKnown.note(nil, add: String(repeating: "x", count: 600)).count, 500)
    }

    func testOldSetsCanBeRead() throws {
        // As the web wrote them: without cues, with a kind nobody knows any more, with null, with a jump.
        let text = """
        {"id":"abcd1234","startedAt":"2026-10-29T21:04:00.123Z","updatedAt":"x","setBpm":124.5,"mode":"dropchain","tracks":[
         {"id":"a","title":"A","artist":"X","at":0},
         {"id":"b","title":"B","artist":"X","at":180.5,"kind":"swap","bars":16,"lockMs":null},
         {"id":"c","title":"C","artist":"X","at":300,"kind":"phaser","bars":8,"cues":{"entryA":"no"}},
         {"id":"d","title":"D","artist":"X","at":400,"kind":"jump","bars":8,"recipe":{"depth":"full"},
          "cues":{"kind":"jump","entryA":64,"cueB":8,"N":8,"S":12,"kill":0,"bass":"swap","endA":72,"deB":20,"hold":0,"jump":{"fromBpm":124.5,"toBpm":150.04,"fadeB":9.6}}},
         {"id":"e","title":"E","artist":"X","at":500,"kind":"chain","bars":8,"recipe":{"depth":"rise"},
          "cues":{"kind":"chain","entryA":56,"cueB":24,"N":8,"S":8,"kill":2,"bass":"swap","endA":65,"deB":32,"hold":4}}]}
        """
        let s = try JSONDecoder().decode(LabSavedSet.self, from: Data(text.utf8))
        XCTAssertEqual(s.began.map { Int($0.timeIntervalSince1970) }, 1_793_307_840)
        XCTAssertEqual(s.tracks.map(\.id), ["a", "b", "c", "d", "e"])
        XCTAssertEqual(s.mixes.map(\.to.id), ["b", "d", "e"])
        XCTAssertEqual(s.mixes.map(\.bpm), [124.5, 124.5, 150])
        XCTAssertNil(s.mixes[0].plan)
        XCTAssertEqual(s.mixes[0].summary, "swap, 16 bars")
        XCTAssertEqual(s.tracks[1].wishes, LabRecipe(kind: .swap, bars: 16))
        XCTAssertEqual(s.mixes[1].plan?.jump?.toBpm, 150.04)
        XCTAssertEqual(s.mixes[1].summary, "tempo jump 124.5 → 150")
        XCTAssertEqual(s.mixes[2].plan?.depth, .rise)
        XCTAssertTrue(LabKnown.Take(try XCTUnwrap(s.mixes[2].plan)).isSame(as: LabKnown.Take(kind: "chain", bars: 8, entryA: 56, cueB: 24)))
        XCTAssertEqual(s.bpm(into: 1), 124.5)
        // One that can't be read doesn't hide the others.
        let list = try JSONDecoder().decode(LabList<LabSavedSet>.self, from: Data("{\"data\":[{\"id\":7},\(text)]}".utf8))
        XCTAssertEqual(list.data.map(\.id), ["abcd1234"])
    }

    func testAMixIsHeardAgainAsItWasInTheSet() async throws {
        let tracks = [set.track("one", 126), set.track("two", 128, late: 0.009), set.track("three", 150)]
        for pair in [[tracks[0], tracks[1]], [tracks[0], tracks[2]]] {
            let lab = set.set(pair)
            lab.start(with: pair[0].song)
            await set.until("it is locked") { lab.next?.stage == .locked }
            let plan = try XCTUnwrap(lab.next?.plan), picture = try XCTUnwrap(lab.next?.picture)
            // From some bars before it to a while after it, as the speaker got it.
            lab.skipAhead(bars: 12)
            set.heard = []
            let ahead = try XCTUnwrap(lab.untilNext)
            set.play(lab, seconds: ahead + picture.seconds + 3)
            let whole = set.heard, entry = Int(ahead * LabSetTests.rate), start = entry - Int(picture.entry * LabSetTests.rate)
            let mix = try XCTUnwrap(lab.saved?.mixes.first), mixer = LabMixer(sampleRate: LabSetTests.rate)
            let made = await LabSnippet.make(mix, pair[0], pair[1], mixer, hard: true), snippet = try XCTUnwrap(made)
            XCTAssertTrue(snippet.isExact)
            XCTAssertEqual(snippet.plan.summary, plan.summary)
            XCTAssertEqual(snippet.picture, picture, "the same as the set showed")
            snippet.play()
            var out: [Float] = []
            func listen(_ seconds: Double) {
                var l = [Float](repeating: 0, count: 800), r = l, left = Int(seconds * LabSetTests.rate)
                while left > 0 {
                    l.withUnsafeMutableBufferPointer { l in r.withUnsafeMutableBufferPointer { r in mixer.render(l.baseAddress!, r.baseAddress!, 800) } }
                    out += l
                    left -= 800
                    snippet.tick()
                }
            }
            listen(snippet.seconds + 1)
            // It begins an eighth of a second late, and its first moments and its last bar fade.
            let from = Int(0.12 * LabSetTests.rate), n = Int((snippet.seconds - 3) * LabSetTests.rate), a = Array(out[from + 8000..<from + n]), b = Array(whole[start + 8000..<start + n])
            var best = 0.0
            for shift in -3...3 { // half a sample here, half a sample there
                let c = Array(whole[start + 8000 + shift..<start + n + shift])
                best = max(best, zip(a, c).reduce(0) { $0 + Double($1.0 * $1.1) } / (a.reduce(0) { $0 + Double($1 * $1) } * c.reduce(0) { $0 + Double($1 * $1) }).squareRoot())
            }
            XCTAssertGreaterThan(best, 0.995, "\(plan.kind): the same sound as in the set, \(b.count) samples")

            // Round and round, with a breath between.
            XCTAssertTrue(snippet.isPlaying)
            XCTAssertLessThan(snippet.place, 1)
            out = []
            listen(3)
            XCTAssertGreaterThan(out.suffix(16000).map(abs).max() ?? 0, 0.05)
            // To another place, and there it rests.
            snippet.jump(to: snippet.seconds * 0.6)
            listen(1)
            XCTAssertEqual(snippet.place, snippet.seconds * 0.6 + 1, accuracy: 0.3)
            snippet.pause()
            let place = snippet.place
            out = []
            listen(1)
            XCTAssertEqual(out.suffix(8000).map(abs).max() ?? 1, 0, accuracy: 1e-3)
            XCTAssertEqual(snippet.place, place)
            snippet.play()
            listen(0.5)
            XCTAssertEqual(snippet.place, place + 0.4, accuracy: 0.2)
            // Once is enough.
            snippet.repeats = false
            snippet.jump(to: snippet.seconds - 1)
            listen(2)
            XCTAssertFalse(snippet.isPlaying)
            XCTAssertEqual(snippet.place, 0)
        }
    }

    func testAPictureOfAMix() async throws {
        let tracks = [set.track("one", 126), set.track("two", 126)], lab = set.set(tracks)
        lab.start(with: tracks[0].song)
        await set.until("it is locked") { lab.next?.stage == .locked }
        let p = try XCTUnwrap(lab.next?.picture), plan = try XCTUnwrap(lab.next?.plan), bar = 240.0 / 126
        XCTAssertEqual(p.a.count, 96)
        XCTAssertEqual(p.b.count, 96)
        XCTAssertEqual(p.entry, 8 * bar, accuracy: 0.01)
        XCTAssertEqual(p.swap * p.seconds, Double(8 + plan.S) * bar, accuracy: 0.01)
        XCTAssertEqual((p.swap - p.cut) * p.seconds, plan.kill * bar, accuracy: 0.01)
        XCTAssertLessThan(p.begins, p.swap)
        XCTAssertLessThanOrEqual(p.swap, p.ends)
        XCTAssertEqual(p.b.prefix(Int(p.begins * 96)).max(), 0, "the second song isn't there yet")
        XCTAssertEqual(p.a.suffix(8).max() ?? 1, 0, accuracy: 0.01, "and the first one is gone")
        XCTAssertLessThanOrEqual((p.a + p.b).max() ?? 2, 1)
        XCTAssertGreaterThan(p.b.max() ?? 0, 0.8)
        XCTAssertNil(lab.placeInMix)
        lab.skipAhead(bars: 4)
        set.play(lab, seconds: 1)
        XCTAssertEqual(try XCTUnwrap(lab.placeInMix), (4 * bar + 0.9) / p.seconds, accuracy: 0.02)
        lab.stop()
        XCTAssertNil(lab.placeInMix)
    }
}
