import Foundation
import os

/// The DJ Lab's sound: decks that each go through three bands and a high-pass into one master, as the web Lab builds
/// it from Web Audio's nodes (src/lib/dj-lab/graph.ts). Change the two together: a made-up transition is compared
/// with what Chrome makes of it (mobile/ios/fixtures/lab-mix.json).
///
/// `render` runs on the audio thread: it never waits, and makes nothing new. What there is to play is worked out before
/// and handed over whole (`LabScore`).
public final class LabMixer: @unchecked Sendable {
    public let sampleRate: Double

    // The audio thread's.
    private var score = LabScore([]), now = 0, master: LabMaster, gate: Float = 1, isHeld = false
    private let bus: UnsafeMutablePointer<SIMD2<Double>>
    private static let piece = 256

    // Under the lock.
    private let lock: UnsafeMutablePointer<os_unfair_lock_s>
    private var next: LabScore?, told = 0, wantsRest = false

    /// The last scores: the last one to let go of a song shouldn't be the audio thread.
    private var kept: [(score: LabScore, until: Int)] = []

    /// Only the decks, without the master: for tests.
    private let isDry: Bool

    public convenience init(sampleRate: Double) { self.init(sampleRate: sampleRate, isDry: false) }

    init(sampleRate: Double, isDry: Bool) {
        self.sampleRate = sampleRate
        self.isDry = isDry
        master = LabMaster(sampleRate)
        bus = .allocate(capacity: Self.piece)
        bus.initialize(repeating: .zero, count: Self.piece)
        lock = .allocate(capacity: 1)
        lock.initialize(to: os_unfair_lock_s())
    }

    deinit {
        bus.deallocate()
        lock.deallocate()
    }

    private func locked<T>(_ what: () -> T) -> T {
        os_unfair_lock_lock(lock)
        defer { os_unfair_lock_unlock(lock) }
        return what()
    }

    /// How long it has played, in samples. It stands still while it rests.
    var time: Int { locked { told } }

    /// Play this from the next moment on. A deck that was there already plays on.
    func play(_ new: LabScore) {
        let now = locked { next = new; return told }
        for i in kept.indices where kept[i].until == .max { kept[i].until = now + Int(sampleRate) }
        kept.append((new, .max))
        tidy()
    }

    /// Let go of songs that are over.
    func tidy() {
        let now = time
        kept.removeAll { $0.until < now }
    }

    /// Let go of all songs. Only when nobody calls `render`.
    func clear() {
        locked { next = nil }
        score = LabScore([])
        kept = []
    }

    /// Fades out within a moment, and then stands still.
    var rests: Bool {
        get { locked { wantsRest } }
        set { locked { wantsRest = newValue } }
    }

    // MARK: The audio thread

    /// The next `count` samples.
    public func render(_ left: UnsafeMutablePointer<Float>, _ right: UnsafeMutablePointer<Float>, _ count: Int) {
        // Somebody is just writing there: it can wait until the next time.
        if os_unfair_lock_trylock(lock) {
            if let new = next { score = new; next = nil }
            isHeld = wantsRest
            told = now
            os_unfair_lock_unlock(lock)
        }
        var done = 0
        while done < count {
            let n = min(Self.piece, count - done), l = left + done, r = right + done
            done += n
            if isHeld, gate == 0 {
                for i in 0..<n { l[i] = 0; r[i] = 0 }
                continue
            }
            for i in 0..<n { bus[i] = .zero }
            for part in score.parts { part.deck.play(part, into: bus, at: now, n) }
            if isDry { for i in 0..<n { l[i] = Float(bus[i].x); r[i] = Float(bus[i].y) } } else { master.run(bus, l, r, n) }
            now += n
            guard isHeld || gate < 1 else { continue }
            let step: Float = (isHeld ? -1 : 1) / Float(0.012 * sampleRate)
            for i in 0..<n {
                gate = min(1, max(0, gate + step))
                l[i] *= gate
                r[i] *= gate
            }
        }
    }
}

/// What plays: made anew for every change, and nothing in it changes.
final class LabScore: @unchecked Sendable {
    struct Part {
        let deck: LabDeck
        /// How it goes out, once that is known.
        let going: LabMove?
        /// When it is gone, in samples of the mixer's time. `softly`: with a very short fade.
        let ends: Double, softly: Bool

