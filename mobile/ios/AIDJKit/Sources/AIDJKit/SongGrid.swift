import Foundation

/// The beats of a whole song as one straight line. Most dance music and hip hop is made on a
/// machine: the same tempo, to a hundredth, from the first beat to the last. Where `SceneEar`
/// only knows the last seconds and leans in a fill, slips in a break or takes an intro for
/// another tempo, the line goes on.
///
/// A band that plays by hand has no such line, and then there is no grid.
struct SongGrid: Equatable {
    /// Seconds per beat.
    var period: Double
    /// When the song's first beat is.
    var zero: Double
    /// The count: from beat `from` on it is `add` more than the number of the beat. It is a
    /// multiple of 4 where a bar begins and one of 32 where a part of the song does, as far as
    /// that can be told. A song that drops a bar, or two beats, goes up by more there.
    var parts: [Part] = [Part(from: 0, add: 0)]

    struct Part: Equatable { var from, add: Int }

    var bpm: Double { 60 / period }

    func beat(at t: Double) -> Double {
        let x = (t - zero) / period
        let part = parts.last { Double($0.from) <= x } ?? parts[0]
        return x + Double(part.add)
    }
}

/// Collects what is heard in a song, in any order, and finds its grid once it is enough.
struct GridFinder {
    /// The sound is compared in this many bands (`BandTracker.spectrum`).
    static let bands = 16
    /// Notes a second, as many as `SongMap` takes; the bands every third time.
    private static let steps = 60.0, every = 3

    private struct Note { var bpm: Float = 0, beat = 0.0 }
    private var notes: [Note] = []
    /// `bands` powers for every third note; below 0 where nobody has listened yet.
    private var sound: [Float] = []
    private var kicks: [Int: Double] = [:], snares: [Int: Double] = [:], hats: [Int: Double] = [:]

    // MARK: Collecting

    mutating func add(_ h: Heard, spectrum: @autoclosure () -> [Float], at t: Double) {
        let i = Int((t * Self.steps).rounded())
        guard i >= 0 else { return }
        if i >= notes.count {
            notes += [Note](repeating: Note(), count: i + 600 - notes.count)
            sound += [Float](repeating: -1, count: (notes.count / Self.every + 1) * Self.bands - sound.count)
        }
        notes[i] = h.bpm.flatMap { bpm in h.beat.map { Note(bpm: Float(bpm), beat: $0) } } ?? Note()
        guard i % Self.every == 0, case let new = spectrum(), new.count == Self.bands else { return }
        sound.replaceSubrange(i / Self.every * Self.bands..<(i / Self.every + 1) * Self.bands, with: new)
    }

    /// A stretch that is listened to twice brings the same hits again: one each step.
    mutating func add(_ sound: SceneEar.Hit.Sound, at t: Double) {
        let i = Int((t * Self.steps).rounded())
        switch sound {
        case .kick: kicks[i] = t
        case .snare: snares[i] = t
        case .hats: hats[i] = t
        case .voice, .bass: break
        }
    }

    // MARK: The line

    /// Nil when the song has none, or when it isn't clear yet. `before` is what it was the last
    /// time, with less to go by: it takes more to give a line up than to go on with it.
    func find(after before: SongGrid? = nil) -> SongGrid? {
        // Longer than that it is a mix of many songs.
        guard Double(notes.count) < 20 * 60 * Self.steps, var line = line(before) else { return nil }
        onTheBeat(&line, before)
        notTwiceAsFast(&line, before)
        line.parts = parts(votes(line))
        return line
    }

    /// The kicks the ear had on the beat, for every tempo it had for a while.
    private func onBeat() -> [(bpm: Double, kicks: [Double])] {
        var tempos: [(bpm: Double, n: Double)] = [], all = 0.0
        for i in stride(from: 0, to: notes.count, by: 6) where notes[i].bpm > 0 {
            let b = Double(notes[i].bpm)
            all += 1
            if let k = tempos.firstIndex(where: { abs($0.bpm / b - 1) < 0.02 }) {
                tempos[k].n += 1
                tempos[k].bpm += (b - tempos[k].bpm) / tempos[k].n
            } else {
                tempos.append((b, 1))
            }
        }
        let known = tempos.filter { $0.n > 0.1 * all }
        guard !known.isEmpty else { return [] }
        var on = [[Double]](repeating: [], count: known.count)
        for t in kicks.values {
            let i = min(notes.count - 1, max(0, Int((t * Self.steps).rounded()))), b = Double(notes[i].bpm)
            guard let k = known.firstIndex(where: { abs(b / $0.bpm - 1) < 0.02 }) else { continue }
            let x = notes[i].beat + (t - Double(i) / Self.steps) * b / 60
            if abs(x - x.rounded()) < 0.12 { on[k].append(t) }
        }
        return zip(known, on).map { ($0.bpm, $1.sorted()) }
    }

