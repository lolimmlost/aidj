import Foundation

/// What the DJ Lab knows about a song: its tempo, where its bars are, how loud each one is, and where it drops.
/// The web Lab works that out once for each song and keeps it on the server (src/lib/dj-lab/analysis.ts,
/// GET /api/dj/grids).
///
/// The Lab's rules are in the web app and here, in files of the same names. Change the two together: the tests of
/// both sides go through the same songs (mobile/ios/fixtures/lab.json).
public struct LabAnalysis: Codable, Equatable, Sendable {
    /// Seconds.
    public var duration: Double
    public var bpm: Double
    /// When the first bar begins, and how long a bar is.
    public var bar0: Double, barLen: Double
    public var nBars: Int
    /// How cleanly the song sits on its bars, 0...1.
    public var gridConf: Double
    /// Each bar in dB: only its lows, and all of it, as loud as it sounds.
    public var el: [Double], kw: [Double]
    /// The first and the last bar with a beat, and how many bars there are to mix over at either end.
    public var first: Int, last: Int, intro: Int, outro: Int
    /// The main drop, all drops, and the one this song comes in on.
    public var drop: Int?, drops: [Int], de: Int
    /// Counted at twice (2) or half (0.5) its tempo, to go with a set. Never stored.
    public var meter: Double?

    public init(duration: Double, bpm: Double, bar0: Double, barLen: Double, nBars: Int, gridConf: Double, el: [Double], kw: [Double],
                first: Int, last: Int, intro: Int, outro: Int, drop: Int?, drops: [Int], de: Int, meter: Double? = nil) {
        (self.duration, self.bpm, self.bar0, self.barLen, self.nBars, self.gridConf) = (duration, bpm, bar0, barLen, nBars, gridConf)
        (self.el, self.kw, self.first, self.last, self.intro, self.outro) = (el, kw, first, last, intro, outro)
        (self.drop, self.drops, self.de, self.meter) = (drop, drops, de, meter)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        /// A level that isn't a number comes as null.
        func levels(_ key: CodingKeys) throws -> [Double] { try c.decode([Double?].self, forKey: key).map { $0 ?? -120 } }
        self.init(duration: try c.decode(Double.self, forKey: .duration), bpm: try c.decode(Double.self, forKey: .bpm),
                  bar0: try c.decode(Double.self, forKey: .bar0), barLen: try c.decode(Double.self, forKey: .barLen),
                  nBars: try c.decode(Int.self, forKey: .nBars), gridConf: try c.decode(Double.self, forKey: .gridConf),
                  el: try levels(.el), kw: try levels(.kw), first: try c.decode(Int.self, forKey: .first), last: try c.decode(Int.self, forKey: .last),
                  intro: try c.decode(Int.self, forKey: .intro), outro: try c.decode(Int.self, forKey: .outro),
                  drop: try c.decodeIfPresent(Int.self, forKey: .drop), drops: try c.decode([Int].self, forKey: .drops),
                  de: try c.decode(Int.self, forKey: .de), meter: try c.decodeIfPresent(Double.self, forKey: .meter))
        guard bpm > 0, barLen > 0, nBars > 0 else { throw DecodingError.dataCorruptedError(forKey: .bpm, in: c, debugDescription: "no tempo") }
    }

    public func time(ofBar n: Double) -> Double { bar0 + n * barLen }
    public func time(ofBar n: Int) -> Double { time(ofBar: Double(n)) }
    public func bar(at t: Double) -> Double { (t - bar0) / barLen }
    var hasDrops: Bool { !drops.isEmpty || drop != nil }

    /// How loud the 16 bars from `from` are, its entry drop's without one.
    public func dropLevel(from: Int? = nil) -> Double {
        let vals = LabMath.slice(kw, from ?? de, (from ?? de) + 16)
        guard !vals.isEmpty else { return LabMath.median(kw) }
        return 10 * log10(vals.reduce(0) { $0 + pow(10, $1 / 10) } / Double(vals.count))
    }

