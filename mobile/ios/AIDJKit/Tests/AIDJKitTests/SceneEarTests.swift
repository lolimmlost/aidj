import XCTest
@testable import AIDJKit

/// Made-up songs, see drum-hits.json.
enum DrumSongs {
    struct Song: Decodable {
        struct Note: Decodable { let at, hz: Double }
        struct Hits: Decodable, Equatable { let bpm: Double?; let kicks: [Double]; let sub, snare, vocal, hats: [Int] }
        var name = ""
        var bpm = 120.0, seconds = 16.0
        var kick: [Double] = [], snare: [Double] = [], hats: [Double] = []
        var bass: [Note] = []
        var pad = 0.0
        var hits = Hits(bpm: nil, kicks: [], sub: [], snare: [], vocal: [], hats: [])
    }
    struct File: Decodable { let songs: [Song] }

    static let rate = 44100.0

    static let file: File = {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try! JSONDecoder().decode(File.self, from: Data(contentsOf: root.appendingPathComponent("fixtures/drum-hits.json")))
    }()

    /// The same lines as `play` in native-ear.test.ts: every number has to come out alike.
    static func play(_ song: Song) -> [Float] {
        let beat: Double = 60 / song.bpm, turn: Double = 2 * Double.pi
        var out = [Float](repeating: 0, count: Int(song.seconds * rate))
        var seed = 7, last = 0.0
        for i in out.indices {
            seed = (seed * 16807) % 2147483647
            let hiss: Double = Double(seed) / 2147483647 * 2 - 1
            let sizzle: Double = hiss - last // the same noise without its low end
            last = hiss
            let t: Double = Double(i) / rate
            let inBar: Double = t.truncatingRemainder(dividingBy: 4 * beat)
            func since(_ at: Double) -> Double { let s = inBar - at * beat; return s >= 0 ? s : s + 4 * beat }
            var v: Double = 0.004 * hiss
            for at in song.kick {
                let s = since(at)
                if s < 0.4 {
                    let sweep: Double = 55 * s + 2.2 * (1 - exp(-s * 30))
                    v += 0.8 * exp(-s * 10) * min(1, s / 0.002) * sin(turn * sweep)
                }
                if s < 0.004 { v += 0.1 * hiss * (1 - s / 0.004) }
            }
            for at in song.snare {
                let s = since(at)
                if s < 0.25 { v += 0.34 * exp(-s * 22) * min(1, s / 0.001) * (hiss + 0.7 * sin(turn * 200 * s)) }
            }
            for at in song.hats {
                let s = since(at)
                if s < 0.08 { v += 0.12 * exp(-s * 70) * sizzle }
            }
            for n in song.bass {
                let s = since(n.at)
                if s < 0.3 { v += 0.3 * min(1, s / 0.01) * exp(-s * 6) * sin(turn * n.hz * s) }
            }
            if song.pad > 0 {
                let chord: Double = sin(turn * 440 * t) + sin(turn * 554.4 * t) + sin(turn * 659.3 * t)
                v += song.pad * 0.12 * chord
            }
            out[i] = Float(v)
        }
        return out
    }
}

/// What the visualizer scenes hear.
final class SceneEarTests: XCTestCase {
    private typealias Song = DrumSongs.Song
    private static let rate = DrumSongs.rate, file = DrumSongs.file
    private func play(_ song: Song) -> [Float] { DrumSongs.play(song) }

    // MARK: The same hits as the web

    func testFindsWhatTheWebFinds() {
        for song in Self.file.songs {
            let sound = play(song)
            let kicks = KickDetector(sampleRate: Self.rate), bands = BandTracker()
            var found: [Double] = [], hits: [BandTracker.Band: [Int]] = [:], fed = 0, f = 0
            while Int(Double(f) * Self.rate / 60) <= sound.count {
                let end = Int(Double(f) * Self.rate / 60)
                kicks.process(Array(sound[fed..<end]))
                fed = end
                let new = kicks.takeHits()
                found += new.map { ($0 * 1000).rounded() / 1000 }
                let from = end - BandTracker.window
                let window = from >= 0 ? Array(sound[from..<end]) : [Float](repeating: 0, count: -from) + sound[0..<end]
                bands.process(window, sampleRate: Self.rate, dt: 1.0 / 60, kick: !new.isEmpty)
                for b in BandTracker.Band.allCases where bands[b].hit { hits[b, default: []].append(f) }
                f += 1
            }
            XCTAssertEqual(found, song.hits.kicks, "kicks of \(song.name)")
            XCTAssertEqual(kicks.bpm.map { ($0 * 10).rounded() / 10 }, song.hits.bpm, "tempo of \(song.name)")
            XCTAssertEqual(hits[.sub] ?? [], song.hits.sub, "sub of \(song.name)")
            XCTAssertEqual(hits[.snare] ?? [], song.hits.snare, "snare of \(song.name)")
            XCTAssertEqual(hits[.vocal] ?? [], song.hits.vocal, "voice of \(song.name)")
            XCTAssertEqual(hits[.hats] ?? [], song.hits.hats, "hats of \(song.name)")
        }
    }