        init(_ deck: LabDeck, going: LabMove? = nil, ends: Double = .infinity, softly: Bool = false) {
            (self.deck, self.going, self.ends, self.softly) = (deck, going, ends, softly)
        }
    }
    let parts: [Part]
    init(_ parts: [Part]) { self.parts = parts }
}

/// How the bands of a deck open or close, and what its high-pass does.
final class LabMove: @unchecked Sendable {
    /// 64 points a bar.
    fileprivate let lo, mid, hi: [Float], begins: Double, pace: Double
    /// The high-pass: from each moment on this many Hz, or on the way there from the one before.
    struct Turn { let at, hz: Double; let glides: Bool }
    private let turns: [Turn]

    /// `begins`: when, in samples; `bar`: a bar in samples.
    init(_ gains: (Double) -> LabGains, bars: Double, begins: Double, bar: Double, turns: [Turn] = []) {
        lo = LabPlan.curve({ gains($0).lo }, 0, bars)
        mid = LabPlan.curve({ gains($0).mid }, 0, bars)
        hi = LabPlan.curve({ gains($0).hi }, 0, bars)
        self.begins = begins
        pace = Double(lo.count - 1) / (bars * bar)
        self.turns = turns
    }

    /// B's: silent until its cue, then open up to the swap and a bar past it.
    static func coming(_ p: LabPlan, at begins: Double, bar: Double) -> LabMove {
        var turns: [Turn] = []
        if let cut = p.lowCut {
            // Its low end stays out until its drop, and opens on the beat, over 1/32 of a bar: no click.
            let drop = begins + cut.to * bar, opens = max(begins, drop - bar / 32)
            turns = cut.f0 == cut.f1 ? [Turn(at: -.infinity, hz: cut.f0, glides: false), Turn(at: opens, hz: cut.f0, glides: false)]
                : [Turn(at: -.infinity, hz: cut.f0, glides: false), Turn(at: max(begins, begins + cut.from * bar), hz: cut.f0, glides: false), Turn(at: opens, hz: cut.f1, glides: true)]
            turns.append(Turn(at: drop, hz: Self.open, glides: true))
        }
        return LabMove(p.coming, bars: Double(max(p.N, p.S + 4) + 2), begins: begins, bar: bar, turns: turns)
    }

    /// A's: its bands from there on, and its high-pass.
    static func going(_ p: LabPlan, at begins: Double, bar: Double) -> LabMove {
        var turns: [Turn] = []
        if let s = p.sweep {
            turns = [Turn(at: begins, hz: open, glides: false), Turn(at: begins + s.from * bar, hz: s.f0, glides: false), Turn(at: begins + s.to * bar, hz: s.f1, glides: true)]
        } else if let cut = p.lowCut {
            let at = begins + cut.from * bar
            turns = [Turn(at: max(begins, at - bar / 32), hz: open, glides: false), Turn(at: at, hz: cut.f0, glides: true)]
            if cut.f1 != cut.f0 { turns.append(Turn(at: begins + cut.to * bar, hz: cut.f1, glides: true)) }
        }
        return LabMove(p.going, bars: Double(p.N + 1), begins: begins, bar: bar, turns: turns)
    }

    /// The high-pass lets everything through.
    static let open = 10.0

    /// Nil before the first turn.
    fileprivate func hz(at t: Double) -> Double? {
        var now: Double?, since = 0.0
        for turn in turns {
            if t >= turn.at { now = turn.hz; since = turn.at; continue }
            guard turn.glides, let from = now else { return now }
            return from * pow(turn.hz / from, (t - since) / (turn.at - since))
        }
        return now
    }
}

/// One song at one speed. Vinyl: played quicker, it sounds higher.
final class LabDeck: @unchecked Sendable {
    let sound: LabSound
    /// How many samples of the song go by with each that is played.
    let step: Double
    /// When it begins, in samples of the mixer's time, and where in the song that is, in samples of the song.
    let begins: Double, from: Double
    private let gain: Double, coming: LabMove?, softly: Bool
    let trim: Double
    /// Between two samples: what a sharp low-pass makes of the 16 around it. Empty: a straight line, as Web Audio does it.
    private let weights: [Float]

    // The audio thread's: both channels at once.
    private var high1: Pair, high2: Pair, low1: Pair, low2: Pair, turned: Pair, rest1: Pair, rest2: Pair, mid1: Pair, mid2: Pair, top1: Pair, top2: Pair
    private var hz = LabMove.open
    private let sampleRate: Double

