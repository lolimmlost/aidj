import Accelerate
import Foundation

/// What plays, split into sub, kick, snare, voice and hats, each with its loudness and its
/// hits. The web visualizers' tracker (src/components/visualizer/bands.ts) in Swift, with the
/// same rules for telling a snare from a hat or a bass note from a kick; they are explained
/// there. Change the two together: the tests of both sides run the same beats
/// (mobile/ios/fixtures/drum-hits.json).
///
/// The kick itself comes from `KickDetector`, as it does on the web.
public final class BandTracker {
    public enum Band: Int, CaseIterable, Sendable { case sub, kick, snare, vocal, hats }

    public struct State: Equatable, Sendable {
        /// Loudness, 0...1, against this band's own recent range.
        public var level = 0.0
        /// 1 at a hit, then falls away at the band's own pace.
        public var env = 0.0
        /// True on the frame a hit lands.
        public var hit = false
        /// Hits so far.
        public var hits = 0
    }

    private struct Spec {
        let band: Band
        /// Hz.
        let ranges: [(Double, Double)]
        /// How fast `env` falls, and how soon the next hit can come, in seconds.
        let fall: Double, gap: Double
        /// How far above the usual jump a jump has to be, in standard deviations.
        let k: Double
        /// A hit only counts once the band has held up this long.
        var hold = 0.0
    }

    private static let specs = [
        Spec(band: .sub, ranges: [(20, 60)], fall: 0.42, gap: 0.22, k: 1.6, hold: 0.15),
        Spec(band: .kick, ranges: [(60, 130)], fall: 0.16, gap: 0.08, k: 1.5),
        // Its body and its crack.
        Spec(band: .snare, ranges: [(180, 400), (2000, 4000)], fall: 0.18, gap: 0.55, k: 2.6),
        Spec(band: .vocal, ranges: [(400, 2500)], fall: 0.3, gap: 0.2, k: 1.8, hold: 0.09),
        Spec(band: .hats, ranges: [(6000, 14000)], fall: 0.07, gap: 0.06, k: 1.4),
    ]

    /// Below this a band is too quiet for a hit (dB of summed bins; a full-scale sine is about +54).
    private static let quiet = 5.0
    private static let remembered = 48 // ~0.8 s of frames

    private struct Track {
        let spec: Spec
        var bins: [ClosedRange<Int>]
        var before = -90.0
        /// Per range: its loudness, its loudest bin and how much it just rose.
        var rangeDb: [Double], rangePeak: [Double], rangeJump: [Double]
        var db = -90.0
        var candidate = false
        /// Seconds a band with a `hold` has held; below 0 nothing is waiting.
        var waiting = -1.0
        var waitingPeak = -90.0
        var floor = -60.0, ceiling = -30.0
        var jumps: [Double] = []
        var jumpAt = 0
        var sinceHit = 1.0
        var state = State()

        init(_ spec: Spec, bins: [ClosedRange<Int>]) {
            self.spec = spec
            self.bins = bins
            rangeDb = bins.map { _ in -90 }
            rangePeak = rangeDb
            rangeJump = bins.map { _ in 0 }
        }
    }

    public static let window = 2048
    private let half = BandTracker.window / 2
    private let log2n: vDSP_Length = 11
    private let fft: FFTSetup
    private let hann: [Float]
    private var x: [Float], re: [Float], im: [Float], power: [Float]
    private var tracks: [Track] = []
    private var sampleRate = 0.0