    // MARK: What the phone adds

    private struct Run {
        var kicks: [Double] = [], snares: [(at: Double, beatOfBar: Int?)] = [], bass: [Double] = []
        var last = Heard()
        var bpmAt: Double?
        var stepsBack = 0
    }

    private func run(_ ear: SceneEar, _ sound: [Float], from: Int = 0, to: Int? = nil) -> Run {
        var r = Run()
        r.last = ear.heard
        let to = to ?? sound.count
        var fed = from
        while fed + 735 <= to {
            let end = fed + 735, start = end - BandTracker.window
            let window = start >= 0 ? Array(sound[start..<end]) : [Float](repeating: 0, count: -start) + sound[0..<end]
            ear.hear(window: window, fresh: Array(sound[fed..<end]), sampleRate: Self.rate, dt: 1.0 / 60)
            fed = end
            let h = ear.heard, t = Double(end) / Self.rate
            if h.kick.hits > r.last.kick.hits { r.kicks.append(t) }
            if h.snare.hits > r.last.snare.hits { r.snares.append((t, h.beat.map { Int($0.rounded()) % 4 })) }
            if h.bass.hits > r.last.bass.hits { r.bass.append(t) }
            if h.bpm != nil, r.bpmAt == nil { r.bpmAt = t }
            if let b = h.beat, let l = r.last.beat, b < l - 1e-9 { r.stepsBack += 1 }
            r.last = h
        }
        return r
    }

    private var house: Song { Self.file.songs[0] }
    private var hipHop: Song { Self.file.songs[1] }

    /// The share of `times` that are within 60 ms of one of the bar's `places` (in beats).
    private func share(_ times: [Double], on places: [Double], bpm: Double) -> Double {
        let beat = 60 / bpm
        let near = times.filter { t in
            places.contains { p in
                let x = (t - p * beat) / (4 * beat)
                return abs(x - x.rounded()) * 4 * beat < 0.06
            }
        }
        return times.isEmpty ? 0 : Double(near.count) / Double(times.count)
    }

    func testAKickOffTheBeatDoesNotSpoilTheTempo() throws {
        // The detector alone takes this one for another tempo and drops most of the kicks.
        var song = hipHop
        song.seconds = 36
        XCTAssertGreaterThan(abs(try XCTUnwrap(song.hits.bpm) - 90), 10)
        let r = run(SceneEar(), play(song))
        XCTAssertEqual(try XCTUnwrap(r.last.bpm), 90, accuracy: 1)
        let late = r.kicks.filter { $0 > 20 }
        XCTAssertGreaterThan(late.count, 12, "16 s of three kicks a bar are 18")
        XCTAssertGreaterThan(share(late, on: song.kick, bpm: 90), 0.9)
    }

    func testTheBassOffTheBeatIsNoKick() throws {
        let r = run(SceneEar(), play(house))
        XCTAssertEqual(try XCTUnwrap(r.last.bpm), 124, accuracy: 0.5)
        let kicks = r.kicks.filter { $0 > 7 }, bass = r.bass.filter { $0 > 7 }
        XCTAssertEqual(share(kicks, on: house.kick, bpm: 124), 1, accuracy: 0.001)
        XCTAssertGreaterThan(kicks.count, 16)
        XCTAssertGreaterThan(share(bass, on: house.bass.map(\.at), bpm: 124), 0.9)
        XCTAssertGreaterThan(bass.count, 12)
    }

