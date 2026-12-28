import XCTest
@testable import AIDJKit

/// A mix changed by hand: before, while and after it plays. The made-up songs are LabSetTests'.
@MainActor
final class LabEditTests: XCTestCase {
    private let set = LabSetTests()

    private func edit(fromBar: Int = 0) throws -> LabEdit {
        let a = set.track("one", 126).analysis, b = set.track("two", 126).analysis, o = LabPlan.Options(fromBar: fromBar, floorBar: 8, setBpm: 126, hard: true)
        return try XCTUnwrap(LabEdit(a, b, XCTUnwrap(LabPlan.make(a, b, o)), o))
    }

    func testEveryChoice() throws {
        // Drops at 8 and 40 in both, 72 bars.
        var e = try edit()
        let was = e.plan
        XCTAssertFalse(e.isChanged)
        XCTAssertEqual(e.exit, .nextDrop)
        XCTAssertEqual(e.bar, 40)
        XCTAssertEqual(e.entry, .firstDrop)

        // Longer begins earlier, and the drop stays where it is.
        XCTAssertFalse(e.canLast(16), "the new song has only 8 bars before its drop")
        XCTAssertTrue(e.last(4))
        XCTAssertEqual([e.plan.entryA, e.plan.cueB, e.plan.N, e.plan.S, e.plan.endA, e.bar], [36, 4, 4, 4, 41, 40])
        XCTAssertTrue(e.come(in: .mainDrop))
        XCTAssertTrue(e.last(8))

        XCTAssertTrue(e.go(out: .section))
        XCTAssertEqual([e.exit, e.plan.kind == .chain ? .section : nil], [.section, .section])
        XCTAssertEqual(e.bar, 32)
        XCTAssertTrue(e.move(by: 3))
        XCTAssertNil(e.exit)
        XCTAssertEqual(e.bar, 35)
        XCTAssertTrue(e.go(out: .end))
        XCTAssertEqual(e.bar, 72)
        XCTAssertFalse(e.canMove(by: 1), "the song is over")

        XCTAssertTrue(e.set(LabEdit.Cut(bars: 4, depth: .rise)))
        XCTAssertEqual(e.cut.name, "A filter that rises for 4 bars")
        XCTAssertEqual(e.wishes, LabRecipe(bass: .swap, bars: 8, kill: 4, depth: .rise, exit: .end, entry: .mainDrop))
        XCTAssertTrue(e.set(.sweep))
        // Eight bars from its start would be its first drop all the same.
        XCTAssertTrue(e.last(4))
        XCTAssertTrue(e.come(in: .intro))
        XCTAssertEqual(e.entry, .intro)
        e.reset()
        XCTAssertEqual(e.plan, was)
        XCTAssertEqual(e.wishes, LabRecipe())
        // Not before what has played already.
        var late = try edit(fromBar: 30)
        XCTAssertFalse(late.canMove(by: -4))
        XCTAssertTrue(late.canMove(by: -2))
        XCTAssertTrue(late.go(out: .section))
        XCTAssertEqual(late.bar, 64, "after the next one: this one's end is over")
    }

