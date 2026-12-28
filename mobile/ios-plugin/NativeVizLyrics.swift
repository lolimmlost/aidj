import SwiftUI

/*
 * The lyrics in the visualizer scenes. Each scene brings the words in its own way; what they
 * share is here: a line is set in rows once, and then every word is a shape with a place and
 * a time. When which word is sung comes from `SungLine` (AIDJKit).
 *
 * Only SwiftUI, as the scenes.
 */

/// A line of the lyrics, set in rows.
struct VizLine {
    struct Word {
        /// Around its own middle, as large as it is shown.
        let shape: Path
        /// Its middle, from the middle of the whole block.
        let x, y: Double
        /// When it is sung, in seconds of the song.
        let at: Double

        /// The word at `to`, scaled and turned around its middle.
        func path(_ to: CGPoint, scale: Double = 1, turn: Double = 0) -> Path {
            shape.applying(CGAffineTransform(translationX: to.x, y: to.y).rotated(by: turn).scaledBy(x: scale, y: scale))
        }
    }

    let words: [Word]
    /// From here on it isn't sung any more.
    let end: Double
    /// How high its capitals are.
    let capital: Double

    /// How much of it has left at `place`, 0...1: all, when the next line's first word is there.
    func gone(_ place: Double) -> Double { VizMath.smooth((place - end + 0.15) / 0.17) }
}

/// Sets the lines, each one once.
final class VizSetter {
    /// With all its words and their times: another song's line can begin at the same moment.
    private struct Key: Hashable { let line: SungLine, font: String, width, height: Double, rows: Int }
    private var done: [Key: VizLine] = [:]

    /// As large as it fits into `width` and `height`, in as many rows as that takes, `rows` at most.
    func set(_ line: SungLine, font: String, width: Double, height: Double, rows: Int) -> VizLine {
        let key = Key(line: line, font: font, width: width, height: height, rows: rows)
        if let line = done[key] { return line }
        if done.count > 12 { done = [:] }
        let words = line.words.map { VizType.letters($0.text.uppercased(), font: font, size: 100) }
        let space = 24.0, lead = 0.98
        func wide(_ a: Int, _ b: Int) -> Double {
            var sum = space * Double(b - a - 1)
            for i in a..<b { sum += words[i].width }
            return sum
        }
        // For every number of rows: how wide the widest is when the words are spread evenly.
        var size = 0.0, breaks = [0]
        for n in 1...max(1, min(rows, words.count)) {
            let starts = Self.breaks(words.map(\.width), space, n), ends = starts.dropFirst() + [words.count]
            let widest = zip(starts, ends).map(wide).max() ?? 1
            let fits = min(100 * width / max(1, widest), height / (Double(n) * lead))
            if fits > size * 1.04 {
                size = fits
                breaks = starts
            }
        }
        let k = size / 100, high = lead * size, middle = Double(breaks.count - 1) / 2
        var out: [VizLine.Word] = []
        for (row, a) in breaks.enumerated() {
            let b = row + 1 < breaks.count ? breaks[row + 1] : words.count
            var x = -wide(a, b) / 2
            for i in a..<b {
                let half = words[i].width / 2
                var shape = Path()
                for l in words[i].letters { shape.addPath(l.shape, transform: CGAffineTransform(translationX: l.x - half, y: l.y + 35)) }
                out.append(VizLine.Word(shape: shape.applying(CGAffineTransform(scaleX: k, y: k)), x: (x + half) * k, y: (Double(row) - middle) * high, at: line.words[i].at))
                x += 2 * half + space
            }
        }
        let set = VizLine(words: out, end: line.end, capital: 0.70 * size)
        done[key] = set
        return set
    }

    /// Where each of `n` rows begins so that the widest is as narrow as it can be.
    private static func breaks(_ wide: [Double], _ space: Double, _ n: Int) -> [Int] {
        var lo = wide.max() ?? 0, hi = wide.reduce(0, +) + space * Double(wide.count)
        func fill(_ most: Double) -> [Int] {
            var out = [0], x = -space
            for (i, w) in wide.enumerated() {
                if x + space + w > most + 0.01, i > 0 { out.append(i); x = -space }
                x += space + w
            }
            return out
        }
        for _ in 0..<24 {
            let mid = (lo + hi) / 2
            if fill(mid).count <= n { hi = mid } else { lo = mid }
        }
        return fill(hi)
    }
}

extension VizSong {
    /// The lines to show at `place`: the one that is sung, and the next one already `ahead`
    /// seconds before it, or the last one for `after` seconds more.
    func lines(at place: Double, ahead: Double, after: Double) -> [SungLine] {
        lines.filter { place > $0.start - ahead && place < $0.end + after }.suffix(2)
    }
}