    public init() {
        let n = Self.window
        fft = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
        hann = (0..<n).map { Float(0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(n - 1))) }
        x = [Float](repeating: 0, count: n)
        re = [Float](repeating: 0, count: half)
        im = re
        power = re
    }

    deinit { vDSP_destroy_fftsetup(fft) }

    public subscript(_ band: Band) -> State { tracks.isEmpty ? State() : tracks[band.rawValue].state }

    /// The window's power in 16 bands from 40 Hz to 14 kHz, each as wide as the others to the
    /// ear: to compare one part of a song with another.
    var spectrum: [Float] {
        guard sampleRate > 0 else { return [] }
        let hz = sampleRate / Double(Self.window), n = GridFinder.bands
        func edge(_ i: Int) -> Int { min(half, max(1, Int(40 * pow(350, Double(i) / Double(n)) / hz))) }
        return (0..<n).map { i in
            let from = edge(i), to = max(from + 1, edge(i + 1))
            return power[from..<min(half, to)].reduce(0, +)
        }
    }

    /// Feed the newest window (the last 2048 samples count), `dt` seconds after the one before.
    /// `kick`: one landed in between.
    public func process(_ samples: [Float], sampleRate: Double, dt: Double, kick kicked: Bool) {
        guard samples.count >= Self.window, sampleRate > 0 else { return rest(dt: dt) }
        if sampleRate != self.sampleRate { setUp(sampleRate) }
        measure(samples)
        let step = min(max(dt, 1.0 / 240), 0.1)
        for i in tracks.indices { listen(i, step) }

        let s = Band.snare.rawValue, h = Band.hats.rawValue, k = Band.kick.rawValue
        let kickHit = kicked && tracks[k].sinceHit >= tracks[k].spec.gap
        let bodyJump = tracks[s].rangeJump[0], crackJump = tracks[s].rangeJump[1]
        let kickPeak = tracks[k].rangePeak[0], bodyPeak = tracks[s].rangePeak[0], crackPeak = tracks[s].rangePeak[1]
        // A snare's crack is loud against the top, a hat's isn't.
        let crackOverTop = tracks[s].rangeDb[1] - tracks[h].db
        let hatHit = tracks[h].candidate && bodyJump <= 6

        for i in tracks.indices {
            var hit = tracks[i].candidate
            switch tracks[i].spec.band {
            case .kick: hit = kickHit
            case .hats: hit = hatHit
            case .snare:
                let struck = bodyJump > 4 && crackJump > 4 && crackOverTop > -10 && bodyPeak >= kickPeak - 12
                let clapped = crackJump > 8 && crackOverTop > -3 && crackPeak >= kickPeak - 30
                hit = hit && (struck || clapped)
                if kickHit { hit = hit && crackJump > 9 && crackOverTop > -8 }
                if hatHit { hit = hit && ((struck && bodyJump > 6) || crackOverTop > 0) }
            case .sub, .vocal: break
            }
            settle(i, hit: hit, step)
        }
    }

    /// No sound (paused, AirPlay, HLS): everything falls to still.
    public func rest(dt: Double) {
        let step = min(max(dt, 1.0 / 240), 0.1)
        for i in tracks.indices {
            tracks[i].state.hit = false
            tracks[i].state.level *= exp(-step / 0.12)
            tracks[i].state.env *= exp(-step / tracks[i].spec.fall)
            tracks[i].waiting = -1
        }
    }

    // MARK: One frame

    private func measure(_ samples: [Float]) {
        let n = Self.window
        samples.withUnsafeBufferPointer { all in
            vDSP_vmul(all.baseAddress! + (all.count - n), 1, hann, 1, &x, 1, vDSP_Length(n))
        }
        re.withUnsafeMutableBufferPointer { rp in
            im.withUnsafeMutableBufferPointer { ip in
                var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                x.withUnsafeBufferPointer { p in
                    p.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: half) {
                        vDSP_ctoz($0, 2, &split, 1, vDSP_Length(half))
                    }
                }
                vDSP_fft_zrip(fft, &split, 1, log2n, FFTDirection(FFT_FORWARD))
                vDSP_zvmags(&split, 1, &power, 1, vDSP_Length(half))
            }
        }
        // This FFT comes out twice as large as the web's.
        var quarter: Float = 0.25
        vDSP_vsmul(power, 1, &quarter, &power, 1, vDSP_Length(half))
    }

    /// The band's loudness, its range, and whether it just jumped.
    private func listen(_ i: Int, _ step: Double) {
        func db(_ p: Double) -> Double { 10 * log10(p + 1e-9) }
        var all = 0.0
        for (r, bins) in tracks[i].bins.enumerated() {
            var sum = 0.0, peak = 0.0
            for b in bins { let p = Double(power[b]); sum += p; peak = max(peak, p) }
            all += sum
            tracks[i].rangePeak[r] = db(peak)
            tracks[i].rangeJump[r] = max(0, db(sum) - tracks[i].rangeDb[r])
            tracks[i].rangeDb[r] = db(sum)
        }
        let now = db(all)
        var t = tracks[i]
        // The floor rises slowly and drops at once, the ceiling the other way round.
        t.floor = now < t.floor ? now : t.floor + (now - t.floor) * min(1, step * 0.15)
        t.ceiling = now > t.ceiling ? now : t.ceiling + (now - t.ceiling) * min(1, step * 0.25)
        t.state.level = min(1, max(0, (now - t.floor) / max(12, t.ceiling - t.floor)))
        t.db = now
        let jump = max(0, now - t.before)
        t.before = now
        let n = Double(t.jumps.count)
        let mean = t.jumps.isEmpty ? 0 : t.jumps.reduce(0, +) / n
        let spread = t.jumps.isEmpty ? 0 : (t.jumps.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / n).squareRoot()
        let known = t.jumps.count
        if known < Self.remembered { t.jumps.append(Double(Float(jump))) } else { t.jumps[t.jumpAt] = Double(Float(jump)) }
        t.jumpAt = (t.jumpAt + 1) % Self.remembered
        t.sinceHit += step
        let ready = known >= 8 && now > Self.quiet && t.sinceHit >= t.spec.gap
        t.candidate = ready && jump > 3 && (jump - mean) / max(spread, 0.75) > t.spec.k && t.state.level > 0.35
        tracks[i] = t
    }

    private func settle(_ i: Int, hit candidate: Bool, _ step: Double) {
        var t = tracks[i]
        var hit = candidate
        if t.spec.hold > 0 {
            hit = false
            if t.waiting >= 0 {
                t.waiting += step
                t.waitingPeak = max(t.waitingPeak, t.db)
                if t.db < t.waitingPeak - 6 {
                    t.waiting = -1 // fell away: a drum's tail, not a note
                } else if t.waiting >= t.spec.hold {
                    hit = true
                    t.waiting = -1
                }
            } else if candidate {
                t.waiting = 0
                t.waitingPeak = t.db
            }
        }
        t.state.hit = hit
        if hit {
            t.sinceHit = 0
            t.state.env = 1
            t.state.hits += 1
        } else {
            t.state.env *= exp(-step / max(0.02, t.spec.fall))
        }
        tracks[i] = t
    }

    private func setUp(_ sampleRate: Double) {
        self.sampleRate = sampleRate
        let hz = sampleRate / Double(Self.window)
        func bin(_ f: Double) -> Int { Int((f / hz + 0.5).rounded(.down)) }
        let old = tracks
        tracks = Self.specs.map { spec in
            var t = Track(spec, bins: spec.ranges.map { max(1, bin($0.0))...min(half - 1, max(bin($0.0), bin($0.1))) })
            if !old.isEmpty { t.state = old[spec.band.rawValue].state }
            return t
        }
    }
}