    func testTheNextMixIsChangedWhileTheSetPlays() async throws {
        let tracks = [set.track("one", 126), set.track("two", 126), set.track("three", 126)], lab = set.set(tracks)
        XCTAssertNil(lab.edit)
        lab.start(with: tracks[0].song)
        await set.until("a mix") { lab.next?.stage == .locked }
        let ruled = try XCTUnwrap(lab.next?.plan), song = lab.next?.song.id
        var e = try XCTUnwrap(lab.edit)
        XCTAssertTrue(e.last(4))
        XCTAssertTrue(e.set(LabEdit.Cut(bars: 0.5, depth: .full)))
        XCTAssertTrue(e.move(by: 2))
        lab.change(e.plan, rest: e.wishes)
        await set.until("mine") { lab.next?.how == .yours }
        XCTAssertEqual([lab.next?.plan?.entryA, lab.next?.plan?.N], [38, 4])
        XCTAssertEqual(lab.next?.song.id, song)
        XCTAssertEqual(lab.next?.plan?.kill, 0.5)
        XCTAssertEqual(lab.next?.picture?.swap ?? 0, (8.0 + 4) * 240 / 126 / (lab.next?.picture?.seconds ?? 1), accuracy: 0.01)
        lab.change(nil)
        await set.until("the rules'") { lab.next?.how == .byRules && lab.next?.stage == .locked }
        XCTAssertEqual(lab.next?.plan?.entryA, ruled.entryA)
        // For the rest of the set.
        lab.change(e.plan, rest: e.wishes)
        await set.until("mine") { lab.next?.how == .yours }
        lab.skipAhead(bars: 4)
        set.play(lab, seconds: 30)
        XCTAssertEqual(lab.history.last?.plan?.entryA, 38)
        await set.until("the one after") { lab.next?.stage == .locked }
        XCTAssertEqual([lab.next?.plan?.N, lab.next.map { Int(($0.plan?.kill ?? 0) * 2) }], [4, 1])
        // By hand to a place that is over by then: the rules find another, and it doesn't say it is yours.
        var gone = try XCTUnwrap(lab.next?.plan)
        gone.entryA = 1
        lab.change(gone)
        await set.until("an answer") { lab.next?.notes.isEmpty == false }
        XCTAssertEqual(lab.next?.how, .byRules)
    }

