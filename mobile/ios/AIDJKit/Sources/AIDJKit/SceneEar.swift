import Foundation

/// What the visualizer scenes know about the music, one frame at a time. Each sound has
/// one job in a scene, so each has a `Pulse` of its own.
public struct Heard: Equatable, Sendable {
    public struct Pulse: Equatable, Sendable {
        /// Loudness, 0...1, against its own recent range.
        public var level = 0.0
        /// Hits so far: a scene reacts when this goes up.
        public var hits = 0
        /// Seconds until the next ones, a second ahead: for what has to be under way before it
        /// lands. Only a stored song's are known.
        public var next: [Double] = []
        public init(level: Double = 0, hits: Int = 0) { self.level = level; self.hits = hits }
    }

    public var kick = Pulse(), snare = Pulse(), hats = Pulse(), voice = Pulse()
    /// Bass notes that aren't the kick.
    public var bass = Pulse()
    /// Known once the beat is found and has proven itself, 6 to 10 s in. Not every song has one.
    public var bpm: Double?
    /// Beats so far, whole numbers on the beat, a multiple of 4 where a bar begins: the snare
    /// falls on odd ones. A stored song made on a machine has it right, from others it is a
    /// good guess, and may jump when it turns out to be wrong.
    public var beat: Double?
    /// Loudness of the whole, slow: 0 quiet, 1 as loud as this song has been.
    public var energy = 0.0
    /// 0 while the kick goes, up to 1 a few seconds after it stopped (a breakdown, a quiet song).
    public var calm = 0.0

    public init() {}

    /// The sound stopped: everything falls to still within a moment, nothing new comes.
    public mutating func settle(_ dt: Double) {
        let dt = min(0.1, max(0, dt)), down = exp(-dt / 0.12)
        kick.level *= down
        snare.level *= down
        hats.level *= down
        voice.level *= down
        bass.level *= down
        energy *= exp(-dt / 0.2)
        beat = nil
        for s in SceneEar.Hit.Sound.allCases { self[s].next = [] }
    }

    /// Which of the bar's four beats this is, 0 to 3.
    public var beatOfBar: Int? { beat.map { ((Int($0.rounded(.down)) % 4) + 4) % 4 } }
}

extension Heard {
    subscript(_ sound: SceneEar.Hit.Sound) -> Pulse {
        get {
            switch sound {
            case .kick: return kick
            case .snare: return snare
            case .hats: return hats
            case .voice: return voice
            case .bass: return bass
            }
        }
        set {
            switch sound {
            case .kick: kick = newValue
            case .snare: snare = newValue
            case .hats: hats = newValue
            case .voice: voice = newValue
            case .bass: bass = newValue
            }
        }
    }
}

/// Listens to what plays for the scenes: kicks from `KickDetector`, the beat from
/// `BeatJudge`, the other bands from `BandTracker`, bass notes and the big picture from here.
public final class SceneEar {
    public private(set) var heard = Heard()
    private var kicks: KickDetector?
    private var bass: BassNotes?
    private var judge = BeatJudge()
    private let bands = BandTracker()
    private var lastKick = -1.0

    /// A hit, and when it began, in seconds of sound since this ear's first.
    public struct Hit: Equatable, Sendable {
        public enum Sound: Int, CaseIterable, Sendable { case kick, snare, hats, voice, bass }
        public let sound: Sound
        public let at: Double
    }
    private var hits: [Hit] = []
    /// Bass notes that may turn out to be a kick.
    private var notes: [Double] = []

    /// The judge's beat has proven itself. Until then there is no tempo to show.
    private var sure = false
    private var unsureFor = 0.0
    /// For how long it has been the same tempo.
    private var sureFor = 0.0
    /// The beat counter. New estimates move the beats a little: this runs on at the tempo and
    /// leans toward them, never back.
    private var beats: Double?
    private var astray = 0.0
    /// Snares on even and on odd beats, lately: they belong on 2 and 4.
    private var snaresOn = [0.0, 0.0]
    private var shift = 0

