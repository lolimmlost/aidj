import Accelerate
import Foundation

/// Finds the kicks and the tempo in what plays, sample by sample. The web visualizers'
/// detector (public/visualizer/kick-worklet.js) in Swift: how it works, and which numbers
/// were measured on library songs, is explained there. Change the two together: the tests
/// of both sides run the same beats (mobile/ios/fixtures/drum-hits.json).
///
/// Times are seconds of sound fed so far, not the clock's.
public final class KickDetector {
    /// Where kicks live, in Hz. The sub and the bass below are left out: they hold through the whole beat.
    private static let lowBands: [(Double, Double)] = [(70, 90), (90, 110), (110, 130), (130, 160)]

    // Gates, as tuned on library songs against the Transition Lab's beat grids.
    private static let clearStrength = 2.5, clearZ = 1.6, clickAtLeast = 1.0, clickOrStrength = 4.0, loudAtLeast = 0.25
    private static let softStrength = 1.2, softZ = 0.6, unlockedBoost = 1.5, unlockedGap = 0.25

    private struct Filter {
        enum Kind { case low, high }
        let b0, b1, b2, a1, a2: Double
        var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0

        init(_ kind: Kind, _ hz: Double, _ sampleRate: Double) {
            let w = 2 * Double.pi * hz / sampleRate
            let cw = cos(w), alpha = sin(w) / (2 * 0.707), a0 = 1 + alpha
            switch kind {
            case .low: b0 = (1 - cw) / 2 / a0; b1 = (1 - cw) / a0; b2 = b0
            case .high: b0 = (1 + cw) / 2 / a0; b1 = -(1 + cw) / a0; b2 = b0
            }
            a1 = -2 * cw / a0
            a2 = (1 - alpha) / a0
        }

        @inline(__always) mutating func run(_ x: Double) -> Double {
            let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x; y2 = y1; y1 = y
            return y
        }
    }

    /// One frequency band: two filters and how loud what passes them is.
    private struct Band {
        var first: Filter, second: Filter
        var env = 0.0
        /// The last 16 hops.
        var past = [Float](repeating: 0, count: 16)

        @inline(__always) mutating func hear(_ x: Double, _ attack: Double, _ release: Double) {
            let y = abs(second.run(first.run(x)))
            env = y > env ? attack * env + (1 - attack) * y : release * env + (1 - release) * y
        }
    }

    public let sampleRate: Double
    private var heard = 0
    private var low: [Band]
    private var click: Band
    /// Attack 1.5 ms, release 40 ms.
    private let attack: Double, release: Double
    /// The filters are read every ~1.33 ms.
    private let hop: Int
    private let hopSec: Double
    private var hopAt = 0
    private var pastAt = 0

    private var weights: [Double]
    private var riseOnBeat: [Double]
    private var riseBetween: [Double]

    /// How strongly something started, for the last ~1.5 s: what is usual here.
    private var usual = [Double](repeating: 0, count: 1125)
    private var usualAt = 0, usualCount = 0, usualSum = 0.0, usualSquares = 0.0
    private var last3 = [0.0, 0.0, 0.0]
    private var last3Rises: [[Double]]
    private var last3Click = [0.0, 0.0, 0.0]
    private var lastHit = -1.0
    private var loudest = 1e-6
    /// 0...1: the kick bands against their own loudest.
    public private(set) var level = 0.0
    /// The same as it is.
    public private(set) var loudness = 0.0

    /// ~8 s of the same, for the tempo.
    private var long: [Float]
    private var longAt = 0, longCount = 0, sinceTempo = 0
    private var job: TempoJob?
    private var switchVotes = 0

    /// The pulse, once it is found.
    public private(set) var isLocked = false
    /// Seconds per beat.
    public private(set) var period = 0.5
    /// When a beat was (or will be); the others are whole periods away.
    public private(set) var beatAt = 0.0
    private var hits: [Double] = []
    /// Hits it isn't certain of, once their loudness is known.
    public struct Maybe: Equatable, Sendable {
        public let at: Double
        /// Next to this song's clear kicks on the beat: 1 is the same.
        public let loud: Double
        /// The low end just after it against just before: 1 is no louder, a held bass note.
        public let rise: Double
        /// On the beat but faint: `takeHits` has it too, a snare's body can look like that.
        /// Between the beats: `takeHits` leaves it out. A bass note with a hat on it is far
        /// below a kick; a kick off the beat, or all of them when the beat is wrong, is not.
        public let onBeat: Bool
    }
    private var maybes: [Maybe] = []
    /// Hits whose loudness is still being watched: it peaks a moment after they start.
    private var watched: [Watched] = []
    private struct Watched {
        let at: Double, onBeat: Bool, certain: Bool, before: Double, start: Double
        var peak: Double, sum = 0.0, count = 0.0
        var rise: Double { sum / max(1, count) / max(0.02, before) }
    }
    private let patience: Double
    /// `level` in the last ~60 ms, the oldest at `recentAt`.
    private var recent = [Double](repeating: 0, count: 45)
    private var recentAt = 0
    private var usualPeak = 0.0
    /// The same at the very moment a kick is found, which tells most of it already.
    private var usualStart = 0.0
    private var lastLoud = -10.0
    /// Which of `hits` were faint.
    private var faint: Set<Double> = []