    /// How well `times` fit a pulse of `f` a second, 1 when they are all whole periods apart,
    /// and where in the period they are.
    private static func pulse(_ times: ArraySlice<Double>, _ f: Double) -> (fit: Double, phase: Double) {
        var c = 0.0, s = 0.0
        for t in times {
            let a = 2 * Double.pi * (t * f - (t * f).rounded(.down))
            c += cos(a)
            s += sin(a)
        }
        return ((c * c + s * s).squareRoot() / Double(max(1, times.count)), atan2(s, c) / (2 * Double.pi))
    }

    private func line(_ before: SongGrid?) -> SongGrid? {
        // An intro can have another tempo for long, but there are few kicks in it.
        let tempos = onBeat(), all = tempos.reduce(0) { $0 + $1.kicks.count }
        guard let (bpm, on) = tempos.max(by: { $0.kicks.count < $1.kicks.count }), Double(on.count) > 0.6 * Double(all),
              on.count >= 24, let first = on.first, let last = on.last, last - first > 24 else { return nil }
        // By half beats: where the ear was half a beat off, its kicks still lie on the line.
        let half = 2 * bpm / 60, step = 0.2 / (last - first)
        var best = (fit: 0.0, f: half)
        for f in stride(from: half * 0.985, through: half * 1.015, by: step) {
            let fit = Self.pulse(on[...], f).fit
            if fit > best.fit { best = (fit, f) }
        }
        // Library songs from a machine have 0.84 to 0.99, or a little less and a tempo that is a
        // whole number; played ones up to 0.7 on the whole.
        let whole = last - first > 60 && abs(30 * best.f - (30 * best.f).rounded()) < 0.05, sure = before != nil || whole
        guard best.fit > (sure ? 0.70 : 0.80) else { return nil }
        // The straight line through them, exactly.
        var f = best.f, phase = Self.pulse(on[...], f).phase
        for _ in 0..<2 {
            var n = 0.0, sk = 0.0, st = 0.0, skk = 0.0, skt = 0.0
            for t in on {
                let k = (t * f - phase).rounded()
                guard abs(t * f - phase - k) < 0.15 else { continue }
                n += 1; sk += k; st += t; skk += k * k; skt += k * t
            }
            let den = n * skk - sk * sk
            guard n >= 16, den > 0 else { return nil }
            let p = (n * skt - sk * st) / den
            f = 1 / p
            phase = (st - p * sk) / n * f
        }
        // All along, not only on the whole: a band that slowly gets faster is off in the middle.
        var good = 0.0, from = 0
        while from < on.count {
            var to = from
            while to < on.count, on[to] < on[from] + 16 { to += 1 }
            let here = Self.pulse(on[from..<to], f)
            var off = here.phase - phase
            off -= off.rounded()
            if abs(off) < 0.12, here.fit > 0.6 { good += Double(to - from) }
            from = to
        }
        guard good > (sure ? 0.75 : 0.85) * Double(on.count) else { return nil }
        return SongGrid(period: 2 / f, zero: Self.first(phase / f, 2 / f))
    }

    /// The first one that isn't before the song.
    private static func first(_ t: Double, _ period: Double) -> Double { t - (t / period).rounded(.down) * period }

    /// The beat or right between two: whichever suits all hits of the song better, by the same
    /// rules the ear goes by for the last seconds.
    private func onTheBeat(_ line: inout SongGrid, _ before: SongGrid?) {
        let period = line.period, wide = max(0.07, 0.036 / period)
        func suits(_ zero: Double) -> Double {
            var sum = 0.0
            for (times, sound) in [(kicks, BeatJudge.Sound.kick), (snares, .snare), (hats, .hats)] {
                for t in times.values {
                    let x = (t - zero) / period
                    sum += BeatJudge.fit(x - x.rounded(.down), sound, wide)
                }
            }
            guard let before else { return sum }
            let x = (before.zero - zero) / period
            return abs(x - x.rounded()) < 0.2 ? sum + 0.1 * abs(sum) : sum
        }
        let between = line.zero + line.period / 2
        if suits(between) > suits(line.zero) { line.zero = Self.first(between, line.period) }
    }

    /// Hip hop often comes out at twice its tempo. Then the snare isn't on every other beat
    /// but on every fourth.
    private func notTwiceAsFast(_ line: inout SongGrid, _ before: SongGrid?) {
        guard line.bpm > 130 else { return }
        // Once found out, it takes more to take it back.
        let limit = (before?.period ?? 0) > 1.5 * line.period ? 0.45 : 0.55
        var on = [0.0, 0, 0, 0]
        for t in snares.values {
            let x = (t - line.zero) / line.period, n = Int(x.rounded())
            if abs(x - x.rounded()) < 0.15, n >= 0 { on[n % 4] += 1 }
        }
        let all = on.reduce(0, +), most = on.max() ?? 0
        guard all >= 12, most > limit * all, let place = on.firstIndex(of: most) else { return }
        line.zero = Self.first(line.zero + Double(place) * line.period, 2 * line.period)
        line.period *= 2
    }

    // MARK: Bars and parts

