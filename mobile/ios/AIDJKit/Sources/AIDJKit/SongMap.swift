import AVFoundation
import Foundation

/// A stored song, listened through ahead of the player: a visualizer asks it what there is to
/// hear at any moment. That is better than listening along:
///
/// - A hit is known before it is heard, and where it began, however long it took to find.
/// - It knows how loud the song gets: the rumble of an intro is no kick and no bass.
/// - The beat is there from the start. A second ear, the scout, is 12 s further on, and as
///   long as the first hasn't found the beat it takes the scout's.
/// - A song made on a machine has one beat all through, and its bars begin where it changes:
///   once enough is known, the count goes by that (`SongGrid`).
/// - After a jump in the song there is nothing to learn again.
///
/// It works on a queue of its own and stays a minute or two ahead of the player. `listen` and
/// `heard` don't wait for it: what isn't known yet is nil. Nothing is kept for another time,
/// a song takes about a second.
public final class SongMap {
    /// One channel of a song. Only used on the map's queue.
    struct Source {
        let sampleRate: Double
        /// In samples.
        let length: Int
        /// That many samples from there on, or fewer at the end.
        let read: (_ from: Int, _ count: Int) -> [Float]
    }

    /// What is heard is written down this often a second.
    private static let steps = 60
    private static let scouting = 12.0
    /// In the middle of a song it starts this much earlier, for the beat and for what is loud
    /// in this song. That is a wait of 0.1 to 0.2 s.
    private static let runUp = 20.0
    /// How far it goes ahead of the player, and when it goes on.
    private static let far = 120.0, near = 60.0

    /// One way through the song, from `start` (seconds) on.
    private final class Walk {
        typealias Loud = (kick: Double, bass: Double)
        let start: Double
        /// Where the player was when it began: it is on its way there.
        let aim: Double
        // The queue's.
        let ear = SceneEar(ahead: true), scout = SceneEar(ahead: true)
        var done = 0, scouted = 0
        var samples: [Float] = [], first: Int?, atEnd = false
        var found = [[(at: Double, loud: Double)]](repeating: [], count: SceneEar.Hit.Sound.allCases.count)
        // For everybody, under the lock.
        var heard: [Heard] = []
        /// How loud the low end is at each step, and at its loudest.
        var loud: [Loud] = [], loudest: Loud = (1e-9, 1e-9)
        var hits = [[Double]](repeating: [], count: SceneEar.Hit.Sound.allCases.count)
        var finished = false
        var end: Double { start + Double(heard.count) / Double(SongMap.steps) }

        init(to aim: Double) {
            self.aim = aim
            start = max(0, aim - SongMap.runUp)
        }

        /// Takes in what the next steps brought.
        func add(_ new: [Heard], _ newHits: [SceneEar.Hit], _ newLoud: [Loud], _ peak: Loud) {
            heard += new
            loud += newLoud
            loudest = (max(loudest.kick, peak.kick), max(loudest.bass, peak.bass))
            for h in newHits {
                let i = max(0, Int(h.at * Double(SongMap.steps))), k = h.sound.rawValue
                var how = Double.infinity
                if h.sound == .kick || h.sound == .bass {
                    how = loud[min(i, loud.count - 1)..<min(i + 5, loud.count)].map { h.sound == .kick ? $0.kick : $0.bass }.max() ?? 0
                }
                // In order: some were found after a later one.
                let at = found[k].lastIndex { $0.at <= start + h.at }.map { $0 + 1 } ?? 0
                found[k].insert((start + h.at, how), at: at)
            }
            // In a quiet part the ears take a rumble for a kick. This far below the song's, nobody hears one.
            for s in SceneEar.Hit.Sound.allCases {
                let least = s == .kick ? 0.1 * loudest.kick : s == .bass ? 0.1 * loudest.bass : 0
                hits[s.rawValue] = found[s.rawValue].filter { $0.loud > least }.map(\.at)
            }
        }
    }

    private let queue = DispatchQueue(label: "aidj.song-map", qos: .userInitiated)
    private let open: () -> Source?
    private var source: Source?
    /// What all walks found out about the song's beat, and how much there was of it the last
    /// time it was put together. The queue's.
    private var finder = GridFinder(), sought = 0.0

    private let lock = NSLock()
    private var walk: Walk?
    private var working = false
    private var place = 0.0
    private var broken = false
    private var grid: SongGrid?
    private var worked = 0.0, walked = 0.0

