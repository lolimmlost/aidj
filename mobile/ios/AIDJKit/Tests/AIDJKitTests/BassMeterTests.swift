import XCTest
@testable import AIDJKit

final class BassMeterTests: XCTestCase {
    private let sr = 44100.0

    /// Runs `sound` (a function of seconds) through a meter and returns its level at every frame.
    private func run(_ m: BassMeter = BassMeter(), from: Double = 0, seconds: Double, fps: Double = 60,
                     _ sound: (Double) -> Double) -> [(t: Double, level: Double)] {
        (0..<Int(seconds * fps)).map { f in
            let t = from + Double(f) / fps
            let window = (0..<2048).map { Float(sound(t - Double(2047 - $0) / sr)) }
            return (t, m.process(window, sampleRate: sr, at: t))
        }
    }

    /// A note with a hard attack (10 ms). One that starts in no time at all is a click, and
    /// a click has bass in it.
    private func sine(_ hz: Double, _ amp: Double = 0.5) -> (Double) -> Double {
        { t in
            guard t >= 0 else { return 0 }
            return amp * min(1, t / 0.01) * sin(2 * Double.pi * hz * t)
        }
    }

    /// A kick at 120 BPM: a thump that drops from about 110 to 50 Hz and is gone in a quarter second.
    private func kicks(_ amp: Double = 0.7) -> (Double) -> Double {
        { t in
            guard t >= 0 else { return 0 }
            let b = t.truncatingRemainder(dividingBy: 0.5)
            let turns: Double = 50 * b + 2.4 * (1 - exp(-25 * b))
            let loud: Double = amp * exp(-14 * b)
            return loud * sin(2 * Double.pi * turns)
        }
    }

    func testOnlyBassMovesIt() {
        for hz in [250.0, 400, 1000, 3000, 9000] {
            let top = run(seconds: 1, sine(hz)).map(\.level).max() ?? 1
            XCTAssertLessThan(top, 0.05, "\(hz) Hz must not move the wave")
        }
        for hz in [35.0, 50, 80, 100] {
            let top = run(seconds: 1, sine(hz)).map(\.level).max() ?? 0
            XCTAssertGreaterThan(top, 0.8, "\(hz) Hz should swell it")
        }
    }

    func testVocalsAndHatsOverKicksChangeNothing() {
        let alone = run(seconds: 4, kicks())
        let mixed = run(seconds: 4) { [kicks = kicks()] t in
            let w: Double = 2 * Double.pi * t
            let voice: Double = 0.3 * sin(440 * w)
            let hats: Double = 0.2 * sin(3000 * w) + 0.1 * sin(9000 * w)
            return kicks(t) + voice + hats
        }
        for (a, b) in zip(alone, mixed) { XCTAssertEqual(a.level, b.level, accuracy: 0.05, "at \(a.t)") }
    }

    func testEachKickSwellsAndFallsBackBeforeTheNext() {
        let levels = run(seconds: 6, kicks()).filter { $0.t >= 2 }
        for beat in 4..<11 {
            let one = levels.filter { $0.t >= Double(beat) * 0.5 && $0.t < Double(beat + 1) * 0.5 }.map(\.level)
            XCTAssertGreaterThan(one.max() ?? 0, 0.7, "beat \(beat) should swell")
            XCTAssertLessThan(one.min() ?? 1, 0.25, "beat \(beat) should fall back to the rim")
        }
    }

    func testAHeldNoteEasesOff() {
        let l = run(seconds: 4, sine(50)).map(\.level)
        XCTAssertGreaterThan(l.max() ?? 0, 0.9)
        XCTAssertLessThan(l.last ?? 1, 0.6, "a held note must not keep the wave fully open")
    }

    func testAQuietSongMovesLikeALoudOne() {
        let loud = run(seconds: 4, kicks(0.8)).filter { $0.t > 2 }.map(\.level).max() ?? 0
        let quiet = run(seconds: 4, kicks(0.2)).filter { $0.t > 2 }.map(\.level).max() ?? 0
        XCTAssertEqual(loud, quiet, accuracy: 0.1)
    }

    func testRumbleIsNotBlownUp() {
        let top = run(seconds: 2, sine(45, 0.004)).map(\.level).max() ?? 1
        XCTAssertLessThan(top, 0.1)
    }

    func testTopHzNarrowsWhatCounts() {
        let sub = BassMeter()
        sub.topHz = 60
        // (Its attack leaks a little lower for a moment.)
        XCTAssertLessThan(run(sub, seconds: 1, sine(110)).filter { $0.t > 0.6 }.map(\.level).max() ?? 1, 0.1)
        XCTAssertGreaterThan(run(BassMeter(), seconds: 1, sine(110)).map(\.level).max() ?? 0, 0.8)
    }

    func testSlowerFallTakesLonger() {
        func after(_ fall: Double) -> Double {
            let m = BassMeter()
            m.fall = fall
            _ = run(m, seconds: 0.3, sine(60))
            return (0..<12).map { m.rest(at: 0.3 + Double($0) / 60) }.last ?? 0
        }
        XCTAssertLessThan(after(0.1), after(0.4))
    }

    func testSettlesToStillWithoutSound() {
        let m = BassMeter()
        _ = run(m, seconds: 1, sine(60))
        for f in 0..<120 { m.rest(at: 1 + Double(f) / 60) }
        XCTAssertEqual(m.level, 0)
    }

    func testTheSameAtAnyFrameRate() {
        let at60 = run(seconds: 4, fps: 60, kicks()).filter { $0.t > 2 }.map(\.level).max() ?? 0
        let at30 = run(seconds: 4, fps: 30, kicks()).filter { $0.t > 2 }.map(\.level).max() ?? 0
        XCTAssertEqual(at60, at30, accuracy: 0.12)
    }
}
