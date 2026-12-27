import Foundation

/// A line of the lyrics with a time for every word: heard in the song's voice (`WordTimes`), or as
/// long as that isn't known, a guess. Synced lyrics only say when a line begins, and most singers
/// are quick with the words and hold the last one.
public struct SungLine: Equatable, Sendable {
    public struct Word: Equatable, Sendable {
        public let text: String
        /// Seconds into the song.
        public let at: Double
        public init(text: String, at: Double) { self.text = text; self.at = at }
    }

    /// Which line of the song it is.
    public let number: Int
    /// At least one.
    public let words: [Word]
    /// From here on it isn't sung any more.
    public let end: Double
    public var start: Double { words[0].at }

    public init(number: Int, words: [Word], end: Double) { self.number = number; self.words = words; self.end = end }
}

extension Lyrics {
    /// What `WordTimes` has to find: for every line with words, in order.
    public var toHear: [(time: Double, syllables: [Int], pauses: Set<Int>)] {
        synced.compactMap { line in
            let words = Self.words(line.text)
            guard !words.isEmpty else { return nil }
            return (line.time, words.map { Int(Self.syllables($0)) }, Set(words.indices.dropFirst().filter { i in words[i - 1].last.map { ",.;:!?)".contains($0) } ?? false }))
        }
    }

    /// The synced lines, word by word. `beat`: seconds per beat, and when one is; `heard`: the
    /// answer to `toHear`, empty for the lines that aren't known yet.
    public func sung(beat: (period: Double, at: Double)? = nil, heard: [[Double]]? = nil) -> [SungLine] {
        var next = 0
        let guess = guessed(beat)
        if let heard, heard.count == toHear.count {
            return synced.enumerated().compactMap { i, line in
                let words = Self.words(line.text)
                guard !words.isEmpty else { return nil }
                let at = heard[next], after = next + 1 < heard.count ? heard[next + 1].first : nil
                next += 1
                guard at.count == words.count, let last = at.last else { return guess.first { $0.number == i } }
                return SungLine(number: i, words: zip(words, at).map { SungLine.Word(text: $0, at: $1) }, end: min(after ?? .infinity, last + 2.6))
            }
        }
        return guess
    }

    private func guessed(_ beat: (period: Double, at: Double)?) -> [SungLine] {
        synced.enumerated().compactMap { i, line in
            let words = Self.words(line.text)
            guard !words.isEmpty else { return nil } // a break, or only a note sign
            let next = i + 1 < synced.count ? synced[i + 1].time : .infinity, room = next - line.time
            guard room > 0.15 else { return nil }
            // At a singer's pace, or quicker when the next line follows soon.
            let long = words.map(Self.syllables), all = long.reduce(0, +), pace = min(0.20, 0.85 * room / all)
            var at: [Double] = [], sum = 0.0
            for l in long {
                at.append(line.time + sum * pace)
                sum += l
            }
            if let beat { at = Self.onBeat(at, beat) }
            return SungLine(number: i, words: zip(words, at).map { SungLine.Word(text: $0, at: $1) }, end: min(next, (at.last ?? line.time) + 2.2))
        }
    }

    /// To the nearest half or quarter of a beat, one after the other.
    private static func onBeat(_ at: [Double], _ beat: (period: Double, at: Double)) -> [Double] {
        // The shortest step the eye still follows, or half of that for a quick line.
        var step = beat.period
        while step / 2 >= 0.15 { step /= 2 }
        if at.count > 1, (at[at.count - 1] - at[0]) / Double(at.count - 1) < 0.95 * step { step /= 2 }
        var out: [Double] = []
        for t in at {
            let k = ((t - beat.at) / step).rounded(), near = beat.at + k * step
            out.append(max(near, (out.last ?? -.infinity) + step))
        }
        // Too quick for the beat: as they were.
        return zip(out, at).allSatisfy { abs($0 - $1) < 0.35 } ? out : at
    }

    /// Without spaces (Chinese, Japanese) it is cut where the language does.
    private static func words(_ text: String) -> [String] {
        text.split(whereSeparator: \.isWhitespace).flatMap { part -> [String] in
            let part = String(part)
            guard part.contains(where: { $0.isLetter || $0.isNumber }) else { return [] }
            // "Oh-oh-oh-oh" is sung one after the other as well.
            let cries = part.split(separator: "-", omittingEmptySubsequences: true)
            if cries.count > 2 { return cries.dropLast().map { $0 + "-" } + [String(cries[cries.count - 1])] }
            guard part.count > 4, part.unicodeScalars.allSatisfy({ $0.value > 0x2E7F }) else { return [part] }
            var out: [String] = []
            part.enumerateSubstrings(in: part.startIndex..., options: .byWords) { word, _, _, _ in if let word { out.append(word) } }
            return out.isEmpty ? [part] : out
        }
    }

    /// How long a word is to sing: its groups of vowels, about.
    static func syllables(_ word: String) -> Double {
        let plain = word.lowercased().folding(options: .diacriticInsensitive, locale: nil).filter(\.isLetter)
        guard plain.unicodeScalars.contains(where: { $0.isASCII }) else { return Double(max(1, plain.count)) }
        var groups = 0, before = false
        for c in plain {
            let vowel = "aeiouy".contains(c)
            if vowel, !before { groups += 1 }
            before = vowel
        }
        // The e at the end is silent, but not in "table", and not an é.
        if groups > 1, word.lowercased().last(where: \.isLetter) == "e", !plain.hasSuffix("le") { groups -= 1 }
        return Double(max(1, groups))
    }
}
