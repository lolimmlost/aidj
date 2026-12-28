import XCTest
@testable import AIDJKit

/// The beats of a whole song as one straight line. Fed by hand: what the ears would report.
final class SongGridTests: XCTestCase {
    private struct Reported {
        var seconds = 120.0
        var kicks: [Double] = [], snares: [Double] = []
        /// The beat the ear believes in at a time.
        var ear: (Double) -> (bpm: Double, beat: Double)? = { _ in nil }
        /// How loud everything is.
        var loud: (Double) -> Float = { _ in 1 }

        var finder: GridFinder {
            var f = GridFinder()
            for i in 0..<Int(seconds * 60) {
                let t = Double(i) / 60
                var h = Heard()
                if let e = ear(t) { h.bpm = e.bpm; h.beat = e.beat }
                f.add(h, spectrum: [Float](repeating: loud(t), count: GridFinder.bands), at: t)
            }
            for t in kicks where t < seconds { f.add(.kick, at: t) }
            for t in snares where t < seconds { f.add(.snare, at: t) }
            return f
        }
    }

    /// 0...1, the same ones every time.
    private func dice(_ n: Int) -> Double { let x = sin(Double(n) * 12.9898) * 43758.5453; return x - x.rounded(.down) }

    private func beats(_ bpm: Double, from first: Double, to end: Double) -> [Double] { Array(stride(from: first, to: end, by: 60 / bpm)) }

    /// How far from a whole number.
    private func off(_ x: Double) -> Double { abs(x - x.rounded()) }

    func testOneLineWhereTheEarSlips() throws {
        let p = 60 / 126.0, kicks = beats(126, from: 0.2, to: 120)
        let song = Reported(kicks: kicks.enumerated().map { $1 + 0.006 * (dice($0) - 0.5) }) { t in
            // Another tempo in the intro, half a beat off for a while, and leaning at the end.
            if t < 20 { return (94.5, (t - 0.2) / p * 0.75) }
            if t > 50, t < 62 { return (126.4, (t - 0.2) / p + 0.5) }
            return (125.8, (t - 0.2) / p + (t > 100 ? 0.08 : 0))
        }
        let grid = try XCTUnwrap(song.finder.find())
        XCTAssertEqual(grid.bpm, 126, accuracy: 0.01)
        for t in kicks { XCTAssertLessThan(off(grid.beat(at: t)), 0.02) }
        // One count, no jumps.
        XCTAssertEqual(grid.beat(at: 110) - grid.beat(at: 10), 100 / p, accuracy: 0.01)
    }

    func testPlayedByHandThereIsNone() {
        // From 117 to 123 and back, as a band might over two minutes.
        var kicks = [0.3], count = [0.0]
        while let last = kicks.last, last < 120 { kicks.append(last + 60 / (120 + 3 * sin(last / 19))); count.append(count[count.count - 1] + 1) }
        let song = Reported(kicks: kicks) { t in
            let i = max(0, (kicks.firstIndex { $0 > t } ?? kicks.count - 1) - 1), p = kicks[i + 1] - kicks[i]
            return (60 / p, count[i] + (t - kicks[i]) / p)
        }
        XCTAssertNil(song.finder.find())
    }

    func testNotFromAFewKicks() {
        let p = 60 / 126.0
        XCTAssertNil(Reported(seconds: 10, kicks: beats(126, from: 0.2, to: 10)) { (126, ($0 - 0.2) / p) }.finder.find())
        XCTAssertNil(GridFinder().find())
    }

    func testAWholeNumberIsASignOfAMachine() {
        // Kicks so loose that it could be anybody.
        func song(_ bpm: Double) -> GridFinder {
            Reported(kicks: beats(bpm, from: 0.2, to: 120).enumerated().map { $1 + 0.09 * (dice($0) - 0.5) }) { (bpm, ($0 - 0.2) * bpm / 60) }.finder
        }
        XCTAssertNotNil(song(128).find())
        XCTAssertNil(song(128.4).find())
    }

    func testHipHopAtTwiceItsTempo() throws {
        // 87 beats a minute with the snare on 2 and 4, taken for 174.
        let p = 60 / 87.0, first = 0.3
        func at(_ beat: Double) -> Double { first + beat * p }
        var song = Reported { t in (174, (t - first) / p * 2) }
        for bar in stride(from: 0.0, to: 170, by: 4) { song.kicks += [at(bar), at(bar + 1.5), at(bar + 2.5)] }
        for beat in stride(from: 1.0, to: 170, by: 2) { song.snares.append(at(beat)) }
        let grid = try XCTUnwrap(song.finder.find())
        XCTAssertEqual(grid.bpm, 87, accuracy: 0.01)
        for t in song.snares { XCTAssertLessThan(off(grid.beat(at: t)), 0.02) }
        // Drum and bass is that fast: a snare on every other beat.
        song.snares = []
        for beat in stride(from: 0.5, to: 170, by: 1) { song.snares.append(at(beat)) }
        XCTAssertEqual(try XCTUnwrap(song.finder.find()).bpm, 174, accuracy: 0.02)
    }

    /// A house beat that gets louder or quieter where a new part of the song begins.
    private func parts(_ starts: [Int], first: Double = 0.4) -> (song: Reported, at: (Int) -> Double) {
        let p = 60 / 124.0, at = { (n: Int) in first + Double(n) * p }
        return (Reported(seconds: 150, kicks: beats(124, from: first, to: 150), ear: { (124, ($0 - first) / p) },
                         loud: { t in starts.filter { at($0) <= t + 0.01 }.count % 2 == 0 ? 1 : 0.05 }), at)
    }

    func testABarBeginsWhereTheSongChanges() throws {
        // Two beats of a pick-up before the first bar.
        let (song, at) = parts([34, 66, 98, 162, 226, 258])
        let grid = try XCTUnwrap(song.finder.find())
        XCTAssertEqual(grid.parts.count, 1)
        for n in [2, 34, 66, 98, 162, 226, 258] { XCTAssertEqual(grid.beat(at: at(n)).rounded().truncatingRemainder(dividingBy: 32), 0) }
    }

    func testTheCountStartsOverWhereTheSongDoes() throws {
        // Two beats are missing at 160: from there everything is that much earlier.
        let (song, at) = parts([32, 64, 96, 128, 158, 190, 206, 222, 238, 254])
        let grid = try XCTUnwrap(song.finder.find())
        for n in [32, 64, 96, 128, 158, 190, 222, 254] { XCTAssertEqual(grid.beat(at: at(n)).rounded().truncatingRemainder(dividingBy: 16), 0, "at beat \(n)") }
        // It goes on by more there, never back.
        var last = -1.0
        for t in stride(from: 0.0, to: 150, by: 0.05) {
            XCTAssertGreaterThan(grid.beat(at: t), last)
            last = grid.beat(at: t)
        }
    }

    func testNothingBeforeIsLostWhenMoreIsKnown() throws {
        // A loose part in the middle isn't enough to give a line up that was there.
        let p = 60 / 126.4, kicks = beats(126.4, from: 0.2, to: 120)
        let loose = Reported(kicks: kicks.enumerated().map { $1 + ($1 > 30 && $1 < 100 ? 0.12 : 0.006) * (dice($0) - 0.5) }) { (126.4, ($0 - 0.2) / p) }.finder
        XCTAssertNil(loose.find())
        let grid = SongGrid(period: p, zero: 0.2)
        XCTAssertEqual(try XCTUnwrap(loose.find(after: grid)).bpm, 126.4, accuracy: 0.05)
    }
}
