import XCTest
@testable import AIDJKit

final class BandMeterTests: XCTestCase {
    private func sine(_ hz: Double, amp: Float = 0.5, sr: Double = 44100, n: Int = 2048) -> [Float] {
        (0..<n).map { amp * Float(sin(2 * .pi * hz * Double($0) / sr)) }
    }

    private func settle(_ m: BandMeter, _ s: [Float], frames: Int = 10) -> Bands {
        var b = Bands()
        for f in 0..<frames { b = m.process(s, sampleRate: 44100, at: Double(f) / 60) }
        return b
    }

    func testSilenceIsStill() {
        let b = settle(BandMeter(), [Float](repeating: 0, count: 2048))
        XCTAssertEqual(b.level.max() ?? 1, 0, accuracy: 0.01)
        XCTAssertFalse(b.hit.contains(true))
    }

    func testEachToneLightsItsOwnBand() {
        for (i, hz) in [40.0, 90, 3000, 800, 9000].enumerated() {
            let b = settle(BandMeter(), sine(hz))
            let top = b.level.indices.max { b.level[$0] < b.level[$1] }
            XCTAssertEqual(top, i, "\(hz) Hz should light \(Bands.names[i]), got \(b.level)")
            XCTAssertGreaterThan(b.level[i], 0.6)
        }
    }

    func testAKickAfterQuietIsAHitOnceNotEveryFrame() {
        let m = BandMeter()
        _ = settle(m, sine(90, amp: 0.002), frames: 30)
        let first = m.process(sine(90), sampleRate: 44100, at: 1.0)
        XCTAssertTrue(first.hit[1])
        let held = m.process(sine(90), sampleRate: 44100, at: 1.0 + 1 / 60)
        XCTAssertFalse(held.hit[1], "a held note is not a new hit")
    }

    func testNoSoundSettles() {
        let m = BandMeter()
        _ = settle(m, sine(90))
        var b = Bands()
        for _ in 0..<40 { b = m.decay() }
        XCTAssertLessThan(b.kick, 0.01)
    }
}