    /// `trim`: louder or softer, in dB. `softly`: with a very short fade, for a song that is cut into.
    init(_ sound: LabSound, rate: Double, begins: Double, from: Double, sampleRate: Double, trim: Double = 0, coming: LabMove? = nil, softly: Bool = false, straight: Bool = false) {
        (self.sound, self.begins, self.coming, self.softly, self.sampleRate) = (sound, begins, coming, softly, sampleRate)
        step = rate * sound.sampleRate / sampleRate
        self.from = from * sound.sampleRate
        self.trim = trim
        gain = pow(10, trim / 20)
        weights = straight ? [] : Self.sharp(step)
        func f(_ kind: LabFilter.Kind, _ hz: Double, _ q: Double = 0.5.squareRoot()) -> Pair { Pair(LabFilter(kind, hz, sampleRate, q: q)) }
        (high1, high2) = (f(.high, LabMove.open, Self.edge), f(.high, LabMove.open, Self.edge))
        // Two filters in a row each: the bands add up to what went in, only turned in phase, and so the lows are too.
        (low1, low2, turned) = (f(.low, 150), f(.low, 150), f(.all, 2000))
        (rest1, rest2, mid1, mid2, top1, top2) = (f(.high, 150), f(.high, 150), f(.low, 2000), f(.low, 2000), f(.high, 2000), f(.high, 2000))
    }

    /// Web Audio takes a high-pass's Q in dB, and the web Lab gives it 0.707.
    private static let edge = pow(10, 0.5.squareRoot() / 20)

    /// Where in the song it is at `t`, in seconds.
    func place(at t: Double) -> Double { (from + (t - begins) * step) / sound.sampleRate }
    /// When it is there.
    func time(of place: Double) -> Double { begins + (place * sound.sampleRate - from) / step }

    private static let phases = 256

    /// The 16 weights for each place between two samples.
    private static func sharp(_ step: Double) -> [Float] {
        let edge = 0.95 * min(1, 1 / step)
        var out: [Float] = []
        out.reserveCapacity((phases + 1) * 16)
        for p in 0...phases {
            let row = (0..<16).map { k -> Double in
                let x = Double(k - 7) - Double(p) / Double(phases), w = x / 8, a = Double.pi * x * edge
                guard abs(w) < 1 else { return 0 }
                return (a == 0 ? 1 : sin(a) / a) * (0.42 + 0.5 * cos(.pi * w) + 0.08 * cos(2 * .pi * w))
            }
            let sum = row.reduce(0, +)
            out += row.map { Float($0 / sum) }
        }
        return out
    }

    /// Adds `n` samples from `now` on.
    fileprivate func play(_ part: LabScore.Part, into bus: UnsafeMutablePointer<SIMD2<Double>>, at now: Int, _ n: Int) {
        let t0 = Double(now), a = Int(min(Double(n), max(0, (begins - t0).rounded(.up)))), b = Int(min(Double(n), max(0, (part.ends - t0).rounded(.up))))
        guard a < b else { return }
        let samples = sound.samples, count = sound.count, soft = 0.004 * sampleRate, coming = coming, going = part.going
        // Copies: through `self` every one of them would be looked up again for every sample.
        var (h1, h2, l1, l2, ap, r1, r2, m1, m2, t1, t2) = (high1, high2, low1, low2, turned, rest1, rest2, mid1, mid2, top1, top2)
        weights.withUnsafeBufferPointer { weights in
            var i = a
            while i < b {
                // The high-pass turns every eight samples, that is often enough for any ear.
                let wants = going?.hz(at: t0 + Double(i)) ?? coming?.hz(at: t0 + Double(i)) ?? LabMove.open
                if wants != hz {
                    hz = wants
                    let f = LabFilter(.high, wants, sampleRate, q: Self.edge)
                    h1.tune(f)
                    h2.tune(f)
                }
                let stop = min(b, i + 8)
                while i < stop {
                    let t = t0 + Double(i), at = from + (t - begins) * step, whole = at.rounded(.down), s = Int(whole), x = at - whole
                    var v = SIMD2<Double>.zero
                    if let table = weights.baseAddress, weights.count > 0 {
                        let p = x * Double(Self.phases), row = Int(p), f = Float(p - Double(row)), w0 = table + 16 * row, w1 = w0 + 16
                        var l: Float = 0, r: Float = 0
                        if s >= 7, s + 8 < count {
                            let q = samples + 2 * (s - 7)
                            for k in 0..<16 { let c = w0[k] + (w1[k] - w0[k]) * f; l += c * Float(q[2 * k]); r += c * Float(q[2 * k + 1]) }
                        } else {
                            for k in 0..<16 where s - 7 + k >= 0 && s - 7 + k < count {
                                let c = w0[k] + (w1[k] - w0[k]) * f, q = samples + 2 * (s - 7 + k)
                                l += c * Float(q[0])
                                r += c * Float(q[1])
                            }
                        }
                        v = SIMD2(Double(l), Double(r)) / 32768
                    } else if s >= 0, s < count {
                        let q = samples + 2 * s, e = samples + 2 * min(count - 1, s + 1)
                        let one = SIMD2(Double(q[0]), Double(q[1])), two = SIMD2(Double(e[0]), Double(e[1]))
                        v = (one + (two - one) * x) / 32768
                    }
                    let y = h2.run(h1.run(v)), rest = r2.run(r1.run(y))
                    var bands = SIMD3<Double>(repeating: 1)
                    if let g = coming?.gains(at: t) { bands *= g }
                    if let g = going?.gains(at: t) { bands *= g }
                    var out = (ap.run(l2.run(l1.run(y))) * bands.x + m2.run(m1.run(rest)) * bands.y + t2.run(t1.run(rest)) * bands.z) * gain
                    if softly, t - begins < soft { out *= (t - begins) / soft }
                    if part.softly, part.ends - t < soft { out *= max(0, (part.ends - t) / soft) }
                    bus[i] += out
                    i += 1
                }
            }
        }
        (high1, high2, low1, low2, turned, rest1, rest2, mid1, mid2, top1, top2) = (h1, h2, l1, l2, ap, r1, r2, m1, m2, t1, t2)
    }

