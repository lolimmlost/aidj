import XCTest
@testable import AIDJKit

/// The DJ Lab goes by the same rules here and on the web: both go through the same made-up songs, and what the web makes
/// of them is in mobile/ios/fixtures/lab.json (written by src/lib/dj-lab/__tests__/ios-lab.test.ts).
final class LabTests: XCTestCase {
    private struct Case: Decodable {
        struct Song: Decodable {
            struct Tags: Decodable { let id, title, artist: String; let duration: Double }
            let song: Tags, analysis: LabAnalysis, liked: Bool
        }
        struct Plan: Decodable { let a: Int, b: Int, o: LabPlan.Options, plan: LabPlan?, gains: [[Double]] }
        struct Curve: Decodable { let of: Int, length: Int, sum: Double }
        struct Pick: Decodable {
            struct Thumb: Decodable { struct Ref: Decodable { let id, title, artist: String }; let a, b: Ref, thumb: String }
            struct Last: Decodable { let dir: String, since: Int }
            struct Ranked: Decodable {
                let id: String, score: Double
                init(from decoder: Decoder) throws { var c = try decoder.unkeyedContainer(); (id, score) = (try c.decode(String.self), try c.decode(Double.self)) }
            }
            struct Picked: Decodable { let id: String, why: String }
            let now: Int, setBpm: Double, window: LabPick.Window, played: [String], last: Last?, thumbs: [Thumb], proven: [String]?, ranked: [Ranked], jumps: [String], pick: Picked?
        }
        struct Lock: Decodable { struct Found: Decodable { let shift, drift: Double, p90Ms: Double?, points: Int, verified: Bool }; let bpmA, bpmB, late, off, overlap: Double, lock: Found }
        struct Take: Decodable { let a, b: Int, take: LabKnown.Take, recipe: LabRecipe, o: LabPlan.Options, plan: LabPlan? }
        struct Replays: Decodable { struct Stopped: Decodable { let from: Int, fromBar: Int? }; let set: LabSavedSet, sets: [LabSavedSet], stopped: Stopped? }
        let songs: [Song], plans: [Plan], curves: [Curve], picks: [Pick], locks: [Lock], takes: [Take], replays: [Replays]
    }

    private static let all: Case = {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../fixtures/lab.json")
        return try! JSONDecoder().decode(Case.self, from: Data(contentsOf: file))
    }()
    private var all: Case { Self.all }

    func testEveryTransitionIsPlannedAsOnTheWeb() {
        XCTAssertGreaterThan(all.plans.count, 200)
        for (i, c) in all.plans.enumerated() {
            let A = all.songs[c.a].analysis, own = all.songs[c.b].analysis, fitted = own.fitted(to: c.o.setBpm)
            let far = abs(c.o.setBpm / fitted.bpm - 1) > LabPick.maxStretch
            var plan = far ? LabPlan.jump(A, own, c.o) : LabPlan.make(A, fitted, c.o)
            if let hold = c.plan?.hold { plan?.hold = hold } // set later, by whether the beats lock
            XCTAssertEqual(plan, c.plan, "case \(i)")
            guard plan == c.plan, let plan else { continue }
            for g in c.gains {
                let x = plan.coming(g[0]), y = plan.going(g[0])
                for (mine, web) in zip([x.lo, x.mid, x.hi, y.lo, y.mid, y.hi], g.dropFirst()) { XCTAssertEqual(mine, web, accuracy: 1e-9, "case \(i) at bar \(g[0])") }
            }
        }
        for c in all.curves {
            let plan = all.plans[c.of].plan!, curve = LabPlan.curve({ plan.going($0).lo }, 0, Double(plan.N + 1))
            XCTAssertEqual(curve.count, c.length)
            XCTAssertEqual(curve.reduce(0) { $0 + Double($1) }, c.sum, accuracy: 1e-3)
        }
    }