    /// The song in a file.
    public convenience init(_ url: URL) { self.init { Self.file(url) } }

    /// A song that is there already.
    public convenience init(samples: [Float], sampleRate: Double) {
        self.init {
            Source(sampleRate: sampleRate, length: samples.count) { from, count in
                from < samples.count ? Array(samples[from..<min(samples.count, from + count)]) : []
            }
        }
    }

    init(_ open: @escaping () -> Source?) { self.open = open }

    /// This phone can't decode the file.
    public var isBroken: Bool {
        lock.lock()
        defer { lock.unlock() }
        return broken
    }

    /// For the log: how long it took, and the tempo when one goes all through the song.
    public var report: String {
        lock.lock()
        defer { lock.unlock() }
        return String(format: "%.0f s of it in %.2f s", walked, worked) + (grid.map { String(format: ", straight at %.2f", $0.bpm) } ?? "")
    }

    /// The song's one beat, if it has one and it is known by now: seconds per beat, and when one is.
    public var beat: (period: Double, at: Double)? {
        lock.lock()
        defer { lock.unlock() }
        return grid.map { ($0.period, $0.zero) }
    }

    /// The player is at `t` seconds. Call this often: it makes sure what comes next is known.
    public func listen(around t: Double) {
        lock.lock()
        defer { lock.unlock() }
        place = t
        guard !broken else { return }
        if let w = walk, t >= w.start, t < max(w.end, w.aim) + 10 {
            guard !working, !w.finished, w.end < t + Self.near else { return }
            go(w)
        } else {
            // The beginning, or a jump to where it hasn't been.
            let w = Walk(to: t)
            walk = w
            go(w)
        }
    }

    /// What there is to hear at `t` seconds of the song. Nil when it hasn't got there yet, and
    /// after the end.
    public func heard(at t: Double) -> Heard? {
        lock.lock()
        defer { lock.unlock() }
        // Loudness is measured over the last 46 ms: the step after this one is nearer to it.
        guard let w = walk, t >= w.start, case let i = Int((t - w.start) * Double(Self.steps)), i < w.heard.count else { return nil }
        var h = w.heard[i]
        for s in SceneEar.Hit.Sound.allCases {
            let times = w.hits[s.rawValue], n = Self.count(times, upTo: t)
            h[s].hits = n
            h[s].next = times[n...].prefix { $0 <= t + 1 }.map { $0 - t }
        }
        h.bass.level *= min(1, w.loud[i].bass / (0.2 * w.loudest.bass))
        if let grid {
            h.bpm = grid.bpm
            h.beat = grid.beat(at: t)
        } else if let beat = h.beat, let bpm = h.bpm {
            h.beat = beat + (t - w.start - Double(i + 1) / Double(Self.steps)) * bpm / 60
        }
        h.calm = Self.calm(w.hits[SceneEar.Hit.Sound.kick.rawValue], h.kick.hits, t, from: w.start)
        return h
    }

    /// A break is known at once here: the next kick is far away. It lasts until that comes.
    private static func calm(_ kicks: [Double], _ n: Int, _ t: Double, from start: Double) -> Double {
        func at(_ t: Double, after i: Int) -> Double { // between kick i - 1 and kick i
            let last = i > 0 ? kicks[i - 1] : start - 10, next = i < kicks.count ? kicks[i] : .infinity
            guard next - last > 1.8 else { return 0 }
            let x = min(1, max(0, (t - last - 0.5) / 0.7))
            return x * x * (3 - 2 * x)
        }
        guard n > 0 else { return at(t, after: 0) }
        return max(at(t, after: n), at(kicks[n - 1], after: n - 1) * exp(-(t - kicks[n - 1]) / 0.08))
    }

    /// How many of `times` (in order) are not after `t`.
    private static func count(_ times: [Double], upTo t: Double) -> Int {
        var lo = 0, hi = times.count
        while lo < hi {
            let mid = (lo + hi) / 2
            if times[mid] <= t { lo = mid + 1 } else { hi = mid }
        }
        return lo
    }

    // MARK: The work

    /// With the lock held.
    private func go(_ w: Walk) {
        working = true
        // Let go of the map and this ends after the next second of sound.
        queue.async { [weak self] in while self?.goOn(w) == true {} }
    }