    /// How much the song changes on each beat, counted from the line's first.
    private func votes(_ line: SongGrid) -> [Double] {
        let bands = Self.bands, beats = Int((Double(notes.count) / Self.steps - line.zero) / line.period)
        guard beats > 16 else { return [] }
        // Each beat's sound: the average of every band, in dB below its loudest.
        var level = [Double](repeating: 0, count: beats * bands), known = [Bool](repeating: false, count: beats)
        let rows = Self.steps / Double(Self.every)
        for n in 0..<beats {
            let from = (line.zero + (Double(n) - 0.05) * line.period) * rows, to = from + line.period * rows
            var count = 0.0
            for i in max(0, Int(from.rounded(.up)))..<max(0, Int(to.rounded(.up))) where (i + 1) * bands <= sound.count && sound[i * bands] >= 0 {
                for b in 0..<bands { level[n * bands + b] += Double(sound[i * bands + b]) }
                count += 1
            }
            known[n] = count > 0
            for b in 0..<bands { level[n * bands + b] = 10 * log10(level[n * bands + b] / max(1, count) + 1e-9) }
        }
        for b in 0..<bands {
            var top = -90.0
            for n in 0..<beats where known[n] { top = max(top, level[n * bands + b]) }
            for n in 0..<beats { level[n * bands + b] = max(-40, level[n * bands + b] - top) }
        }
        // The bars after a beat against those before it: one, two and four of them.
        var change = [Double](repeating: 0, count: beats)
        for wide in [4, 8, 16] where beats > 2 * wide {
            for n in wide..<(beats - wide) where !known[(n - wide)..<(n + wide)].contains(false) {
                var d = 0.0
                for b in 0..<bands {
                    var sum = 0.0
                    for k in 0..<wide { sum += level[(n + k) * bands + b] - level[(n - 1 - k) * bands + b] }
                    d += abs(sum) / Double(wide)
                }
                change[n] += d / Double(3 * bands)
            }
        }
        var votes = [Double](repeating: 0, count: beats)
        for n in 0..<beats where change[n] > 0 && change[n] == change[max(0, n - 3)...min(beats - 1, n + 3)].max() { votes[n] = change[n] }
        // The kick is back after three beats without: that is one as well.
        var kicked = [Bool](repeating: false, count: beats)
        for t in kicks.values {
            let x = (t - line.zero) / line.period, n = Int(x.rounded())
            if abs(x - x.rounded()) < 0.15, n >= 0, n < beats { kicked[n] = true }
        }
        for n in 3..<max(3, beats - 3) where kicked[n] && !kicked[(n - 3)..<n].contains(true) && kicked[(n + 1)...(n + 3)].contains(true) { votes[n] += 3 }
        return votes
    }

    /// Where the bars and the parts of the song begin. It changes on the first beat of a bar,
    /// mostly of every fourth or eighth bar: the kick comes back, something new plays. Of all
    /// ways to count to 32 again and again, this is the one with most of the changes on such a
    /// beat. Starting over in between costs something, inside a bar more than after a whole one.
    /// (The snare on 2 and 4 would be a hint as well, but claps can be anywhere: it did harm.)
    private func parts(_ votes: [Double]) -> [SongGrid.Part] {
        let size = 32
        var worth = [Double](repeating: 0, count: size)
        for (every, much) in [(4, 0.5), (8, 0.75), (16, 0.9), (32, 1.0)] {
            for s in stride(from: 0, to: size, by: every) {
                worth[s] = much
                // A change can show a beat late (a crash hides the first new kick), but never early.
                worth[s + 1] = 0.4 * much
            }
        }
        guard votes.count > size else { return [SongGrid.Part(from: 0, add: 0)] }
        var score = [Double](repeating: 0, count: size), from: [[Int]] = []
        for vote in votes {
            func best(_ of: [Int]) -> Int { of.max { score[$0] < score[$1] } ?? 0 }
            let bars = (0..<4).map { k in best(Array(stride(from: k, to: size, by: 4))) }, any = best(Array(0..<size))
            var next = score, came = [Int](repeating: 0, count: size)
            for s in 0..<size {
                let on = (s + size - 1) % size, bar = bars[on % 4]
                came[s] = on
                next[s] = score[on]
                if score[bar] - 8 > next[s] { came[s] = bar; next[s] = score[bar] - 8 }
                if score[any] - 20 > next[s] { came[s] = any; next[s] = score[any] - 20 }
                next[s] += vote * worth[s]
            }
            score = next
            from.append(came)
        }
        var count = [Int](repeating: 0, count: votes.count), s = score.firstIndex(of: score.max() ?? 0) ?? 0
        for n in votes.indices.reversed() {
            count[n] = s
            s = from[n][s]
        }
        var parts = [SongGrid.Part(from: 0, add: count[0])]
        for n in 1..<count.count where count[n] != (count[n - 1] + 1) % size {
            // On to the next number that fits, never back.
            let add = parts[parts.count - 1].add, more = (((count[n] - n - add) % size) + size) % size
            parts.append(SongGrid.Part(from: n, add: add + more))
        }
        return parts
    }
}