    func testTheNextSongIsTheWebs() {
        let pool = all.songs.map { s in
            LabPick.Song(AIDJSong(id: s.song.id, title: s.song.title, artist: s.song.artist, duration: s.song.duration, starred: s.liked), s.analysis)
        }
        for (i, c) in all.picks.enumerated() {
            let now = pool[c.now], played = Set(c.played)
            let last = c.last.flatMap { l in LabPick.LastJump([.init(fromBpm: 100, toBpm: l.dir == "up" ? 120 : 80, fadeB: 1)] + [LabPlan.Jump?](repeating: nil, count: l.since)) }
            func ref(_ r: Case.Pick.Thumb.Ref) -> LabThumb.Song { .init(id: r.id, title: r.title, artist: r.artist) }
            let thumbs = c.thumbs.map { LabThumb(from: ref($0.a), to: ref($0.b), up: $0.thumb == "up") }
            let ranked = LabPick.rank(after: now, pool, setBpm: c.setBpm, played: played, window: c.window)
            XCTAssertEqual(ranked.map(\.song.id), c.ranked.map(\.id), "case \(i)")
            for (mine, web) in zip(ranked, c.ranked) { XCTAssertEqual(mine.score, web.score, accuracy: 1e-9, "case \(i)") }
            XCTAssertEqual(LabPick.rankJumps(after: now, pool, setBpm: c.setBpm, played: played, last: last).map(\.song.id), c.jumps, "case \(i)")
            let pick = LabPick.auto(after: now, pool, setBpm: c.setBpm, played: played, window: c.window, last: last, thumbs: thumbs, proven: c.proven ?? [])
            XCTAssertEqual(pick?.song.id, c.pick?.id, "case \(i)")
            XCTAssertEqual(pick?.why.rawValue, c.pick?.why, "case \(i)")
        }
    }

    func testAMixYouChoseIsAskedForAsOnTheWeb() {
        XCTAssertGreaterThan(all.takes.count, 100)
        for (i, c) in all.takes.enumerated() {
            let A = all.songs[c.a].analysis, B = all.songs[c.b].analysis.fitted(to: c.o.setBpm), recipe = c.take.recipe(into: B)
            XCTAssertEqual(recipe, c.recipe, "case \(i)")
            var o = c.o
            o.recipe = recipe
            XCTAssertEqual(LabPlan.make(A, B, o), c.plan, "case \(i)")
        }
    }

    func testAReplayStoppedWhereTheWebSaysItDid() {
        XCTAssertGreaterThan(all.replays.filter { $0.stopped != nil }.count, 10)
        for (i, c) in all.replays.enumerated() {
            let mine = c.set.stopped(in: c.sets)
            XCTAssertEqual(mine?.at, c.stopped?.from, "case \(i)")
            XCTAssertEqual(mine?.fromBar, c.stopped?.fromBar, "case \(i)")
        }
    }

    /// Kicks on every beat and a little noise between them, as the web's test makes them.
    static func beats(_ seconds: Double, _ rate: Double, bpm: Double, at start: Double) -> [Float] {
        let beat = 60 / bpm
        return (0..<Int(seconds * rate)).map { i in
            let t = Double(i) / rate - start
            guard t >= 0 else { return 0 }
            let since = t - (t / beat).rounded(.down) * beat, off = since - beat / 2
            let noise = Double((i * 1103515245 + 12345) % 2147483648) / 1073741824 - 1
            var x: Double = 0.7 * exp(-since * 25) * sin(2 * Double.pi * 55 * since)
            if since < 0.004 { x += 0.3 * noise }
            if off >= 0, off < 0.02 { x += 0.1 * noise }
            return Float(x)
        }
    }

    func testTwoBeatsLockAsOnTheWeb() {
        for c in all.locks {
            let rate = 22050.0, a = LabLock.Side(x: Self.beats(20, rate, bpm: c.bpmA, at: 0.5), sampleRate: rate, start: 0.5 + 60 / c.bpmA * 4, rate: 1.01)
            let b = LabLock.Side(x: Self.beats(20, rate, bpm: c.bpmB, at: 0.5 + c.late), sampleRate: rate, start: 0.5 + 60 / c.bpmB * 4, rate: c.bpmA * 1.01 / c.bpmB * c.off)
            let lock = LabLock.measure(a, b, overlap: c.overlap)
            XCTAssertEqual(lock.shift, c.lock.shift, accuracy: 2e-5) // 0.02 ms
            XCTAssertEqual(lock.drift, c.lock.drift, accuracy: 2e-6)
            XCTAssertEqual(lock.p90Ms ?? -1, c.lock.p90Ms ?? -1, accuracy: 0.02)
            XCTAssertEqual(lock.points, c.lock.points)
            XCTAssertEqual(lock.verified, c.lock.verified)
        }
    }
}
