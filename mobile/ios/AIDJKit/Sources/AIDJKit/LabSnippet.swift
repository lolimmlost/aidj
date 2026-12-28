import Foundation

/// A mix to look at: how loud both songs are, from eight bars before it to eight bars after it.
public struct LabPicture: Equatable, Sendable {
    /// 0...1, from left to right, the same number for both.
    public let a, b: [Float]
    /// In seconds from the left: how long it is, and where the second song begins.
    let seconds, entry: Double
    /// 0...1 from left to right: the second song begins, the bass goes, it changes over, and the first song is gone.
    public let begins, cut, swap, ends: Double
    /// How wide a bar of the old song is, 0...1.
    public let bar: Double

    static let columns = 96, around = 8

    /// `rateA`: how quickly the first song plays.
    init(_ A: LabSet.Track, _ B: LabSet.Track, _ plan: LabPlan, rateA: Double) {
        let a = A.analysis, b = B.analysis, bar = a.barLen / rateA, rateB = plan.jump.map { $0.toBpm / b.bpm } ?? b.barLen / bar, barB = b.barLen / rateB
        let entry = Double(min(Self.around, plan.entryA)) * bar, u = b.time(ofBar: plan.cueB)
        let mixed = plan.jump == nil ? Double(max(plan.N + 1, plan.S + 4)) * bar : max(Double(plan.N) * bar, Double(plan.S + 1) * barB)
        // No longer than the second song is.
        let seconds = max(entry + 1, min(entry + mixed + Double(Self.around) * barB, entry + (B.sound.seconds - u) / rateB))
        let step = seconds / Double(Self.columns), t = a.time(ofBar: plan.entryA)
        func open(_ g: LabGains) -> Double { (g.lo + g.mid + g.hi) / 3 }
        func levels(_ sound: LabSound, _ place: (Double) -> Double, _ gain: (Double) -> Double) -> [Float] {
            let raw = (0..<Self.columns).map { i in sound.level(from: place(Double(i) * step), to: place(Double(i + 1) * step)) }, top = max(raw.max() ?? 0, 1e-4)
            return raw.enumerated().map { i, x in Float(Double(x / top) * gain((Double(i) + 0.5) * step - entry)) }
        }
        self.a = levels(A.sound, { t + ($0 - entry) * rateA }) { open(plan.going($0 / bar)) }
        self.b = levels(B.sound, { u + ($0 - entry) * rateB }) { $0 < 0 ? 0 : open(plan.coming($0 / barB)) }
        let swap = entry + Double(plan.S) * barB
        (self.seconds, self.entry, begins, self.swap) = (seconds, entry, entry / seconds, min(1, swap / seconds))
        self.bar = bar / seconds
        cut = plan.jump == nil && plan.bass == .swap ? (swap - plan.kill * bar) / seconds : self.swap
        ends = min(1, (entry + Double(plan.N) * bar) / seconds)
    }
}

extension LabSound {
    /// How loud it is there, roughly: every eighth sample will do.
    func level(from t0: Double, to t1: Double) -> Float {
        let i0 = max(0, min(count, Int(t0 * sampleRate))), i1 = max(i0, min(count, Int(t1 * sampleRate)))
        guard i1 > i0 else { return 0 }
        var sum: Float = 0, n: Float = 0
        for i in stride(from: i0, to: i1, by: 8) {
            let x = (Float(samples[2 * i]) + Float(samples[2 * i + 1])) / 65536
            sum += x * x
            n += 1
        }
        return (sum / n).squareRoot()
    }
}

/// One mix of a set, to hear again: from eight bars before it to eight bars after it, made anew from the two songs with
/// the same decks as in the set (src/lib/dj-lab/ab.ts, renderVariant). It is no recording.
///
/// As with a set, somebody has to call the mixer's `render`, and `tick` a few times a second.
@MainActor
public final class LabSnippet {
    public nonisolated let picture: LabPicture, plan: LabPlan
    /// As it was, to the bar. An old set only kept the kind and the length: then the rules had to fill in the rest.
    public nonisolated let isExact: Bool
    public nonisolated var seconds: Double { picture.seconds }
    /// Again and again.
    public var repeats = true
    public private(set) var isPlaying = false

    private let mixer: LabMixer
    private nonisolated let A, B: LabSet.Track, lock: LabLock?, rateA: Double, options: LabPlan.Options
    /// When this round began, on the mixer's clock, and what plays of it; the next one, once it is near.
    private var zero = 0.0, parts: [LabScore.Part] = [], next: (zero: Double, parts: [LabScore.Part])?
    /// Where to go on.
    private var rest = 0.0
    /// Between two rounds.
    private static let gap = 0.6

    /// Nil when the two can't be mixed (any more).
    public static func make(_ m: LabSavedSet.Mix, _ from: LabSet.Track, _ to: LabSet.Track, _ mixer: LabMixer, hard: Bool) async -> LabSnippet? {
        await Task.detached(priority: .userInitiated) { LabSnippet(m, from, to, mixer, hard: hard) }.value
    }