    func testTheWaysOfAPair() throws {
        let k = try JSONDecoder().decode(LabKnown.self, from: Data(#"{"id":"k","fromSongId":"a","toSongId":"b","techniques":[{"kind":"swap","bars":8,"count":3,"entryA":32,"cueB":0},{"kind":"chain","bars":4,"count":1,"entryA":28,"cueB":4}]}"#.utf8))
        func names(_ w: [LabKnown.Way]) -> [String] { w.map { "\($0.kind) \($0.take?.kind ?? "-") \($0.take?.count ?? 0)" } }
        var e = try edit()
        let asPlayed = LabKnown.Take(e.plan)
        XCTAssertEqual(names(k.ways(chosen: nil, byHand: nil)), ["played swap 3", "played chain 1", "byRules - 0"])
        // Approved as it was played: the same row, now to the bar.
        var ways = k.ways(chosen: asPlayed, byHand: nil)
        XCTAssertEqual(names(ways), ["played swap 3", "played chain 1", "byRules - 0"])
        XCTAssertNotNil(ways[0].take?.exact)
        XCTAssertEqual(LabKnown.chosen(asPlayed, of: ways), 0)
        // Only the cut is another: it begins at the same bars, and is a version of its own.
        XCTAssertTrue(e.set(LabEdit.Cut(bars: 0.5, depth: .full)))
        let mine = LabKnown.Take(e.plan)
        ways = k.ways(chosen: mine, byHand: e.plan)
        XCTAssertEqual(names(ways), ["byHand swap 0", "played swap 3", "played chain 1", "byRules - 0"])
        XCTAssertEqual(LabKnown.chosen(mine, of: ways), 0)
        // Another one chosen, and mine is still there.
        ways = k.ways(chosen: asPlayed, byHand: e.plan)
        XCTAssertEqual(names(ways), ["byHand swap 0", "played swap 3", "played chain 1", "byRules - 0"])
        XCTAssertEqual(LabKnown.chosen(asPlayed, of: ways), 1)
        XCTAssertEqual(LabKnown.chosen(nil, of: ways), 3)
    }

    func testAMixMovedByHandIsFoundAgainByItsBars() throws {
        let e = try edit(), o = LabPlan.Options(fromBar: 0, floorBar: 8, setBpm: 126, hard: true)
        for bar in [32, 33] { // where the rules go too, and where they never would
            let p = try XCTUnwrap(LabKnown.Take(kind: "swap", bars: 8, entryA: bar, cueB: 0).plan(e.A, e.B, o))
            XCTAssertEqual([p.entryA, p.cueB, p.N, p.S, p.endA, p.deB], [bar, 0, 8, 8, bar + 9, 8])
            XCTAssertEqual(p.kill, 2)
        }
        XCTAssertNil(LabKnown.Take(kind: "swap", bars: 8, entryA: 70, cueB: 0).plan(e.A, e.B, o), "the song has no such bars any more")
    }

    func testFromItsStartAndLonger() throws {
        var e = try edit()
        XCTAssertTrue(e.last(4))
        XCTAssertTrue(e.come(in: .intro))
        XCTAssertTrue(e.last(16))
        XCTAssertEqual([e.plan.cueB, e.plan.N, e.plan.entryA], [0, 16, 24])
    }

    func testASnippetMixedAnotherWay() async throws {
        let a = set.track("one", 126), b = set.track("two", 126), mixer = LabMixer(sampleRate: LabSetTests.rate)
        func known(_ json: String) throws -> LabKnown {
            try JSONDecoder().decode(LabKnown.self, from: Data(#"{"id":"k","fromSongId":"one","toSongId":"two","fromTitle":"One","fromArtist":"Ana","toTitle":"Two","setBpm":126,"plays":3,"status":"proven","techniques":[{"kind":"swap","bars":8,"count":3,"entryA":32,"cueB":0},{"kind":"chain","bars":4,"count":1,"entryA":28,"cueB":4}]\#(json)}"#.utf8))
        }
        let pair = try known("")
        XCTAssertEqual(pair.from.title, "One")
        XCTAssertEqual(pair.techniques.map(\.count), [3, 1])
        var made: [LabSnippet] = []
        for take in [pair.techniques[0], pair.techniques[1], nil] { made.append(try await { let s = await LabSnippet.make(pair.mix(take), a, b, mixer, hard: true); return try XCTUnwrap(s) }()) }
        XCTAssertEqual(made.map { [$0.plan.entryA, $0.plan.cueB, $0.plan.N] }, [[32, 0, 8], [28, 4, 4], [32, 0, 8]])

        var e = try XCTUnwrap(made[0].edit)
        XCTAssertTrue(e.set(LabEdit.Cut(bars: 4, depth: .rise)))
        XCTAssertTrue(e.move(by: 4))
        let mine = await made[0].with(e.plan)
        XCTAssertEqual(mine.plan.entryA, 36)
        // One goes on where the other was.
        func listen(_ n: Int) -> Float {
            var l = [Float](repeating: 0, count: 800), r = l, top: Float = 0
            for _ in 0..<n { l.withUnsafeMutableBufferPointer { l in r.withUnsafeMutableBufferPointer { r in mixer.render(l.baseAddress!, r.baseAddress!, 800) } }; made[0].tick(); mine.tick(); top = max(top, l.map(abs).max() ?? 0) }
            return top
        }
        made[0].play()
        XCTAssertGreaterThan(listen(60), 0.05)
        let place = made[0].place
        mine.play(from: place, instead: made[0])
        XCTAssertFalse(made[0].isPlaying)
        XCTAssertGreaterThan(listen(20), 0.05)
        XCTAssertEqual(mine.place, place + 1, accuracy: 0.2)

        // Kept on the server with everything, it comes back the same.
        let take = LabKnown.Take(mine.plan), text = String(data: try JSONSerialization.data(withJSONObject: take.json), encoding: .utf8)!
        let back = try XCTUnwrap(known(#","preferred":\#(text)"#).preferred)
        XCTAssertTrue(back.isSame(as: take))
        XCTAssertEqual([back.exact?.kill, back.exact.map { Double($0.entryA) }], [4, 36])
        XCTAssertEqual(back.exact?.depth, .rise)
        XCTAssertFalse(back.isSame(as: LabKnown.Take(made[0].plan)))
        // And the set plays it so.
        let lab = set.set([a, b])
        lab.book = LabBook([try known(#","preferred":\#(text)"#)])
        lab.start(with: a.song)
        await set.until("it") { lab.next?.stage == .locked }
        XCTAssertEqual([lab.next?.plan?.entryA, lab.next.map { Int($0.plan?.kill ?? 0) }], [36, 4])
        XCTAssertEqual(lab.next?.how, .proven)
    }
}
