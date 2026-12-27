import Accelerate
import Foundation

/// Whether two beats that play together really are together, heard in both songs (src/lib/dj-lab/lock.ts). A grid can be
/// some milliseconds off, and two kicks that far apart sound like one bad one.
public struct LabLock: Codable, Equatable, Sendable {
    /// B has to be this much further, in seconds, and gain this much on A with every second.
    public var shift: Double, drift: Double
    /// What is left between the beats after that, in ms; nine out of ten are closer.
    public var p90Ms: Double?
    public var points: Int
    /// Nobody hears it any more.
    public var verified: Bool { (p90Ms ?? .infinity) <= 3 && points >= 5 }
    /// Good enough to go by.
    var isUsable: Bool { verified || points >= 3 }

    /// One of the two songs: a part of its sound, and where in that part the blend begins.
    struct Side { let x: [Float], sampleRate: Double, start: Double, rate: Double }

    /// Looks at the sound about this often a second.
    private static let rate = 1378.0

    /// `overlap`: how long both play, in seconds.
    static func measure(_ a: Side, _ b: Side, overlap: Double) -> LabLock {
        let pad = 0.6, n = Int(((overlap + 2 * pad) * rate).rounded(.up)), eA = hits(a, -pad, n), eB = hits(b, -pad, n)
        let wide = Int((2 * rate).rounded()), most = Int((0.05 * rate).rounded()), from = Int((pad * rate).rounded()), to = Int(((pad + overlap) * rate).rounded())
        /// How far B is behind A, every second; `c`: B is this much further already.
        func lags(_ c: Double) -> [(t: Double, lag: Double)] {
            var out: [(t: Double, lag: Double)] = []
            let ahead = Int(LabMath.round(c * rate))
            for s in stride(from: from, through: to - wide, by: Int(rate)) {
                let alike = (-most...most).map { q -> Double in
                    let j = s + ahead + q
                    return j < 0 || j + wide > n ? -1 : correlation(eB, j, eA, s, wide)
                }
                guard let top = alike.max(), top > 0.15, let i = alike.firstIndex(of: top) else { continue }
                out.append((Double(s - from) / rate + 1, (Double(i - most) + peak(alike, i)) / rate + c))
            }
            return out
        }
        var c = 0.0, found = lags(0)
        if found.count >= 3 {
            let m = LabMath.median(found.map(\.lag))
            if abs(m) < 0.05 { c = m; found = lags(c) }
        }
        var lock = LabLock(shift: c, drift: 0, p90Ms: nil, points: 0)
        guard found.count >= 3 else { return lock }
        // A straight line through those that agree with their neighbours.
        let all = found.map(\.lag)
        let good = found.enumerated().filter { i, p in abs(p.lag - LabMath.median(all[max(0, i - 3)..<min(all.count, i + 4)])) < 0.004 }.map(\.element)
        let use = good.count >= 3 ? good : found, count = Double(use.count)
        let mt = use.reduce(0) { $0 + $1.t } / count, ml = use.reduce(0) { $0 + $1.lag } / count
        let spread = use.reduce(0) { $0 + ($1.t - mt) * ($1.t - mt) }
        lock.drift = use.count >= 5 && spread > 0 ? use.reduce(0) { $0 + ($1.t - mt) * ($1.lag - ml) } / spread : 0
        lock.shift = ml - lock.drift * mt
        let left = use.map { abs($0.lag - (lock.shift + lock.drift * $0.t)) * 1000 }
        lock.p90Ms = LabMath.round(LabMath.percentile(left, 90) * 100) / 100
        lock.points = left.count
        return lock
    }