    func testTheSnareIsOnTwoAndFourAndTheBeatNeverStepsBack() {
        let r = run(SceneEar(), play(house))
        let late = r.snares.filter { $0.at > 11 }
        XCTAssertGreaterThan(late.count, 4)
        for s in late { XCTAssertTrue(s.beatOfBar == 1 || s.beatOfBar == 3, "a snare on beat \((s.beatOfBar ?? -2) + 1)") }
        XCTAssertLessThanOrEqual(r.stepsBack, 1, "only when it learns where 2 and 4 are")
    }

    func testNoTempoWithoutABeat() {
        XCTAssertNil(run(SceneEar(), play(Self.file.songs[2])).bpmAt)
    }

    func testCalmComesAfterTheKickAndGoesWithIt() {
        var quiet = house
        quiet.kick = []
        quiet.seconds = 6
        let song = play(house), pause = play(quiet)
        let ear = SceneEar()
        XCTAssertLessThan(run(ear, song).last.calm, 0.1)
        XCTAssertGreaterThan(run(ear, pause).last.calm, 0.8)
        XCTAssertLessThan(run(ear, song, to: 88200).last.calm, 0.1)
    }

    func testTakesTheBeatOfAnEarFurtherOn() throws {
        let sound = play(house), ear = SceneEar(), scout = SceneEar()
        _ = run(scout, sound, to: Int(12 * Self.rate))
        XCTAssertTrue(scout.knowsTheBeat)
        _ = run(ear, sound, to: 735)
        XCTAssertFalse(ear.knowsTheBeat)
        ear.learn(from: scout)
        let r = run(ear, sound, from: 735)
        XCTAssertEqual(try XCTUnwrap(r.bpmAt), 0, accuracy: 0.05)
        XCTAssertEqual(try XCTUnwrap(r.last.bpm), 124, accuracy: 0.5)
        // The very first kicks as well, and it knows which beat is which.
        XCTAssertGreaterThan(r.kicks.filter { $0 < 5 }.count, 7)
        XCTAssertEqual(share(r.kicks, on: house.kick, bpm: 124), 1, accuracy: 0.001)
        for s in r.snares where s.at > 2 { XCTAssertTrue(s.beatOfBar == 1 || s.beatOfBar == 3, "a snare on beat \((s.beatOfBar ?? -2) + 1)") }
        XCTAssertEqual(r.stepsBack, 0)
    }

    func testSaysWhenAHitBegan() {
        let ear = SceneEar(ahead: true), sound = play(house)
        var kicks: [Double] = [], fed = 0
        while fed + 735 <= sound.count {
            let end = fed + 735, start = end - BandTracker.window
            ear.hear(window: start >= 0 ? Array(sound[start..<end]) : [Float](repeating: 0, count: -start) + sound[0..<end],
                     fresh: Array(sound[fed..<end]), sampleRate: Self.rate, dt: 1.0 / 60)
            fed = end
            kicks += ear.newHits.filter { $0.sound == .kick }.map(\.at)
        }
        let beat = 60 / house.bpm
        XCTAssertGreaterThan(kicks.count, 20)
        for t in kicks { XCTAssertEqual(t - (t / beat).rounded() * beat, 0.004, accuracy: 0.012, "a kick at \(t)") }
    }

    func testSettlesWithoutSoundAndForgetsTheTempoOfTheLastSong() {
        let ear = SceneEar()
        _ = run(ear, play(house))
        let hits = ear.heard.kick.hits
        for _ in 0..<90 { ear.rest(dt: 1.0 / 60) }
        XCTAssertLessThan(ear.heard.kick.level, 0.05)
        XCTAssertLessThan(ear.heard.energy, 0.05)
        XCTAssertNil(ear.heard.beat)
        ear.newSong()
        XCTAssertNil(ear.heard.bpm)
        _ = run(ear, play(hipHop), to: 88200)
        XCTAssertGreaterThanOrEqual(ear.heard.kick.hits, hits, "hits only go up")
    }

    func testAnotherSampleRateKeepsCounting() {
        let ear = SceneEar()
        _ = run(ear, play(house), to: 300_000)
        let before = ear.heard
        let window = [Float](repeating: 0.01, count: 2048)
        ear.hear(window: window, fresh: window, sampleRate: 48000, dt: 1.0 / 60)
        XCTAssertGreaterThanOrEqual(ear.heard.bass.hits, before.bass.hits)
        XCTAssertGreaterThanOrEqual(ear.heard.kick.hits, before.kick.hits)
    }
}
