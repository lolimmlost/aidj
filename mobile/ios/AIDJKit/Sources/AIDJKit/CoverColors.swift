import Foundation

/// The strongest colour of a song's cover, and a second one if it has another: what the
/// visualizer scenes are painted in. Small, bright things in a cover count for more than a
/// large grey background; a black and white cover has none.
public enum CoverColors {
    public struct Picked: Equatable, Sendable {
        /// Red, green, blue, 0...1. Always bright: a scene darkens it itself.
        public var main: [Double]
        public var other: [Double]?
    }

    /// `rgba`: the cover, made small (32 by 32 is plenty), four bytes a pixel.
    public static func pick(rgba: [UInt8]) -> Picked? {
        // 24 hues; each pixel counts by how colourful and how bright it is.
        let bins = 24
        var weight = [Double](repeating: 0, count: bins), hx = weight, hy = weight, sat = weight
        var pixels = 0.0
        for i in stride(from: 0, to: rgba.count - 3, by: 4) {
            pixels += 1
            let r = Double(rgba[i]) / 255, g = Double(rgba[i + 1]) / 255, b = Double(rgba[i + 2]) / 255
            let hi = max(r, g, b), d = hi - min(r, g, b)
            guard hi > 0.12, d > 0.06 else { continue }
            let s = d / hi
            var h = hi == r ? (g - b) / d : hi == g ? 2 + (b - r) / d : 4 + (r - g) / d
            h = h / 6 - (h / 6).rounded(.down)
            let w = s * s * hi, k = min(bins - 1, Int(h * Double(bins)))
            weight[k] += w
            // Hues go round: averaged as directions.
            hx[k] += w * cos(h * 2 * .pi)
            hy[k] += w * sin(h * 2 * .pi)
            sat[k] += w * s
        }
        guard pixels > 0 else { return nil }
        // A hue and its two neighbours are one colour.
        func around(_ a: [Double], _ k: Int) -> Double { a[k] + a[(k + 1) % bins] + a[(k + bins - 1) % bins] }
        func colour(_ k: Int) -> [Double] {
            let h = atan2(around(hy, k), around(hx, k)) / (2 * .pi), s = around(sat, k) / max(1e-9, around(weight, k))
            return rgb(h: h - h.rounded(.down), s: min(0.92, max(0.55, s * 1.1)))
        }
        let best = (0..<bins).max { around(weight, $0) < around(weight, $1) } ?? 0
        guard around(weight, best) / pixels > 0.008 else { return nil }
        // Another one, at least a sixth of the circle away and not just a trace.
        let far = (0..<bins).filter { let d = abs($0 - best); return min(d, bins - d) >= bins / 6 }
        let second = far.max { around(weight, $0) < around(weight, $1) }.flatMap { around(weight, $0) > 0.18 * around(weight, best) ? $0 : nil }
        return Picked(main: colour(best), other: second.map(colour))
    }

    private static func rgb(h: Double, s: Double) -> [Double] {
        [5.0, 3, 1].map { n in
            let k = (n + h * 6).truncatingRemainder(dividingBy: 6)
            return 1 - s * max(0, min(k, 4 - k, 1))
        }
    }
}
