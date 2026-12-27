import Accelerate
import Foundation

// See README.md: plays what Chrome played with the app's mixer, and says how far apart the two are.
struct Case: Decodable {
    struct Placed: Decodable { let tEntry, barSec, barSecB, bWhen, bOffset, bRate, tEnd: Double }
    let name: String, bpmA, bpmB, keyA, keyB, rateA, trimB, from, seconds: Double, plan: LabPlan, dry: Bool?, placed: Placed
}
func song(_ seconds: Double, _ sr: Double, bpm: Double, key: Double) -> LabSound {
    let n = Int(seconds * sr), beat = 60 / bpm, turn = 2 * Double.pi
    var l = [Int16](repeating: 0, count: n), r = l
    func s16(_ x: Double) -> Int16 { Int16(max(-32768, min(32767, (x * 32768 + 0.5).rounded(.down)))) }
    for i in 0..<n {
        let t = Double(i) / sr, since = t - (t / beat).rounded(.down) * beat, off = since - beat / 2
        let noise = Double((i * 1103515245 + 12345) % 2147483648) / 1073741824 - 1
        var both = 0.6 * exp(-since * 18) * sin(turn * 55 * since)
        if since < 0.003 { both += 0.2 * noise }
        both += 0.22 * sin(turn * key * t / 4) * min(1, since * 8)
        let hats = off >= 0 ? 0.12 * exp(-off * 60) * noise : 0
        l[i] = s16(both + hats + 0.14 * sin(turn * key * t))
        r[i] = s16(both - hats * 0.6 + 0.14 * sin(turn * key * 1.5 * t))
    }
    return LabSound(sampleRate: sr, left: l, right: r)
}
func floats(_ path: String) -> [Float] { let d = try! Data(contentsOf: URL(fileURLWithPath: path)); return d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) } }
func power(_ x: [Float]) -> Double { x.reduce(0) { $0 + Double($1) * Double($1) } / Double(max(1, x.count)) }
func band(_ x: [Float], _ which: Int, _ sr: Double) -> [Float] {
    var fs: [LabFilter] = which == 0 ? [LabFilter(.low, 150, sr), LabFilter(.low, 150, sr)] : which == 1 ? [LabFilter(.high, 150, sr), LabFilter(.high, 150, sr), LabFilter(.low, 2000, sr), LabFilter(.low, 2000, sr)] : [LabFilter(.high, 2000, sr), LabFilter(.high, 2000, sr)]
    return x.map { v in var y = Double(v); for i in fs.indices { y = fs[i].run(y) }; return Float(y) }
}
let dir = CommandLine.arguments[1], cases = try! JSONDecoder().decode([Case].self, from: Data(contentsOf: URL(fileURLWithPath: dir + "/cases.json"))), sr = 48000.0
for c in cases {
    let n = Int(c.seconds * sr), a = song(20, 44100, bpm: c.bpmA, key: c.keyA), b = song(20, 44100, bpm: c.bpmB, key: c.keyB), p = c.placed
    let mixer = LabMixer(sampleRate: sr, isDry: c.dry == true), entry = p.tEntry * sr
    let deckA = LabDeck(a, rate: Double(Float(c.rateA)), begins: 0, from: c.from, sampleRate: sr, straight: true)
    // Chrome begins on a whole sample of the song.
    let deckB = LabDeck(b, rate: Double(Float(p.bRate)), begins: (p.bWhen * sr).rounded(), from: (p.bOffset * 44100).rounded() / 44100, sampleRate: sr, trim: c.trimB,
                        coming: .coming(c.plan, at: entry, bar: p.barSecB * sr), straight: true)
    mixer.play(LabScore([.init(deckA, going: .going(c.plan, at: entry, bar: p.barSec * sr)), .init(deckB)]))
    var l = [Float](repeating: 0, count: n), r = l
    let began = Date()
    l.withUnsafeMutableBufferPointer { l in r.withUnsafeMutableBufferPointer { r in
        var i = 0
        while i < n { let k = min(471, n - i); mixer.render(l.baseAddress! + i, r.baseAddress! + i, k); i += k } // iOS asks for odd numbers too
    } }
    let took = Date().timeIntervalSince(began), wl = floats("\(dir)/\(c.name)-left.f32"), wr = floats("\(dir)/\(c.name)-right.f32")
    // How much later one of them is: the web's soft clip looks a little ahead.
    var late = 0, least = Double.infinity
    for d in -200...400 {
        var e = 0.0
        for i in stride(from: 48000, to: 48000 + 24000, by: 7) { let x = Double(wl[i + d]) - Double(l[i]); e += x * x }
        if e < least { least = e; late = d }
    }
    func off(_ mine: [Float], _ web: [Float]) -> ([Float], [Float]) { // the difference, and the web's own
        let from = max(0, -late), to = min(n, n - late), d = (from..<to).map { web[$0 + late] - mine[$0] }
        return (d, (from..<to).map { web[$0 + late] })
    }
    let (dl, ol) = off(l, wl), (dr, or) = off(r, wr)
    func dB(_ x: [Float], _ y: [Float], _ w: [Float], _ z: [Float]) -> String { String(format: "%6.1f", 10 * log10((power(x) + power(y)) / (power(w) + power(z)))) }
    let bands = (0..<3).map { k in dB(band(dl, k, sr), band(dr, k, sr), band(ol, k, sr), band(or, k, sr)) }
    func low(_ x: [Float]) -> [Float] { var fs = [LabFilter](repeating: LabFilter(.low, 14000, sr), count: 4); return x.map { v in var y = Double(v); for i in fs.indices { y = fs[i].run(y) }; return Float(y) } }
    let under = dB(low(dl), low(dr), low(ol), low(or))
    print("\(c.name.padding(toLength: 10, withPad: " ", startingAt: 0)) apart: all \(dB(dl, dr, ol, or)) dB, lows \(bands[0]), mids \(bands[1]), highs \(bands[2]), to 14 kHz \(under); web later by \(late) samples; loudest \(String(format: "%.3f / %.3f", l.map(abs).max()!, wl.map(abs).max()!)); \(String(format: "%.0f", c.seconds / took))x real time")
}
