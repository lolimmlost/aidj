import Accelerate
import Foundation

/// When the words of the lyrics are sung, heard in the song's voice. Synced lyrics only know
/// when a line begins, and a singer is quick in one place and holds a note in another: a guess
/// is easily a second off.
///
/// The voice comes separated from the music. Every syllable is matched to a moment where a
/// sound begins in it: of all ways through the song the one that uses the clear beginnings,
/// at a pace people sing at, with each line starting about where the lyrics say.
public struct WordTimes {
    /// This often a second it looks at the voice.
    static let rate = 100.0
    /// How strongly a sound begins at each moment, about 0...1, and whether there is a voice.
    let starts: [Float], voiced: [Bool]
    /// The clear beginnings, added up.
    let events: [Float]
    /// A sound begins here after a breath, 0...1.
    let afterBreath: [Float]

    /// `voice`: only the singing, one channel.
    public init(voice: [Float], sampleRate: Double) {
        let log2n: vDSP_Length = sampleRate < 30000 ? 9 : 10, n = 1 << Int(log2n), hop = sampleRate / Self.rate, bands = 22, count = max(0, Int(Double(voice.count) / hop))
        guard count > 50 else { // nothing to listen to
            starts = []
            voiced = []
            events = []
            afterBreath = []
            return
        }
        let fft = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
        defer { vDSP_destroy_fftsetup(fft) }
        let hann = (0..<n).map { Float(0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(n - 1))) }
        let edges = (0...bands).map { i in max(1, min(n / 2 - 1, Int(120 * pow(8000 / 120, Double(i) / Double(bands)) / sampleRate * Double(n)))) }
        var power = [Float](repeating: 0, count: count * bands), x = [Float](repeating: 0, count: n), re = [Float](repeating: 0, count: n / 2), im = re, p = re
        for t in 0..<count {
            let from = Int(Double(t) * hop) - n / 2
            guard from >= 0, from + n <= voice.count else { continue }
            voice.withUnsafeBufferPointer { v in vDSP_vmul(v.baseAddress! + from, 1, hann, 1, &x, 1, vDSP_Length(n)) }
            re.withUnsafeMutableBufferPointer { rp in
                im.withUnsafeMutableBufferPointer { ip in
                    var s = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                    x.withUnsafeBufferPointer { $0.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: n / 2) { vDSP_ctoz($0, 2, &s, 1, vDSP_Length(n / 2)) } }
                    vDSP_fft_zrip(fft, &s, 1, log2n, FFTDirection(FFT_FORWARD))
                    vDSP_zvmags(&s, 1, &p, 1, vDSP_Length(n / 2))
                }
            }
            for b in 0..<bands { for i in edges[b]..<max(edges[b] + 1, edges[b + 1]) { power[t * bands + b] += p[i] } }
        }
        // Loudness in dB, no deeper than 50 below the loudest: what is under that is only a rest of the music.
        var loud = [Float](repeating: 0, count: count)
        for t in 0..<count { for b in 0..<bands { loud[t] += power[t * bands + b] } }
        let top = loud.sorted()[max(0, Int(Double(count) * 0.995) - 1)..<max(1, count)].first ?? 1, floor = max(top * 1e-5, 1e-12)
        func db(_ p: Float) -> Float { 10 * log10(p + floor) }
        let quiet = db(top) - 34
        voiced = loud.map { db($0) > quiet }
        var rise = [Float](repeating: 0, count: count)
        for t in 2..<max(2, count - 1) {
            var sum: Float = 0
            for b in 0..<bands { sum += min(18, max(0, db(power[(t + 1) * bands + b]) - db(power[(t - 2) * bands + b]))) }
            rise[t] = sum / Float(bands)
        }
        let usual = max(1e-6, rise.filter { $0 > 0.3 }.sorted().dropFirst(Int(Double(rise.filter { $0 > 0.3 }.count) * 0.92)).first ?? 1)
        let begins = rise.map { min(1.3, $0 / usual) }
        var sum: Float = 0, all = [Float](repeating: 0, count: count)
        for t in 0..<count {
            let near = max(0, t - 4)..<min(count, t + 5)
            if begins[t] > 0.30, begins[t] == begins[near].max(), t == 0 || begins[t] > begins[t - 1] { sum += begins[t] }
            all[t] = sum
        }
        // A breath: a moment before it was much quieter than right after.
        let level = loud.map(db)
        var breath = [Float](repeating: 0, count: count)
        for t in 12..<max(12, count - 8) {
            let low = level[(t - 9)...(t - 1)].min() ?? 0, high = level[t...(t + 7)].max() ?? 0
            breath[t] = min(1, max(0, (high - low - 9) / 14)) * min(1, begins[t] * 1.6)
        }
        afterBreath = breath
        starts = begins
        events = all
    }

    /// `lines`: when each begins, as the lyrics say, and how many syllables each of its words has.
    /// The times of the words, line by line.
    /// `pauses`: the words that come after a comma: there one takes a breath.
    public func match(_ lines: [(time: Double, syllables: [Int], pauses: Set<Int>)]) -> [[Double]] {
        var offset = 0.0, out: [[Double]] = []
        // Once to see how early or late these lyrics are on the whole, and once more with that.
        for _ in 0..<2 {
            out = pass(lines, offset)
            var off: [Double] = []
            for (words, line) in zip(out, lines) { if let first = words.first { off.append(first - line.time) } }
            off.sort()
            if !off.isEmpty { offset = max(-1.2, min(1.2, off[off.count / 2])) }
        }
        return out
    }

    /// The same for a part of the song that begins at `start` and is `seconds` long: the lines
    /// that are all in it, and nothing for the others.
    public func match(_ lines: [(time: Double, syllables: [Int], pauses: Set<Int>)], from start: Double, seconds: Double) -> [[Double]] {
        let ends = lines.dropFirst().map(\.time) + [.infinity]
        let inside = zip(lines, ends).map { $0.time >= start + 0.8 && min($1, $0.time + 6) <= start + seconds }
        var found = match(zip(lines, inside).filter(\.1).map { ($0.0.time - start, $0.0.syllables, $0.0.pauses) }).makeIterator()
        return inside.map { $0 ? (found.next() ?? []).map { $0 + start } : [] }
    }

    /// One syllable, and between which moments it can be.
    private struct Step { let line: Int, word: Int, first: Bool, begins: Bool, pause: Bool; let lo, hi: Int }

    private func pass(_ lines: [(time: Double, syllables: [Int], pauses: Set<Int>)], _ offset: Double) -> [[Double]] {
        let count = starts.count
        guard count > 0 else { return lines.map { line in line.syllables.map { _ in line.time } } }
        var steps: [Step] = []
        for (i, line) in lines.enumerated() {
            let next = i + 1 < lines.count ? lines[i + 1].time : line.time + 12
            let lo = max(0, Int((line.time + offset - 0.7) * Self.rate)), hi = max(0, min(count - 1, Int((min(next, line.time + 14) + offset + 0.5) * Self.rate)))
            for (w, n) in line.syllables.enumerated() { for s in 0..<max(1, n) { steps.append(Step(line: i, word: w, first: s == 0, begins: w == 0 && s == 0, pause: s == 0 && line.pauses.contains(w), lo: min(lo, hi), hi: hi)) } }
        }
        guard !steps.isEmpty else { return lines.map { _ in [] } }
        let never = Float.infinity
        /// What a beginning at `t` is worth.
        func here(_ s: Step, _ t: Int) -> Float {
            let near = max(starts[t], 0.85 * max(t > 0 ? starts[t - 1] : 0, t + 1 < count ? starts[t + 1] : 0))
            var cost = -(s.first ? 1.0 : 0.75) * near
            if !voiced[min(count - 1, t + 5)] { cost += 1.6 }
            if s.pause || s.begins { cost -= 1.3 * max(afterBreath[t], t > 0 ? afterBreath[t - 1] : 0, t + 1 < count ? afterBreath[t + 1] : 0) }
            if s.begins { let x = Float(Double(t) / Self.rate - lines[s.line].time - offset) / 0.28; cost += min(5, 0.5 * x * x) }
            return cost
        }
        // How long from one syllable to the next: quick is unlikely, long is only a held note.
        let most = 450, pace: [Float] = (0...most).map { d in
            guard d >= 7 else { return .infinity }
            let x = log(Float(d) / 19)
            return x < 0 ? 1.5 * x * x : 0.34 * x * x
        }
        func passed(_ a: Int, _ b: Int) -> Float { b - 4 > a + 4 ? events[b - 4] - events[a + 4] : 0 }
        var best: [[Float]] = [], from: [[Int32]] = []
        for (k, s) in steps.enumerated() {
            var b = [Float](repeating: never, count: s.hi - s.lo + 1), f = [Int32](repeating: -1, count: s.hi - s.lo + 1)
            if k == 0 {
                for t in s.lo...s.hi { b[t - s.lo] = here(s, t) }
            } else {
                let p = steps[k - 1], old = best[k - 1]
                if s.begins {
                    // Any time after the line before; what is sung in between isn't in the lyrics.
                    var low = never, at = -1, q = p.lo
                    for t in s.lo...s.hi {
                        while q <= min(p.hi, t - 10) { let c = old[q - p.lo] - 0.45 * events[min(count - 1, q + 4)]; if c < low { low = c; at = q }; q += 1 }
                        guard at >= 0 else { continue }
                        b[t - s.lo] = low + 0.45 * events[max(0, t - 4)] + here(s, t)
                        f[t - s.lo] = Int32(at)
                    }
                } else {
                    old.withUnsafeBufferPointer { old in
                        for t in s.lo...s.hi {
                            var low = never, at = -1
                            let a = max(p.lo, t - most), e = min(p.hi, t - 7)
                            if a <= e { for q in a...e {
                                let c = old[q - p.lo] + (s.pause ? 0.4 : 1) * pace[t - q] + 0.80 * passed(q, t)
                                if c < low { low = c; at = q }
                            } }
                            guard at >= 0 else { continue }
                            b[t - s.lo] = low + here(s, t)
                            f[t - s.lo] = Int32(at)
                        }
                    }
                }
            }
            best.append(b)
            from.append(f)
        }
        // The best end, and back from there.
        var times = [Double](repeating: 0, count: steps.count), k = steps.count - 1
        var t = steps[k].lo + (best[k].indices.min { best[k][$0] < best[k][$1] } ?? 0)
        while k >= 0 {
            times[k] = Double(t) / Self.rate
            guard k > 0 else { break }
            let back = from[k][t - steps[k].lo]
            guard back >= 0 else { // no way through: as the lyrics say
                k -= 1
                t = min(steps[k].hi, max(steps[k].lo, t - 19))
                continue
            }
            t = Int(back)
            k -= 1
        }
        var out = lines.map { [Double](repeating: $0.time, count: $0.syllables.count) }
        for (s, t) in zip(steps, times) where s.first { out[s.line][s.word] = t }
        return out
    }
}