    /// Another second of sound. False when that is enough for now.
    private func goOn(_ w: Walk) -> Bool {
        let began = CFAbsoluteTimeGetCurrent()
        if source == nil { source = open() }
        var heard: [Heard] = [], hits: [SceneEar.Hit] = [], loud: [Walk.Loud] = [], peak: Walk.Loud = (0, 0)
        if let source {
            for _ in 0..<Self.steps {
                while Double(w.scouted - w.done) < Self.scouting * Double(Self.steps), feed(w.scout, w, w.scouted, source) {
                    w.scouted += 1
                    let l = w.scout.loudness
                    peak = (max(peak.kick, l.kick), max(peak.bass, l.bass))
                }
                guard feed(w.ear, w, w.done, source) else { break }
                w.done += 1
                heard.append(w.ear.heard)
                finder.add(w.ear.heard, spectrum: w.ear.spectrum, at: w.start + Double(w.done) / Double(Self.steps))
                for h in w.ear.newHits { finder.add(h.sound, at: w.start + h.at) }
                hits += w.ear.newHits
                loud.append(w.ear.loudness)
                if !w.ear.knowsTheBeat, w.scout.knowsTheBeat { w.ear.learn(from: w.scout) }
            }
        }
        // The beat of the whole song, again when there is a good part more to judge by.
        let seen = walked + Double(heard.count) / Double(Self.steps), judges = seen > 1.25 * sought + 8 || heard.count < Self.steps
        let found = judges ? finder.find(after: grid) : grid
        if judges { sought = seen }
        lock.lock()
        defer { lock.unlock() }
        grid = found
        worked += CFAbsoluteTimeGetCurrent() - began
        walked += Double(heard.count) / Double(Self.steps)
        guard walk === w else { return false } // the player is somewhere else by now
        if source == nil { broken = true }
        w.add(heard, hits, loud, peak)
        w.finished = heard.count < Self.steps
        working = !w.finished && w.end < place + Self.far
        return working
    }

    /// Step number `n` of the walk, to one of its ears. False after the end of the song.
    private func feed(_ ear: SceneEar, _ w: Walk, _ n: Int, _ s: Source) -> Bool {
        let start = Int(w.start * s.sampleRate), step = s.sampleRate / Double(Self.steps)
        let from = start + Int(Double(n) * step), to = start + Int(Double(n + 1) * step), window = to - BandTracker.window
        // Read ten seconds at a time, and forget what both ears have behind them.
        var first = w.first ?? max(0, start - BandTracker.window)
        w.first = first
        while !w.atEnd, first + w.samples.count < to {
            let old = start + Int(Double(w.done) * step) - 2 * BandTracker.window - first
            if old > 0 { w.samples.removeFirst(min(old, w.samples.count)); first += old; w.first = first }
            let more = s.read(first + w.samples.count, Int(10 * s.sampleRate))
            w.samples += more
            w.atEnd = more.isEmpty || first + w.samples.count >= s.length
        }
        guard to <= first + w.samples.count else { return false }
        // Before the song's beginning there is silence.
        let there = Array(w.samples[(max(window, first) - first)..<(to - first)])
        let last = [Float](repeating: 0, count: BandTracker.window - there.count) + there
        ear.hear(window: last, fresh: Array(w.samples[(from - first)..<(to - first)]), sampleRate: s.sampleRate, dt: 1 / Double(Self.steps))
        return true
    }

    /// Nil for a file this phone can't decode. Hi-res songs come out at 44.1 or 48 kHz.
    private static func file(_ url: URL) -> Source? {
        guard let file = try? AVAudioFile(forReading: url), file.length > 0, file.processingFormat.sampleRate > 0 else { return nil }
        let by = max(1, Int((file.processingFormat.sampleRate / 48000).rounded()))
        return Source(sampleRate: file.processingFormat.sampleRate / Double(by), length: Int(file.length) / by) { from, count in
            let start = AVAudioFramePosition(from * by), want = min(AVAudioFramePosition(count * by), file.length - start)
            guard want > 0, let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(want)) else { return [] }
            file.framePosition = start
            guard (try? file.read(into: buffer, frameCount: AVAudioFrameCount(want))) != nil, let channels = buffer.floatChannelData else { return [] }
            let n = Int(buffer.frameLength) / by, c = Int(file.processingFormat.channelCount), share = 1 / Float(c * by)
            var out = [Float](repeating: 0, count: n)
            for k in 0..<c {
                let p = channels[k]
                for i in 0..<n { for j in 0..<by { out[i] += p[i * by + j] * share } }
            }
            return out
        }
    }
}