    public var bpm: Double? { isLocked ? 60 / period : nil }
    /// Seconds of sound so far.
    public var now: Double { Double(heard) / sampleRate }

    /// `patience`: how long to watch an uncertain hit before saying what it is. The longer, the
    /// surer: 0.07 s for somebody who listens ahead.
    public init(sampleRate: Double, patience: Double = 0.03) {
        self.sampleRate = sampleRate
        self.patience = patience
        low = Self.lowBands.map { Band(first: Filter(.high, $0.0, sampleRate), second: Filter(.low, $0.1, sampleRate)) }
        click = Band(first: Filter(.high, 1500, sampleRate), second: Filter(.high, 1500, sampleRate))
        attack = exp(-1 / (0.0015 * sampleRate))
        release = exp(-1 / (0.04 * sampleRate))
        hop = max(1, Int((sampleRate / 750).rounded()))
        hopSec = Double(hop) / sampleRate
        let n = Self.lowBands.count
        weights = [Double](repeating: 1, count: n)
        riseOnBeat = [Double](repeating: 0.5, count: n)
        riseBetween = [Double](repeating: 0.5, count: n)
        last3Rises = Array(repeating: [Double](repeating: 0, count: n), count: 3)
        long = [Float](repeating: 0, count: Int((8 / hopSec).rounded()))
    }

    /// Feed the sound as it goes on: no gaps, nothing twice.
    public func process(_ samples: UnsafeBufferPointer<Float>) {
        for s in samples {
            let x = Double(s)
            for i in low.indices { low[i].hear(x, attack, release) }
            click.hear(x, attack, release)
            heard += 1
            hopAt += 1
            if hopAt == hop { hopAt = 0; step() }
        }
    }

    public func process(_ samples: [Float]) { samples.withUnsafeBufferPointer(process) }

    /// The kicks since the last call, in seconds of sound: the same ones the web finds.
    public func takeHits() -> [Double] {
        defer { hits.removeAll(keepingCapacity: true); faint.removeAll(keepingCapacity: true) }
        return hits
    }

    /// Only those that are certainly kicks. The others come out of `takeMaybes`.
    public func takeClearHits() -> [Double] {
        let sure = hits.filter { !faint.contains($0) }
        hits.removeAll(keepingCapacity: true)
        faint.removeAll(keepingCapacity: true)
        return sure
    }

    /// Take this beat for the right one (see `BeatJudge`) instead of its own idea.
    public func follow(period: Double, beatAt: Double) {
        self.period = period
        self.beatAt = beatAt
        isLocked = true
    }

    /// Something has just hit, and whether it was a kick isn't decided yet.
    public var isWatching: Bool { watched.contains { !$0.certain } }

    /// The uncertain hits since the last call, each `patience` after it began.
    public func takeMaybes() -> [Maybe] {
        defer { maybes.removeAll(keepingCapacity: true) }
        return maybes
    }

    /// Where `t` is within its beat: 0 on the beat, just under 1 right before the next.
    public func phase(at t: Double) -> Double? {
        guard isLocked else { return nil }
        let p = (t - beatAt) / period
        return p - p.rounded(.down)
    }

    // MARK: Hits