    /// One filter for both channels. It remembers what went in and came out, as Chrome's does: turned while it
    /// plays, any other kind rumbles in another way.
    private struct Pair {
        private var b0, b1, b2, a1, a2: Double
        private var x1 = SIMD2<Double>.zero, x2 = SIMD2<Double>.zero, y1 = SIMD2<Double>.zero, y2 = SIMD2<Double>.zero

        init(_ f: LabFilter) { (b0, b1, b2, a1, a2) = (f.b0, f.b1, f.b2, f.a1, f.a2) }
        mutating func tune(_ f: LabFilter) { (b0, b1, b2, a1, a2) = (f.b0, f.b1, f.b2, f.a1, f.a2) }

        @inline(__always) mutating func run(_ x: SIMD2<Double>) -> SIMD2<Double> {
            let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            (x2, x1, y2, y1) = (x1, x, y1, y)
            return y
        }
    }
}

extension LabMove {
    /// How far the three bands are open; nil before it begins, when it has nothing to say.
    @inline(__always) fileprivate func gains(at t: Double) -> SIMD3<Double>? {
        guard t >= begins else { return nil }
        let x = (t - begins) * pace, last = lo.count - 1
        if x >= Double(last) { return SIMD3(Double(lo[last]), Double(mid[last]), Double(hi[last])) }
        let i = Int(x), f = x - Double(i)
        func at(_ a: [Float]) -> Double { Double(a[i]) + (Double(a[i + 1]) - Double(a[i])) * f }
        return SIMD3(at(lo), at(mid), at(hi))
    }
}

/// Everything together: room for two songs at once, a compressor, and a clip that is straight up to 0.8 and never
/// passes 0.98. The compressor is Chrome's (DynamicsCompressor in Blink) with the web Lab's settings: threshold -6 dB,
/// ratio 20, no knee, 3 ms to close, 150 ms to open.
struct LabMaster {
    private let sampleRate: Float
    private let ahead: Int
    private var wait: [SIMD2<Float>]
    private var at = 0, inPiece = 0
    private var detector: Float = 0, gain: Float = 1, worst: Float = -1, envelope: Float = 1, goal: Float = 1

    private static let threshold: Float = -6, ratio: Float = 20
    private let edge: Float, k: Float, kneeY: Float, makeUp: Float, openSamples: Float, curve: (Float, Float, Float, Float, Float)