    private var loudest = -90.0
    private var sinceKick = 10.0

    /// Nobody waits for what it says, so it can take its time with uncertain hits.
    private let ahead: Bool

    public init(ahead: Bool = false) { self.ahead = ahead }

    /// `window`: the newest 2048 samples. `fresh`: those since the last call, without a gap.
    /// `dt`: the time between the two calls.
    public func hear(window: [Float], fresh: [Float], sampleRate: Double, dt: Double) {
        guard sampleRate > 0 else { return rest(dt: dt) }
        if kicks?.sampleRate != sampleRate { start(sampleRate) }
        guard let kicks, let bass else { return }
        hits.removeAll(keepingCapacity: true)
        kicks.process(fresh)
        // A faint hit on the beat counts when there is enough behind it, one between the beats
        // when it is as loud as this song's kicks. Both have to make the low end louder: a held
        // bass wobbles, and that isn't a kick.
        let clear = kicks.takeClearHits()
        let late = kicks.takeMaybes().filter { $0.rise > (ahead ? 1.3 : 1.15) && $0.loud > ($0.onBeat ? 0.6 : 0.8) }.map(\.at)
        var kicked = false
        for t in clear + late {
            judge.hear(.kick, at: t)
            guard t - lastKick > 0.12 else { continue }
            lastKick = t
            kicked = true
            hits.append(Hit(sound: .kick, at: t))
        }
        bands.process(window, sampleRate: sampleRate, dt: dt, kick: !clear.isEmpty)
        // A window shows a hit about 12 ms after it began, and a voice counts once it has held.
        let now = kicks.now, seen = max(0, now - 0.012)
        if bands[.snare].hit { judge.hear(.snare, at: seen); hits.append(Hit(sound: .snare, at: seen)) }
        if bands[.hats].hit { judge.hear(.hats, at: seen); hits.append(Hit(sound: .hats, at: seen)) }
        if bands[.vocal].hit { hits.append(Hit(sound: .voice, at: max(0, seen - 0.09))) }
        bass.process(fresh, kickAt: kicked ? lastKick : nil, from: now - Double(fresh.count) / sampleRate)
        // A kick starts like a bass note: the note waits until it is clear that it wasn't one.
        notes += bass.takeHits()
        if !kicks.isWatching {
            for t in notes where t < now - 0.02 && (t == lastKick || abs(t - lastKick) > 0.045) { hits.append(Hit(sound: .bass, at: t)) }
            notes.removeAll { $0 < now - 0.02 }
        }

        heard.kick.level = bands[.kick].level
        heard.snare.level = bands[.snare].level
        heard.hats.level = bands[.hats].level
        heard.voice.level = bands[.vocal].level
        heard.bass.level = bass.level
        for h in hits { heard[h.sound].hits += 1 }
        judgeBeat(kicks, dt)
        count(now, dt)
        weigh(window, kicked: kicked, dt)
    }

    /// The hits the last call of `hear` found. Most began in it, some up to 0.15 s before.
    public var newHits: [Hit] { hits }

    /// How loud the kick's part of the low end and the bass's are right now, as they are: the
    /// levels in `heard` are against the last seconds only.
    public var loudness: (kick: Double, bass: Double) { (kicks?.loudness ?? 0, bass?.loudness ?? 0) }

    /// The sound right now, for comparing parts of a song.
    var spectrum: [Float] { bands.spectrum }

    /// The beat has proven itself.
    public var knowsTheBeat: Bool { sure }

    /// Take the beat from an ear that is further on in the same sound and has found it. Both
    /// have to have started at the same place.
    public func learn(from ahead: SceneEar) {
        guard ahead.sure, let beat = ahead.judge.beat, let there = ahead.kicks?.now, let here = kicks?.now else { return }
        judge = ahead.judge
        judge.knows(upTo: there)
        sure = true
        sureFor = 0
        unsureFor = 0
        heard.bpm = beat.bpm
        // And which beat of the bar this is.
        guard let count = ahead.heard.beat else { return }
        let mine = count - (there - here) / beat.period
        beats = mine - 4 * (mine / 4).rounded(.down)
        shift = 0
        snaresOn = ahead.shift == 0 ? ahead.snaresOn : ahead.snaresOn.reversed()
    }