    private func step() {
        func db(_ v: Double) -> Double { 20 * log10(v + 1e-7) }
        // How much each band rose over ~10 ms.
        let back = (pastAt + 8) % 16
        var rises = [Double](repeating: 0, count: low.count)
        for i in low.indices {
            rises[i] = max(0, db(low[i].env) - db(Double(low[i].past[back])))
            low[i].past[pastAt] = Float(low[i].env)
        }
        let clickRise = max(0, db(click.env) - db(Double(click.past[back])))
        click.past[pastAt] = Float(click.env)
        pastAt = (pastAt + 1) % 16

        let allWeights = weights.reduce(0, +)
        var strength = 0.0, env = 0.0
        for i in low.indices { strength += rises[i] * weights[i]; env += low[i].env * weights[i] }
        strength /= allWeights
        env /= allWeights
        loudest = max(env, loudest * 0.99995)
        loudness = env
        level = min(1, env / loudest)
        watch()
        recent[recentAt] = level
        recentAt = (recentAt + 1) % recent.count

        long[longAt] = Float(strength)
        longAt = (longAt + 1) % long.count
        longCount = min(long.count, longCount + 1)
        // The tempo, every 0.5 s and only a few lags per hop, so that no single frame does all of it.
        // From 5 s on: with less it often picks a wrong peak.
        sinceTempo += 1
        if sinceTempo >= Int((0.5 / hopSec).rounded()), job == nil, longCount >= Int((5 / hopSec).rounded()) {
            sinceTempo = 0
            job = TempoJob(at: Double(heard) / sampleRate, long: long, next: longAt, count: longCount, hopSec: hopSec)
        }
        if job?.work(lags: 4) == true, let done = job {
            job = nil
            finish(done)
        }

        // A peak is seen one hop late: the middle of the last three.
        last3.removeFirst(); last3.append(strength)
        last3Rises.removeFirst(); last3Rises.append(rises)
        last3Click.removeFirst(); last3Click.append(clickRise)
        let n = Double(usualCount)
        let mean = usualCount > 0 ? usualSum / n : 0
        let spread = usualCount > 0 ? max(0, usualSquares / n - mean * mean).squareRoot() : 0
        let known = usualCount
        let old = usual[usualAt], new = Double(Float(strength))
        usual[usualAt] = new
        usualAt = (usualAt + 1) % usual.count
        usualCount = min(usual.count, usualCount + 1)
        usualSum += new - old
        usualSquares += new * new - old * old

        let peak = last3[1]
        guard peak > last3[0], peak >= last3[2], known >= 300 else { return }
        let t = Double(heard - hop) / sampleRate
        guard t - lastHit >= 0.08 else { return }
        decide(t, peak, z: (peak - mean) / max(spread, 0.3), click: last3Click.max() ?? 0, rises: last3Rises[1])
    }

    private func watch() {
        guard !watched.isEmpty else { return }
        for i in watched.indices {
            watched[i].peak = max(watched[i].peak, level)
            if now - watched[i].at > 0.01 { watched[i].sum += level; watched[i].count += 1 }
        }
        while let w = watched.first, now - w.at > patience {
            let loud = usualPeak > 0 ? w.peak / usualPeak : 1
            // What is usual comes from loud hits on the beat only: claps in a break aren't kicks,
            // nor is a held bass. After 8 s without one the song has become quieter.
            if w.onBeat, w.rise > 1.3, loud > 0.6 || now - lastLoud > 8 {
                usualPeak += (w.peak - usualPeak) * (usualPeak > 0 ? 0.1 : 1)
                usualStart += (w.start - usualStart) * (usualStart > 0 ? 0.1 : 1)
                lastLoud = now
            }
            if !w.certain { maybes.append(Maybe(at: w.at, loud: loud, rise: w.rise, onBeat: w.onBeat)) }
            watched.removeFirst()
        }
    }

    private func decide(_ t: Double, _ strength: Double, z: Double, click: Double, rises: [Double]) {
        var onBeat = false
        if isLocked {
            let k = ((t - beatAt) / period + 0.5).rounded(.down)
            onBeat = abs(t - (beatAt + k * period)) < 0.035
        }
        // Before the beat is found only plain kicks count.
        let boost = isLocked ? 1 : Self.unlockedBoost
        let clear = strength > Self.clearStrength * boost && z > Self.clearZ * boost && level > Self.loudAtLeast
            && (click > Self.clickAtLeast || strength > Self.clickOrStrength)
        let soft = isLocked && onBeat && strength > Self.softStrength && z > Self.softZ
        let hit = (clear && (!isLocked || onBeat)) || soft
        // Learn which bands this song's kick is in, and which its bass line.
        if hit && (onBeat || !isLocked) {
            for i in rises.indices { riseOnBeat[i] += (rises[i] - riseOnBeat[i]) * 0.05 }
        } else if isLocked && !onBeat && z > 1.5 {
            for i in rises.indices { riseBetween[i] += (rises[i] - riseBetween[i]) * 0.05 }
        }
        for i in weights.indices { weights[i] = max(0.15, riseOnBeat[i] - 0.6 * riseBetween[i]) }
        // Certain at once: clear, on the beat (or no beat known) and as strong as kicks start here.
        let certain = clear && (onBeat || !isLocked) && level > 0.45 * usualStart
        if isLocked, onBeat ? hit : clear {
            // Before it began to rise: from 60 to 13 ms ago.
            let before = (0..<35).reduce(0) { $0 + recent[(recentAt + $1) % recent.count] } / 35
            watched.append(Watched(at: t, onBeat: onBeat, certain: certain, before: before, start: level, peak: level))
        }
        // Until then nothing faster than 240 BPM either: it would fire on every bass note.
        guard hit, isLocked || t - lastHit >= Self.unlockedGap else { return }
        lastHit = t
        hits.append(t)
        if !certain { faint.insert(t) }
    }

