import XCTest
@testable import AIDJKit

/// The Lab's mixer against Chrome's: two made-up transitions, and every 331st sample of what the web Lab makes of them
/// (tools/lab-parity writes mobile/ios/fixtures/lab-mix.json).
final class LabMixTests: XCTestCase {
    private struct Case: Decodable {
        struct Placed: Decodable { let tEntry, barSec, barSecB, bWhen, bOffset, bRate: Double }
        let name: String, bpmA, bpmB, keyA, keyB, rateA, trimB, from, seconds: Double, plan: LabPlan, placed: Placed, late: Int, every: Int, heard: [Double]
    }

    /// As tools/lab-parity/page.ts makes it.
    private func song(_ seconds: Double, bpm: Double, key: Double) -> LabSound {
        let sr = 44100.0, n = Int(seconds * sr), beat = 60 / bpm, turn = 2 * Double.pi
        var l = [Int16](repeating: 0, count: n), r = l
        func s16(_ x: Double) -> Int16 { Int16(max(-32768, min(32767, (x * 32768 + 0.5).rounded(.down)))) }
        for i in 0..<n {
            let t = Double(i) / sr, since = t - (t / beat).rounded(.down) * beat, off = since - beat / 2
            let noise = Double((i * 1103515245 + 12345) % 2147483648) / 1073741824 - 1
            var both: Double = 0.6 * exp(-since * 18) * sin(turn * 55 * since)
            if since < 0.003 { both += 0.2 * noise }
            both += 0.22 * sin(turn * key * t / 4) * min(1, since * 8)
            let hats: Double = off >= 0 ? 0.12 * exp(-off * 60) * noise : 0
            l[i] = s16(both + hats + 0.14 * sin(turn * key * t))
            r[i] = s16(both - hats * 0.6 + 0.14 * sin(turn * key * 1.5 * t))
        }
        return LabSound(sampleRate: sr, left: l, right: r)
    }

    func testItSoundsAsInChrome() throws {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../fixtures/lab-mix.json")
        for c in try JSONDecoder().decode([Case].self, from: Data(contentsOf: file)) {
            let sr = 48000.0, p = c.placed, entry = p.tEntry * sr, mixer = LabMixer(sampleRate: sr)
            // Chrome's way to read between two samples, and to begin on a whole one. The app itself does better.
            let a = LabDeck(song(c.from + c.seconds * 1.1, bpm: c.bpmA, key: c.keyA), rate: Double(Float(c.rateA)), begins: 0, from: c.from, sampleRate: sr, straight: true)
            let b = LabDeck(song(p.bOffset + c.seconds * 1.1, bpm: c.bpmB, key: c.keyB), rate: Double(Float(p.bRate)), begins: (p.bWhen * sr).rounded(),
                            from: (p.bOffset * 44100).rounded() / 44100, sampleRate: sr, trim: c.trimB, coming: .coming(c.plan, at: entry, bar: p.barSecB * sr), straight: true)
            mixer.play(LabScore([.init(a, going: .going(c.plan, at: entry, bar: p.barSec * sr)), .init(b)]))
            let n = Int(c.seconds * sr)
            var l = [Float](repeating: 0, count: n), r = l
            l.withUnsafeMutableBufferPointer { l in
                r.withUnsafeMutableBufferPointer { r in
                    for i in stride(from: 0, to: n, by: 471) { mixer.render(l.baseAddress! + i, r.baseAddress! + i, min(471, n - i)) }
                }
            }
            var apart = 0.0, all = 0.0
            for k in 0..<c.heard.count / 2 {
                let i = 48000 + k * c.every - c.late
                for (mine, web) in [(l[i], c.heard[2 * k]), (r[i], c.heard[2 * k + 1])] { apart += pow(Double(mine) - web, 2); all += web * web }
            }
            XCTAssertLessThan(10 * log10(apart / all), -40, c.name)
        }
    }
}