    /// No sound (paused, AirPlay, HLS): everything settles.
    public func rest(dt: Double) {
        bands.rest(dt: dt)
        heard.settle(dt)
        beats = nil
    }

    /// Another song: its tempo is its own.
    public func newSong() {
        kicks = nil
        forgetBeat()
        loudest = -90
    }

    private func start(_ sampleRate: Double) {
        kicks = ahead ? KickDetector(sampleRate: sampleRate, patience: 0.07) : KickDetector(sampleRate: sampleRate)
        bass = BassNotes(sampleRate: sampleRate)
        notes = []
        forgetBeat()
    }

    private func forgetBeat() {
        judge = BeatJudge()
        sure = false
        beats = nil
        heard.bpm = nil
        heard.beat = nil
        snaresOn = [0, 0]
        lastKick = -1
    }

    private func judgeBeat(_ kicks: KickDetector, _ dt: Double) {
        let period = heard.bpm.map { 60 / $0 }
        judge.think(now: kicks.now, period: kicks.isLocked ? kicks.period : nil, proven: sure ? period.map { ($0, sureFor) } : nil)
        guard let beat = judge.beat else { return }
        sureFor += dt
        // Easy to keep, harder to get: a break without drums doesn't take a proven tempo away.
        if sure, let period, abs(beat.period / period - 1) < 0.03 {
            unsureFor = beat.fit < 0.06 ? unsureFor + dt : 0
        } else if beat.fit > 0.20 {
            if sure { beats = nil } // another tempo
            sure = true
            sureFor = 0
            unsureFor = 0
        } else if sure {
            unsureFor += dt
        }
        if unsureFor > 4 { sure = false; unsureFor = 0 }
        guard sure else { return }
        if beat.fit > 0.15 { kicks.follow(period: beat.period, beatAt: beat.at) }
    }

    private func count(_ now: Double, _ dt: Double) {
        guard sure, let beat = judge.beat else {
            heard.bpm = nil
            heard.beat = nil
            beats = nil
            return
        }
        let step = dt / beat.period
        var phase = (now - beat.at) / beat.period
        phase -= phase.rounded(.down)
        var at = (beats ?? phase) + step
        // How far from the judge's beat, by the shorter way round.
        var off = phase - at
        off -= off.rounded()
        astray = abs(off) > 0.2 ? astray + dt : 0
        if astray > 0.8 {
            at += off < 0 ? off + 1 : off // on the wrong beat: over to the right one
            astray = 0
        } else {
            at += max(-0.8 * step, off * (1 - exp(-dt / 0.15)))
        }
        beats = at
        if bands[.snare].hit {
            let nearest = Int(at.rounded())
            for i in 0...1 { snaresOn[i] *= 0.92 }
            snaresOn[nearest & 1] += 1
            let odd = snaresOn[1], even = snaresOn[0]
            if shift == 0, even > 2, even > 2 * odd { shift = 1 } else if shift == 1, odd > 2, odd > 2 * even { shift = 0 }
        }
        heard.bpm = beat.bpm
        heard.beat = at + Double(shift)
    }

    private func weigh(_ window: [Float], kicked: Bool, _ dt: Double) {
        var sum = 0.0
        for s in window { sum += Double(s * s) }
        let db = 10 * log10(sum / Double(max(1, window.count)) + 1e-9)
        loudest = max(db, loudest - dt * 0.15, -45)
        // 18 dB under the loudest is quiet.
        let now = min(1, max(0, 1 + (db - loudest + 3) / 18))
        heard.energy += (now - heard.energy) * (1 - exp(-dt / 0.8))
        sinceKick = kicked ? 0 : sinceKick + dt
        let calm = min(1, max(0, (sinceKick - 1.6) / 1.6))
        heard.calm += (calm - heard.calm) * (1 - exp(-dt / (calm < heard.calm ? 0.08 : 0.6)))
    }
}