    nonisolated init?(_ m: LabSavedSet.Mix, _ from: LabSet.Track, _ to: LabSet.Track, _ mixer: LabMixer, hard: Bool) {
        let bpm = m.bpm > 0 ? m.bpm : LabMath.round(from.analysis.bpm * 10) / 10
        let a = from.analysis.fitted(to: bpm), fitted = to.analysis.fitted(to: bpm), far = abs(bpm / fitted.bpm - 1) > LabPick.maxStretch
        let A = LabSet.Track(from.song, from.sound, a), B = LabSet.Track(to.song, to.sound, far ? to.analysis : fitted)
        let known = m.plan ?? (far ? nil : m.chosen?.plan(a, B.analysis, .init(mode: m.mode, fromBar: 0, floorBar: a.de, setBpm: bpm, hard: hard)))
        var was = known.flatMap { ($0.jump != nil) == far && $0.fits(a, B.analysis) ? $0 : nil }
        was?.hold = 0
        // As if the first song had come in on its drop.
        let o = LabPlan.Options(mode: m.mode, fromBar: 0, floorBar: a.de, setBpm: bpm, recipe: m.wishes(into: B.analysis), hard: hard)
        guard let plan = was ?? (far ? LabPlan.jump(a, B.analysis, o) : LabPlan.make(a, B.analysis, o)) else { return nil }
        rateA = bpm / a.bpm
        lock = far ? nil : LabSet.check(A, B, plan, rateA)
        self.plan = plan.held(by: lock).plan
        picture = LabPicture(A, B, self.plan, rateA: rateA)
        (self.A, self.B, self.mixer, isExact, options) = (A, B, mixer, was != nil, o)
    }

    /// The same two songs, mixed another way.
    private nonisolated init(_ s: LabSnippet, _ plan: LabPlan) {
        (A, B, mixer, rateA, options, isExact) = (s.A, s.B, s.mixer, s.rateA, s.options, true)
        lock = LabSet.check(A, B, plan, rateA)
        self.plan = plan.held(by: lock).plan
        picture = LabPicture(A, B, self.plan, rateA: rateA)
    }
    public func with(_ plan: LabPlan) async -> LabSnippet { await Task.detached(priority: .userInitiated) { LabSnippet(self, plan) }.value }

    /// To change it by hand. Nil for a tempo jump.
    public var edit: LabEdit? {
        var o = options
        // The places the rules offer are those around this mix, not at the song's first drop.
        (o.fromBar, o.recipe) = (max(0, plan.entryA - 32), nil)
        return LabEdit(A.analysis, B.analysis, plan, o)
    }

    private var clock: Double { Double(mixer.time) }

    /// Where it is, in seconds.
    public var place: Double { isPlaying ? max(0, min(seconds, (clock - zero) / mixer.sampleRate)) : rest }

    /// Goes on, or from there.
    /// `instead`: of this one, which goes at that moment.
    public func play(from place: Double? = nil, instead other: LabSnippet? = nil) {
        var x = place ?? rest
        if x >= seconds - 0.1 || x < 0 { x = 0 }
        let at = clock + 0.12 * mixer.sampleRate // locked, the phone asks for a tenth of a second at a time
        let before = isPlaying ? parts : other?.isPlaying == true ? other!.parts : []
        other?.letGo()
        let old = before.map { LabScore.Part($0.deck, going: $0.going, ends: min($0.ends, at), softly: true) }
        zero = at - x * mixer.sampleRate
        parts = round(zero, from: x)
        next = nil
        isPlaying = true
        mixer.rests = false
        mixer.play(LabScore(old + parts))
    }

    /// Another place in it. At rest it only goes there.
    public func jump(to place: Double) { if isPlaying { play(from: place) } else { rest = max(0, min(seconds, place)) } }

    public func pause() {
        guard isPlaying else { return }
        rest = place
        stop()
    }

    private func letGo() { if isPlaying { rest = place }; (isPlaying, parts, next) = (false, [], nil) }

    private func stop() {
        isPlaying = false
        let now = clock + 0.05 * mixer.sampleRate
        mixer.play(LabScore(parts.map { LabScore.Part($0.deck, going: $0.going, ends: min($0.ends, now), softly: true) }))
        (parts, next) = ([], nil)
    }

    public func tick() {
        mixer.tidy()
        guard isPlaying else { return }
        let rate = mixer.sampleRate, end = zero + seconds * rate
        if let n = next, clock >= n.zero { (zero, parts, next) = (n.zero, n.parts, nil) }
        if repeats, next == nil, clock > end - 2 * rate {
            let again = end + Self.gap * rate, all = round(again, from: 0)
            next = (again, all)
            mixer.play(LabScore(parts + all))
        } else if !repeats {
            if next != nil { next = nil; mixer.play(LabScore(parts)) }
            if clock >= end { rest = 0; stop() }
        }
    }

    /// Both songs from second `x` of it on, when it began at `zero`.
    private func round(_ zero: Double, from x: Double) -> [LabScore.Part] {
        let rate = mixer.sampleRate, now = zero + x * rate, a = A.analysis, entry = zero + picture.entry * rate, end = zero + seconds * rate
        let p = LabSet.meet(a, B.analysis, plan, lock, entry: entry, rateA: rateA, rate)
        // Its last bar fades: a song cut off in the middle is a fright.
        func fade(_ t: Double) -> LabGains { let g = max(0, min(1, 1 - t)); return LabGains(lo: g, mid: g, hi: g) }
        var all: [LabScore.Part] = []
        if now < p.end {
            let from = a.time(ofBar: plan.entryA) + (now - entry) / rate * rateA
            all.append(LabScore.Part(LabDeck(A.sound, rate: rateA, begins: now, from: from, sampleRate: rate, softly: true), going: .going(plan, at: entry, bar: p.bar), ends: min(p.end, end)))
        }
        let begins = max(p.begins, now), trim = max(-6, min(6, a.dropLevel() - B.analysis.dropLevel()))
        let deck = LabDeck(B.sound, rate: p.rate, begins: begins, from: p.from + (begins - p.begins) / rate * p.rate, sampleRate: rate, trim: trim,
                           coming: .coming(plan, at: entry, bar: p.barB), softly: begins > p.begins)
        all.append(LabScore.Part(deck, going: LabMove(fade, bars: 1, begins: end - p.barB, bar: p.barB), ends: end))
        return all
    }
}