    init(_ rate: Double) {
        sampleRate = Float(rate)
        ahead = max(1, Int(Float(0.006) * Float(rate)))
        wait = [SIMD2<Float>](repeating: .zero, count: ahead)
        let edge = Self.linear(Self.threshold)
        self.edge = edge
        // How quickly it bends over the threshold, so that it is as flat there as the ratio says.
        func bent(_ x: Float, _ k: Float) -> Float { x < edge ? x : edge + (1 - exp(-k * (x - edge))) / k }
        func slope(_ x: Float, _ k: Float) -> Float {
            let x2 = x * 1.001
            return (Self.dB(bent(x2, k)) - Self.dB(bent(x, k))) / (Self.dB(x2) - Self.dB(x))
        }
        var lo: Float = 0.1, hi: Float = 10000, k: Float = 5
        for _ in 0..<15 {
            if slope(edge, k) < 1 / Self.ratio { hi = k } else { lo = k }
            k = (lo * hi).squareRoot()
        }
        self.k = k
        kneeY = Self.dB(bent(edge, k))
        let full = Self.linear(kneeY + (0 - Self.threshold) / Self.ratio)
        makeUp = pow(1 / full, 0.6)
        openSamples = 0.0025 * Float(rate)
        // How long it takes to open, by how far it is closed: a curve through four points.
        let release = Float(rate) * 0.15, y1 = release * 0.09, y2 = release * 0.16, y3 = release * 0.42, y4 = release * 0.98
        curve = (0.9999999999999998 * y1 + 1.8432219684323923e-16 * y2 - 1.9373394351676423e-16 * y3 + 8.824516011816245e-18 * y4,
                 -1.5788320352845888 * y1 + 2.3305837032074286 * y2 - 0.9141194204840429 * y3 + 0.1623677525612032 * y4,
                 0.5334142869106424 * y1 - 1.272736789213631 * y2 + 0.9258856042207512 * y3 - 0.18656310191776226 * y4,
                 0.08783463138207234 * y1 - 0.1694162967925622 * y2 + 0.08588057951595272 * y3 - 0.00429891410546283 * y4,
                 -0.042416883008123074 * y1 + 0.1115693827987602 * y2 - 0.09764676325265872 * y3 + 0.028494263462021576 * y4)
    }

    private static func linear(_ dB: Float) -> Float { pow(10, 0.05 * dB) }
    private static func dB(_ x: Float) -> Float { x > 0 ? 20 * log10(x) : -1000 }

    /// Every 32 samples: where the gain has to go, and how quickly.
    private mutating func look() {
        goal = asin(min(1, detector)) / (.pi / 2)
        var off = Self.dB(gain / goal)
        if goal > gain { // opens
            worst = -1
            if !off.isFinite { off = -1 }
            let x = 0.25 * (min(0, max(-12, off)) + 12), x2 = x * x
            envelope = Self.linear(5 / (curve.0 + curve.1 * x + curve.2 * x2 + curve.3 * x2 * x + curve.4 * x2 * x2))
        } else { // closes, as quickly as the most it had to close since it began
            if !off.isFinite { off = 1 }
            if worst == -1 || worst < off { worst = off }
            envelope = 1 - pow(0.25 / max(0.5, worst), 1 / (0.003 * sampleRate))
        }
    }

    mutating func run(_ bus: UnsafePointer<SIMD2<Double>>, _ left: UnsafeMutablePointer<Float>, _ right: UnsafeMutablePointer<Float>, _ n: Int) {
        for i in 0..<n {
            if inPiece == 0 { look() }
            inPiece = (inPiece + 1) & 31
            let x = SIMD2<Float>(Float(bus[i].x), Float(bus[i].y)) * 0.6
            // What comes out now came in 6 ms ago: by then it is known how loud it gets.
            let out = wait[at]
            wait[at] = x
            at = at + 1 == ahead ? 0 : at + 1
            let loud = max(abs(x.x), abs(x.y))
            let shaped = loud < edge ? loud : Self.linear(kneeY + (Self.dB(loud) - Self.threshold) / Self.ratio)
            let closed: Float = loud <= 0.0001 ? 1 : shaped / loud
            let opens = Self.linear(max(2, -Self.dB(closed)) / openSamples) - 1
            detector = min(1, detector + (closed - detector) * (closed > detector ? opens : 1))
            if envelope < 1 { gain += (goal - gain) * envelope } else { gain = min(1, gain * envelope) }
            let y = out * (0.8 * makeUp * sin(.pi / 2 * gain))
            left[i] = Self.clip(y.x)
            right[i] = Self.clip(y.y)
        }
    }

    private static func clip(_ x: Float) -> Float {
        let a = abs(x)
        return a < 0.8 ? x : (x < 0 ? -1 : 1) * (0.8 + 0.18 * tanh((a - 0.8) / 0.18))
    }
}