/// Bass notes: a start in 40 to 170 Hz that isn't the kick's. A note that begins under a
/// kick is known a moment later, by what is left when the kick has died away, and then has
/// the kick's time.
final class BassNotes {
    /// 0...1 against the loudest bass lately.
    private(set) var level = 0.0
    private var hits: [Double] = []
    var loudness: Double { env }

    private struct Pole {
        // One second-order filter (Butterworth).
        let b0, b1, b2, a1, a2: Double
        var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0
        init(low: Bool, _ hz: Double, _ sampleRate: Double) {
            let w = 2 * Double.pi * hz / sampleRate, c = cos(w), al = sin(w) / (2 * 0.707), a0 = 1 + al
            b0 = (low ? 1 - c : 1 + c) / 2 / a0
            b1 = (low ? 1 - c : -(1 + c)) / a0
            b2 = b0
            a1 = -2 * c / a0
            a2 = (1 - al) / a0
        }
        @inline(__always) mutating func run(_ x: Double) -> Double {
            let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x; y2 = y1; y1 = y
            return y
        }
    }

    private var filters: [Pole]
    private let attack: Double, release: Double, sampleRate: Double
    private let hop: Int, hopSec: Double
    private var hopAt = 0
    private var env = 0.0
    private var past = [Double](repeating: 0, count: 5)
    private var loudest = 1e-4
    private var lastHit = -1.0
    private var kick = -1.0
    private var peakAfterKick = 0.0
    private var underKick = false

    init(sampleRate: Double) {
        self.sampleRate = sampleRate
        filters = [Pole(low: false, 40, sampleRate), Pole(low: false, 40, sampleRate),
                   Pole(low: true, 170, sampleRate), Pole(low: true, 170, sampleRate)]
        attack = exp(-1 / (0.003 * sampleRate))
        release = exp(-1 / (0.03 * sampleRate))
        hop = max(1, Int(sampleRate * 0.004))
        hopSec = Double(hop) / sampleRate
    }

    /// The notes since the last call, in the time of `process`.
    func takeHits() -> [Double] {
        defer { hits.removeAll(keepingCapacity: true) }
        return hits
    }

    /// `kickAt`: one was found, there. `from`: the time of the first sample.
    func process(_ samples: [Float], kickAt: Double?, from: Double) {
        if let kickAt { kick = kickAt; peakAfterKick = env; underKick = true }
        for (i, s) in samples.enumerated() {
            var x = Double(s)
            for i in filters.indices { x = filters[i].run(x) }
            let y = abs(x)
            env = y > env ? attack * env + (1 - attack) * y : release * env + (1 - release) * y
            hopAt += 1
            if hopAt == hop { hopAt = 0; step(from + Double(i) / sampleRate) }
        }
    }

    private func step(_ t: Double) {
        // Half of it forgotten in 3 s: after a drop, a quiet break counts soon.
        loudest = max(env, loudest * pow(0.5, hopSec / 3), 1e-4)
        let now = env / loudest
        level += (now - level) * (1 - exp(-hopSec / (now > level ? 0.01 : 0.09)))
        let before = past.removeFirst(), sinceKick = t - kick
        past.append(env)
        if sinceKick < 0.1 { peakAfterKick = max(peakAfterKick, env) }
        if sinceKick > 0.12, underKick {
            underKick = false
            // Still there: a note began with the kick. A kick alone has died away by now.
            if env > 0.70 * peakAfterKick, now > 0.3, kick - lastHit > 0.10 { lastHit = kick; hits.append(kick) }
            return
        }
        // Half as loud again as 16 ms ago, and not the kick itself or its tail.
        guard sinceKick > 0.12, t - lastHit > 0.12, now > 0.24, env > 1.45 * before else { return }
        lastHit = t - 0.010
        hits.append(lastHit)
    }
}