    /// Where something hits in the song, on the clock of the set, from `from` seconds on.
    private static func hits(_ s: Side, _ from: Double, _ n: Int) -> [Double] {
        let t0 = max(0, s.start + from * s.rate - 0.1), t1 = min(Double(s.x.count) / s.sampleRate, s.start + (from + Double(n) / rate) * s.rate + 0.1)
        let lo = Int(t0 * s.sampleRate), hi = min(s.x.count, Int((t1 * s.sampleRate).rounded(.up)))
        guard hi > lo else { return [Double](repeating: 0, count: n) }
        let hop = max(4, Int((s.sampleRate / rate).rounded()))
        var low = LabFilter(.high, 60, s.sampleRate), top = LabFilter(.low, min(8000, s.sampleRate * 0.45), s.sampleRate)
        // How loud each few samples are; smoothed; in dB; and how much that rises.
        var energy: [Float] = [], sum = 0.0, k = 0
        energy.reserveCapacity((hi - lo) / hop)
        for i in lo..<hi {
            let y = Double(Float(top.run(Double(Float(low.run(Double(s.x[i])))))))
            sum += y * y
            k += 1
            if k == hop { energy.append(Float(sum / Double(hop))); sum = 0; k = 0 }
        }
        var acc = 0.0, level = [Float](repeating: 0, count: energy.count)
        for i in energy.indices {
            acc += Double(energy[i])
            if i >= 4 { acc -= Double(energy[i - 4]) }
            level[i] = Float(10 * log10(Double(Float(acc / Double(min(i + 1, 4)))) + 1e-12))
        }
        let floor = Double(level.max() ?? 0) - 80
        for i in level.indices { level[i] = Float(max(Double(level[i]), floor)) }
        var rise = [Double](repeating: 0, count: level.count)
        for i in level.indices.dropFirst(2) { rise[i] = max(0, Double(level[i]) - Double(level[i - 2])) }
        return (0..<n).map { j in
            let x = (s.start + (from + Double(j) / rate) * s.rate - t0) * s.sampleRate / Double(hop)
            guard x >= 0, x <= Double(rise.count - 1) else { return 0 }
            let i = Int(x), f = x - Double(i)
            return i + 1 < rise.count ? rise[i] * (1 - f) + rise[i + 1] * f : rise[i]
        }
    }

    private static func correlation(_ a: [Double], _ i: Int, _ b: [Double], _ j: Int, _ n: Int) -> Double {
        a.withUnsafeBufferPointer { a in
            b.withUnsafeBufferPointer { b in
                guard let p = a.baseAddress, let q = b.baseAddress else { return 0 }
                var ma = 0.0, mb = 0.0, ab = 0.0, aa = 0.0, bb = 0.0
                let len = vDSP_Length(n), count = Double(n)
                vDSP_meanvD(p + i, 1, &ma, len)
                vDSP_meanvD(q + j, 1, &mb, len)
                vDSP_dotprD(p + i, 1, q + j, 1, &ab, len)
                vDSP_dotprD(p + i, 1, p + i, 1, &aa, len)
                vDSP_dotprD(q + j, 1, q + j, 1, &bb, len)
                (ab, aa, bb) = (ab - count * ma * mb, aa - count * ma * ma, bb - count * mb * mb)
                return aa > 1e-9 && bb > 1e-9 ? ab / (aa * bb).squareRoot() : 0
            }
        }
    }

    /// How far beside `i` the top of the curve is, -0.5...0.5.
    private static func peak(_ y: [Double], _ i: Int) -> Double {
        guard i > 0, i < y.count - 1 else { return 0 }
        let d = y[i - 1] - 2 * y[i] + y[i + 1]
        return d == 0 ? 0 : max(-0.5, min(0.5, 0.5 * (y[i - 1] - y[i + 1]) / d))
    }
}

/// One second-order filter.
struct LabFilter {
    enum Kind { case low, high, all }
    private(set) var b0 = 1.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
    private var z1 = 0.0, z2 = 0.0

    init(_ kind: Kind, _ hz: Double, _ sampleRate: Double, q: Double = 0.5.squareRoot()) { tune(kind, hz, sampleRate, q: q) }

    /// As Web Audio has them.
    mutating func tune(_ kind: Kind, _ hz: Double, _ sampleRate: Double, q: Double = 0.5.squareRoot()) {
        let w = 2 * Double.pi * hz / sampleRate, c = cos(w), al = sin(w) / (2 * q), a0 = 1 + al
        switch kind {
        case .low: (b0, b1, b2) = ((1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0)
        case .high: (b0, b1, b2) = ((1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0)
        case .all: (b0, b1, b2) = ((1 - al) / a0, -2 * c / a0, 1)
        }
        a1 = -2 * c / a0
        a2 = (1 - al) / a0
    }

    @inline(__always) mutating func run(_ x: Double) -> Double {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }
}
