import Foundation

/// A second opinion on the beat. `KickDetector` finds a song's tempo by how the low end
/// repeats: right for a kick on every beat, but a kick off the beat (hip hop, most rock) can
/// pull it to three quarters or four thirds of the tempo. This tries its answer and those
/// neighbours against the hits of the last seconds, and says how well the best one fits.
public struct BeatJudge {
    public enum Sound { case kick, snare, hats }

    public struct Beat: Equatable {
        /// Seconds per beat, and when one of them is.
        public var period: Double
        public var at: Double
        /// How well the hits fit it: about 0 for chance, 1 for a drum machine.
        public var fit: Double
        public var bpm: Double { 60 / period }
    }

    public private(set) var beat: Beat?

    private struct Hit { let t: Double; let sound: Sound }
    private var hits: [Hit] = []
    private static let memory = 12.0
    /// The neighbours a detector slips to.
    private static let ratios = [1, 3.0 / 4, 4.0 / 3, 2.0 / 3, 3.0 / 2]
    private var askedAt = 0.0
    private var knownTo = -Double.infinity
    /// How well each ratio has done lately, by the tempo it stands for.
    private var tally: [(period: Double, score: Double)] = []

    public init() {}

    public mutating func hear(_ sound: Sound, at t: Double) {
        guard t > knownTo else { return }
        hits.append(Hit(t: t, sound: sound))
    }

    /// Handed over by somebody who has heard the sound up to `t` already: those hits are in.
    mutating func knows(upTo t: Double) { knownTo = t }

    /// Call often, it thinks twice a second. `now` is in the hits' time, `period` what the
    /// detector believes in, nil when it doesn't know. `proven` is a beat that has been right
    /// for `seconds`: songs seldom change their tempo, so the longer, the harder to replace.
    public mutating func think(now: Double, period: Double?, proven: (period: Double, seconds: Double)? = nil) {
        guard now - askedAt >= 0.5 else { return }
        askedAt = now
        hits.removeAll { now - $0.t > Self.memory }
        let strong = hits.filter { $0.sound != .hats }
        guard let period, strong.count >= 4 else { return }
        let all = strong + hits.filter { $0.sound == .hats }.suffix(28)
        for i in tally.indices { tally[i].score *= 0.90 }
        var tries = Self.ratios.map { period * $0 }
        if let proven, !tries.contains(where: { abs($0 / proven.period - 1) < 0.03 }) { tries.append(proven.period) }
        for p in tries {
            guard 60 / p >= 68, 60 / p <= 182 else { continue }
            var f = fit(p, all, strong).fit
            if let proven, abs(p / proven.period - 1) < 0.03 { f *= 1 + 0.5 * min(1, proven.seconds / 20) }
            if let i = tally.firstIndex(where: { abs($0.period / p - 1) < 0.03 }) {
                tally[i].score += f
                tally[i].period += (p - tally[i].period) * 0.3
            } else {
                tally.append((p, f))
            }
        }
        tally.removeAll { $0.score < 0.05 }
        guard let best = tally.max(by: { $0.score < $1.score }) else { return }
        beat = refine(fit(best.period, all, strong), strong)
    }

    /// How well a hit at `x` (its place within a beat, 0..<1) fits, by what it is.
    static func fit(_ x: Double, _ sound: Sound, _ wide: Double) -> Double {
        func near(_ p: Double) -> Double { let d = abs(x - p); return max(0, 1 - min(d, 1 - d) / wide) }
        let on = near(0), half = near(0.5), quarter = max(near(0.25), near(0.75))
        switch sound {
        case .kick: return max(on, 0.45 * half, 0.25 * quarter) - 0.45 * (1 - max(on, half, quarter))
        case .snare: return 1.4 * on - 0.30 * half - 0.60 * (1 - max(on, half)) // on 2 and 4, hardly ever between
        case .hats: return 0.35 * max(on, half, 0.6 * quarter) - 0.25 * (1 - max(on, half, quarter))
        }
    }

    /// The best place for beats of this length.
    private func fit(_ period: Double, _ all: [Hit], _ strong: [Hit]) -> Beat {
        let wide = max(0.07, 0.036 / period)
        let most = all.reduce(0.0) { $0 + ($1.sound == .snare ? 1.4 : $1.sound == .kick ? 1 : 0.35) }
        var best = Beat(period: period, at: 0, fit: -.infinity)
        // A little off in tempo is a lot off after ten seconds: try close by as well.
        for stretch in [0.988, 0.994, 1, 1.006, 1.012] {
            let p = period * stretch
            for a in strong.suffix(10) {
                var sum = 0.0
                for h in all {
                    let x = (h.t - a.t) / p
                    sum += Self.fit(x - x.rounded(.down), h.sound, wide)
                }
                if sum / most > best.fit { best = Beat(period: p, at: a.t, fit: sum / most) }
            }
        }
        // Of two that fit alike, the one people tap: not too fast, and with a snare on every
        // other beat rather than on every fourth.
        let taste = log2(60 / best.period / 108) / 0.75
        let snares = strong.filter { $0.sound == .snare }.map(\.t)
        let gaps = zip(snares.dropFirst(), snares).map { ($0 - $1) / best.period }
        func share(_ beats: Double) -> Double { gaps.count < 3 ? 0 : Double(gaps.filter { abs($0 - beats) < 0.2 }.count) / Double(gaps.count) }
        best.fit *= 0.80 + 0.20 * exp(-0.5 * taste * taste) + 0.12 * share(2) - 0.12 * share(4)
        return best
    }

    /// The straight line through the hits that are on a beat: a much finer tempo.
    private func refine(_ b: Beat, _ strong: [Hit]) -> Beat {
        var n = 0.0, sk = 0.0, st = 0.0, skk = 0.0, skt = 0.0
        for h in strong {
            let k = ((h.t - b.at) / b.period).rounded(), off = abs(h.t - b.at - k * b.period)
            guard off < 0.05 else { continue }
            n += 1; sk += k; st += h.t; skk += k * k; skt += k * h.t
        }
        let den = n * skk - sk * sk
        guard n >= 4, den > 0 else { return b }
        let period = (n * skt - sk * st) / den
        guard abs(period / b.period - 1) < 0.02 else { return b }
        return Beat(period: period, at: (st - period * sk) / n, fit: b.fit)
    }
}