    /// The lows of its entry drop against how loud that is: how hard it hits once the levels are the same.
    var bassWeight: Double { LabMath.mean(el, de, de + 8) - dropLevel(from: de) }

    /// Counted at its own tempo, or at double or half of it: whichever is closest to `target`. A 172 BPM song goes with an
    /// 86 BPM set, one of its bars for each half bar there.
    public func fitted(to target: Double) -> LabAnalysis {
        func off(_ x: Double) -> Double { abs(log(target / x)) }
        let best = min(off(bpm), off(bpm * 2), off(bpm / 2))
        if best == off(bpm) { return self }
        return best == off(bpm * 2) ? doubled : halved
    }

    var doubled: LabAnalysis {
        func twice(_ a: [Double]) -> [Double] { a.flatMap { [$0, $0] } }
        var a = self
        a.bpm = bpm * 2
        a.barLen = barLen / 2
        a.nBars = nBars * 2
        a.el = twice(el)
        a.kw = twice(kw)
        a.first = first * 2
        a.last = last * 2 + 1
        a.intro = intro * 2
        a.outro = outro * 2
        a.drop = drop.map { $0 * 2 }
        a.drops = drops.map { $0 * 2 }
        a.de = de * 2
        a.meter = (meter ?? 1) * 2
        return a
    }

    var halved: LabAnalysis {
        // The main drop (or the entry drop) begins a new bar.
        let phase = (((drop ?? de) % 2) + 2) % 2, bars = max(1, (nBars - phase) / 2)
        func at(_ bar: Int) -> Int { max(0, min(bars - 1, Int((Double(bar - phase) / 2).rounded(.down)))) }
        func pair(_ a: [Double]) -> [Double] {
            (0..<bars).map { k in
                let i = phase + 2 * k, x = i < a.count ? a[i] : -120, y = i + 1 < a.count ? a[i + 1] : x
                return 10 * log10((pow(10, x / 10) + pow(10, y / 10)) / 2)
            }
        }
        var a = self
        a.bpm = bpm / 2
        a.bar0 = bar0 + Double(phase) * barLen
        a.barLen = barLen * 2
        a.nBars = bars
        a.el = pair(el)
        a.kw = pair(kw)
        a.first = at(first)
        a.last = at(last)
        a.intro = at(intro)
        a.outro = at(outro)
        a.drop = drop.map(at)
        a.drops = drops.map(at).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
        a.de = at(de)
        a.meter = (meter ?? 1) / 2
        return a
    }

    /// "half time" or "double time", when it isn't counted at its own tempo.
    public var meterName: String? { meter.map { $0 < 1 ? "half time" : "double time" } }
}

/// The Lab's sums, as src/lib/dj-lab/dsp.ts has them.
enum LabMath {
    static func slice(_ a: [Double], _ from: Int, _ to: Int) -> ArraySlice<Double> {
        let lo = max(0, min(a.count, from)), hi = max(lo, min(a.count, to))
        return a[lo..<hi]
    }

    /// Nothing there: not a number, and no comparison with it is true.
    static func mean(_ a: [Double], _ from: Int, _ to: Int) -> Double {
        let part = slice(a, from, to)
        return part.isEmpty ? .nan : part.reduce(0, +) / Double(part.count)
    }

    static func percentile<S: Sequence>(_ values: S, _ p: Double) -> Double where S.Element == Double {
        let a = values.filter(\.isFinite).sorted()
        guard !a.isEmpty else { return .nan }
        let at = p / 100 * Double(a.count - 1), lo = Int(at.rounded(.down)), hi = Int(at.rounded(.up))
        return a[lo] + (a[hi] - a[lo]) * (at - Double(lo))
    }

    static func median<S: Sequence>(_ values: S) -> Double where S.Element == Double { percentile(values, 50) }

    /// As JavaScript rounds: a half goes up, also below zero.
    static func round(_ x: Double) -> Double { (x + 0.5).rounded(.down) }
}