    // MARK: Tempo

    /// The last ~8 s compared with themselves, shifted: high where the shift is a beat.
    private struct TempoJob {
        let at: Double
        let x: [Double]
        let mean: Double
        let lo: Int, hi: Int
        private var next: Int
        /// Each tempo is scored with its double: a true beat also lines up two beats on.
        private let last: Int
        private(set) var match: [Double]

        init(at: Double, long: [Float], next: Int, count: Int, hopSec: Double) {
            self.at = at
            let start = (next - count + long.count) % long.count
            let raw = (0..<count).map { Double(long[(start + $0) % long.count]) }
            let mean = raw.reduce(0, +) / Double(count)
            self.mean = mean
            x = raw.map { Double(Float($0 - mean)) }
            lo = Int((0.36 / hopSec).rounded(.down))
            hi = Int((0.68 / hopSec).rounded(.up))
            self.next = lo - 1
            last = 2 * (hi + 1)
            match = [Double](repeating: 0, count: last + 1)
        }

        /// True once it is done.
        mutating func work(lags: Int) -> Bool {
            let n = x.count
            for _ in 0..<lags where next <= last {
                var s = 0.0
                x.withUnsafeBufferPointer { p in
                    guard let a = p.baseAddress, next < n else { return }
                    vDSP_dotprD(a, 1, a + next, 1, &s, vDSP_Length(n - next))
                }
                match[next] = Double(Float(s / Double(n - next)))
                next += 1
            }
            return next > last
        }
    }

    /// The period (it sticks to the one it has), how sure it is, and where the beats are.
    private func finish(_ j: TempoJob) {
        let ac = j.match, lo = j.lo, hi = j.hi
        // Slightly in favour of 100 to 150 BPM, so the octave lands where dance music lives.
        func score(_ lag: Int) -> Double {
            let off = log2(60 / (Double(lag) * hopSec) / 124) / 0.6
            return (ac[lag] + 0.5 * ac[2 * lag]) * exp(-0.5 * off * off)
        }
        var best = -Double.infinity, lag = lo, sum = 0.0
        for l in lo...hi {
            sum += max(0, ac[l])
            let s = score(l)
            if s > best { best = s; lag = l }
        }
        if isLocked {
            // Another tempo has to be clearly better, twice in a row.
            var mine = Int((period / hopSec + 0.5).rounded(.down))
            if mine >= lo && mine <= hi {
                for d in [-1, 1] where mine + d >= lo && mine + d <= hi && score(mine + d) > score(mine) { mine += d }
                if score(mine) >= best * 0.87 {
                    switchVotes = 0
                    lag = mine
                } else {
                    switchVotes += 1
                    if switchVotes < 2 { lag = mine } else { switchVotes = 0 }
                }
            }
        }
        let y0 = ac[lag - 1], y1 = ac[lag], y2 = ac[lag + 1], bend = y0 - 2 * y1 + y2
        let between = bend != 0 ? (y0 - y2) / (2 * bend) : 0
        let p = (Double(lag) + max(-0.5, min(0.5, between))) * hopSec
        let sure = y1 / (sum / Double(hi - lo + 1) + 1e-9)
        // Where a comb of 8 beats that ends now catches the most.
        let n = j.x.count
        var bestAt = 0, bestSum = -Double.infinity
        for at in 0..<Int((p / hopSec + 0.5).rounded(.down)) {
            var s = 0.0
            for k in 0..<8 {
                let i = n - 1 - at - Int((Double(k) * p / hopSec + 0.5).rounded(.down))
                if i < 0 { break }
                s += j.x[i] + j.mean
            }
            if s > bestSum { bestSum = s; bestAt = at }
        }
        isLocked = sure > 1.6
        period = p
        beatAt = j.at - Double(bestAt) * hopSec
    }
}
