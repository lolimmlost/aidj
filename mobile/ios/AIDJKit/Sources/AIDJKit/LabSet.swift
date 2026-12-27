import Foundation

/// A set of the DJ Lab, mixing by itself (src/lib/dj-lab/engine.ts): one song plays, the next one is locked: loaded, its
/// transition planned, the beats checked against each other, all of it ready on the mixer's clock. Until shortly before
/// it begins it can still be another one. When the old song is gone, the next is chosen.
///
/// Every song plays at the set's tempo, as a record does: a little quicker is a little higher. One that is too far off
/// comes in with a tempo jump, and the set goes on at its tempo.
///
/// It doesn't know where the sound goes: somebody has to call `mixer.render` for it, and `tick` a few times a second.
@MainActor
public final class LabSet {
    public enum Status: Sendable { case idle, loading, playing, paused }
    /// `committed`: it begins in a moment, and stays.
    public enum Stage: Sendable { case loading, locked, committed, mixing, failed }

    public struct Track: Sendable {
        public let song: AIDJSong, sound: LabSound, analysis: LabAnalysis
        public init(_ song: AIDJSong, _ sound: LabSound, _ analysis: LabAnalysis) { (self.song, self.sound, self.analysis) = (song, sound, analysis) }
    }

    public struct Now: Sendable {
        public let song: AIDJSong, analysis: LabAnalysis, rate: Double
        /// It goes out after this bar at the earliest: the drop it came in on.
        let floorBar: Int
    }

    public struct Next: Sendable {
        public let song: AIDJSong
        public fileprivate(set) var stage = Stage.loading
        public fileprivate(set) var analysis: LabAnalysis?, plan: LabPlan?, lock: LabLock?
        /// What didn't go as wished, or why it can't be mixed at all.
        public fileprivate(set) var notes: [String] = [], error: String?
        fileprivate var placed: Placed?
    }

    /// A song of the set, and how it came in.
    public struct Played: Sendable, Identifiable {
        public let id = UUID()
        public let song: AIDJSong
        /// Seconds into the set.
        public let at: Double
        public let from: AIDJSong?, plan: LabPlan?, lock: LabLock?
    }

    /// When the two songs meet, in samples of the mixer's time.
    struct Placed: Sendable { let entry, bar, barB, begins, from, rate, end: Double }

    public let mixer: LabMixer
    /// Downloads a song, and finds out about it.
    private let load: (AIDJSong) async throws -> Track
    /// Something is different on the screen.
    public var onChange: () -> Void = {}
    public var log: (String) -> Void = { _ in }

    public private(set) var status = Status.idle { didSet { onChange() } }
    public private(set) var now: Now?
    public private(set) var next: Next? { didSet { onChange() } }
    public private(set) var history: [Played] = []
    /// Songs you picked for after the next one.
    public private(set) var queue: [AIDJSong] = [] { didSet { onChange() } }
    public private(set) var setBpm = 126.0
    public private(set) var message: String? { didSet { onChange() } }

    /// The songs to choose from, those the Lab has analysed. They may come one after the other.
    public var pool: [LabPick.Song] = [] { didSet { if pool.count > oldValue.count { lockNext() } } }
    public var thumbs: [LabThumb] = []
    /// Chooses the next song itself.
    public var chooses = true { didSet { onChange(); lockNext() } }
    public var mode = LabRecipe.Mode.dropchain
    /// Short builds, and a short break before each drop.
    public var hard = true { didSet { if hard != oldValue { planAgain() } } }
    public var window = LabPick.Window()

    private struct Live { let track: Track; var deck: LabDeck; let rate: Double }
    private var playing: Live?, coming: Live?, loaded: Track?
    private var job: Task<Void, Never>?
    /// Each lock has a number: an answer for an older one is late.
    private var turn = 0
    /// Songs you didn't want, and those that can't be mixed or don't come.
    private var skipped = Set<String>(), broken = Set<String>()
    private var fails = 0, fromQueue: String?
    private var loudness = 0.0
    private(set) var id = "", began = Date(), startBpm = 126.0

    /// From here on there is time enough to have it all ready.
    private static let lead = 5.0
    /// This close to it, it stays.
    private static let commit = 3.0
    /// So many songs in a row that can't be mixed, and it asks for one.
    private static let tries = 3

    public init(mixer: LabMixer, load: @escaping (AIDJSong) async throws -> Track) { (self.mixer, self.load) = (mixer, load) }

    private var clock: Double { Double(mixer.time) }
    private var rate: Double { mixer.sampleRate }

    // MARK: For the screen

    /// Where the song is, in seconds.
    public var place: Double { playing.map { min($0.track.sound.seconds, max(0, $0.deck.place(at: clock))) } ?? 0 }
    public var length: Double { playing?.track.sound.seconds ?? 0 }
    /// Until the next song begins; below zero once it has.
    public var untilNext: Double? { next?.placed.map { ($0.entry - clock) / rate } }
    /// Which one is heard, for the lock screen: from the middle of a mix on it is the new one.
    public var heard: (song: AIDJSong, place: Double, length: Double)? {
        if next?.stage == .mixing, let p = next?.placed, let c = coming, clock > (p.entry + p.end) / 2 { return (c.track.song, c.deck.place(at: clock), c.track.sound.seconds) }
        return playing.map { ($0.track.song, place, $0.track.sound.seconds) }
    }

    /// What goes with the song that plays, the best first.
    public var candidates: [LabPick.Candidate] {
        guard let now else { return [] }
        let here = LabPick.Song(now.song, now.analysis), gone = Set(history.map(\.song.id))
        let far = LabPick.rankJumps(after: here, pool, setBpm: setBpm, played: gone, mode: mode, last: lastJump)
        let split = LabPick.split(LabPick.rank(after: here, pool, setBpm: setBpm, played: gone, mode: mode) + far, after: now.song, thumbs)
        return split.liked + split.rest
    }

    private var lastJump: LabPick.LastJump? { LabPick.LastJump(history.map { $0.plan?.jump }) }

    // MARK: The set

    /// Begins a set with this song, from its first second. Its tempo is the set's, or the one you want, if it is near.
    public func start(with song: AIDJSong, setBpm wanted: Double? = nil) {
        stop()
        history = []
        queue = []
        skipped = []
        broken = []
        fails = 0
        message = "Loading \(song.title)…"
        status = .loading
        turn += 1
        let mine = turn
        job = Task { [weak self, load] in
            let result = await Result { try await load(song) }
            guard let self, self.turn == mine else { return }
            switch result {
            case let .success(track): self.begin(track, wanted)
            case let .failure(e):
                self.message = "Couldn't load \(song.title): \(e.localizedDescription)"
                self.status = .idle
            }
        }
    }

    private func begin(_ track: Track, _ wanted: Double?) {
        let bpm = wanted ?? LabMath.round(track.analysis.bpm * 10) / 10, a = track.analysis.fitted(to: bpm), r = bpm / a.bpm
        guard abs(r - 1) <= LabPick.maxStretch else {
            message = "\(track.song.title) is \(LabPlan.short(a.bpm)) BPM, more than 8 % from the set tempo"
            status = .idle
            return
        }
        (setBpm, startBpm, began, id) = (bpm, bpm, Date(), String(Int(Date().timeIntervalSince1970 * 1000), radix: 36))
        loudness = a.dropLevel()
        let t = Track(track.song, track.sound, a), at = clock + 0.1 * rate
        playing = Live(track: t, deck: LabDeck(t.sound, rate: r, begins: at, from: 0, sampleRate: rate, softly: true), rate: r)
        now = Now(song: t.song, analysis: a, rate: r, floorBar: 0)
        history = [Played(song: t.song, at: 0, from: nil, plan: nil, lock: nil)]
        zero = at
        mixer.rests = false
        send()
        message = nil
        status = .playing
        log("lab: set of \(LabPlan.short(bpm)) BPM with \(t.song.title)")
        lockNext()
    }
    /// When the set began, on the mixer's clock.
    private var zero = 0.0

    /// Hands over what there is to play.
    private func send() {
        guard let p = playing else { return }
        var parts = cut.map { [LabScore.Part($0.deck, ends: $0.ends, softly: true)] } ?? []
        if let c = coming, let plan = next?.plan, let placed = next?.placed {
            parts += [LabScore.Part(p.deck, going: .going(plan, at: placed.entry, bar: placed.bar), ends: placed.end), LabScore.Part(c.deck)]
        } else {
            parts.append(LabScore.Part(p.deck))
        }
        mixer.play(LabScore(parts))
    }
    /// The same song from before a jump in it.
    private var cut: (deck: LabDeck, ends: Double)?

    public func pause() {
        guard status == .playing else { return }
        mixer.rests = true
        status = .paused
    }

    public func resume() {
        guard status == .paused else { return }
        mixer.rests = false
        status = .playing
        lockNext()
    }

    public func stop() {
        job?.cancel()
        turn += 1
        // Not from one sample to the next: that clicks.
        mixer.play(LabScore([playing, coming].compactMap { $0.map { LabScore.Part($0.deck, ends: clock + 0.12 * rate, softly: true) } }))
        (playing, coming, loaded, cut, now) = (nil, nil, nil, nil, nil)
        if status != .idle, history.count > 1 { log("lab: set over after \(history.count) songs") }
        next = nil
        message = nil
        status = .idle
    }

    /// Straight to shortly before the next transition, or a good way on.
    public func skipAhead(bars: Int = 6) {
        guard status == .playing || status == .paused, let p = playing, next?.stage != .committed, next?.stage != .mixing else { return }
        let a = p.track.analysis, here = p.deck.place(at: clock)
        let to = next?.plan.map { a.time(ofBar: $0.entryA - bars) } ?? here + 16 * a.barLen
        guard to > here, to < p.track.sound.seconds - 1 else { return }
        let at = clock + 0.12 * rate // locked, the phone asks for a tenth of a second at a time
        cut = (p.deck, at + 0.004 * rate)
        playing?.deck = LabDeck(p.track.sound, rate: p.rate, begins: at, from: to, sampleRate: rate, trim: p.deck.trim, softly: true)
        if let track = loaded, let plan = next?.plan { place(track, plan, next?.lock) }
        send()
        onChange()
    }

    // MARK: The next song

    /// This one next. The one that was locked is let go, and not chosen again by itself.
    public func lock(_ song: AIDJSong) { lock(song, byItself: false) }

    private func lock(_ song: AIDJSong, byItself: Bool, queued: Bool = false) {
        guard playing != nil, next?.stage != .committed, next?.stage != .mixing else { return }
        if let old = next?.song, old.id != song.id {
            if fromQueue == old.id { queue.insert(old, at: 0) } else { skipped.insert(old.id) }
        }
        queue.removeAll { $0.id == song.id }
        fromQueue = queued ? song.id : nil
        letGo()
        next = Next(song: song)
        turn += 1
        let mine = turn
        job = Task { [weak self, load] in
            let result = await Result { try await load(song) }
            guard let self, self.turn == mine, self.playing != nil else { return }
            switch result {
            case let .success(track): await self.schedule(track, byItself)
            case let .failure(e): self.failed(song, e.localizedDescription, byItself)
            }
        }
    }

    /// Works out the transition from where the song is now, and has it ready.
    private func schedule(_ own: Track, _ byItself: Bool) async {
        guard let p = playing, let floor = now?.floorBar else { return }
        let A = p.track.analysis, fitted = own.analysis.fitted(to: setBpm), far = abs(setBpm / fitted.bpm - 1) > LabPick.maxStretch
        let track = Track(own.song, own.sound, far ? own.analysis : fitted), B = track.analysis
        let from = Int(A.bar(at: p.deck.place(at: clock + Self.lead * rate)).rounded(.up))
        let o = LabPlan.Options(mode: mode, fromBar: from, floorBar: floor, setBpm: setBpm, hard: hard)
        guard var plan = far ? LabPlan.jump(A, B, o) : LabPlan.make(A, B, o) else { return failed(own.song, "There is no place left in this song to mix from", byItself) }
        // Two beats that play together have to be together. A jump never overlaps them.
        var lock: LabLock?
        if !far {
            let mine = turn, planned = plan, rateA = p.rate
            lock = await Task.detached(priority: .userInitiated) { LabSet.check(p.track, track, planned, rateA) }.value
            guard turn == mine else { return }
            // Somebody jumped in the song meanwhile, or wants it another way.
            guard playing?.deck === p.deck, hard == o.hard else { return await schedule(own, byItself) }
        }
        var notes = plan.unmet.map { [$0] } ?? []
        if let lock, !lock.verified {
            if plan.kind == .chain || plan.kind == .playout && plan.S == plan.N {
                plan.hold = min(4, plan.N)
                notes.append("Too few clear beats to compare: the new song only joins for the last 4 bars")
            } else if plan.bass == .sweep {
                notes.append("Too few clear beats to compare the two")
            }
        }
        loaded = track
        next = Next(song: own.song, stage: .locked, analysis: B, plan: plan, lock: lock, notes: notes)
        place(track, plan, lock)
        send()
        fails = 0
        message = nil
        log("lab: locked \(own.song.title), \(plan.summary) in \(Int(untilNext ?? 0)) s, \(lock.map { $0.verified ? String(format: "beats %.1f ms apart", $0.p90Ms ?? 0) : "beats not sure" } ?? "own tempo")")
    }

    /// Where on the clock it all happens.
    private func place(_ B: Track, _ plan: LabPlan, _ lock: LabLock?) {
        guard let p = playing else { return }
        let A = p.track.analysis, b = B.analysis, entry = p.deck.time(of: A.time(ofBar: plan.entryA)), bar = A.barLen / p.rate
        let placed: Placed
        if let jump = plan.jump {
            let r = jump.toBpm / b.bpm, barB = b.barLen / r
            placed = Placed(entry: entry, bar: bar * rate, barB: barB * rate, begins: entry, from: max(0, b.time(ofBar: plan.cueB)), rate: r,
                            end: entry + max(Double(plan.N) * bar, Double(plan.S + 1) * barB) * rate)
        } else {
            let use = lock.flatMap { $0.isUsable ? $0 : nil }, even = b.barLen / bar, r = even * (1 + (use?.drift ?? 0))
            var from = b.time(ofBar: plan.cueB) + (use?.shift ?? 0) * even, begins = entry
            if from < 0 { begins -= from / r * rate; from = 0 }
            placed = Placed(entry: entry, bar: bar * rate, barB: bar * rate, begins: begins, from: from, rate: r, end: entry + Double(plan.N + 1) * bar * rate)
        }
        let trim = max(-6, min(6, loudness - b.dropLevel()))
        coming = Live(track: B, deck: LabDeck(B.sound, rate: placed.rate, begins: placed.begins, from: placed.from, sampleRate: rate, trim: trim,
                                              coming: .coming(plan, at: placed.entry, bar: placed.barB)), rate: placed.rate)
        next?.placed = placed
    }

    /// Listens to the part of both songs that will play together.
    nonisolated static func check(_ A: Track, _ B: Track, _ plan: LabPlan, _ rateA: Double) -> LabLock {
        let a = A.analysis, b = B.analysis, rateB = b.barLen / (a.barLen / rateA), overlap = Double(plan.N) * a.barLen / rateA
        let t = a.time(ofBar: plan.entryA), u = b.time(ofBar: plan.cueB)
        let x = A.sound.mono(from: t - 1, to: t + overlap * rateA + 1), y = B.sound.mono(from: u - 1.5, to: u + overlap * rateB + 1.5)
        return LabLock.measure(.init(x: x.x, sampleRate: A.sound.sampleRate, start: t - x.from, rate: rateA),
                               .init(x: y.x, sampleRate: B.sound.sampleRate, start: u - y.from, rate: rateB), overlap: overlap)
    }

    private func failed(_ song: AIDJSong, _ why: String, _ byItself: Bool) {
        log("lab: \(song.title) can't be mixed: \(why)")
        broken.insert(song.id)
        fails += 1
        // Also after one you picked: the music goes on.
        if byItself || chooses, fails < Self.tries {
            next = nil
            message = "Skipped \(song.title): \(why)"
            return lockNext()
        }
        next = Next(song: song, stage: .failed, error: why)
        if byItself { message = "\(Self.tries) songs in a row couldn't be mixed. Pick one yourself." }
    }

    /// Another one instead of the next, chosen by itself.
    public func another() {
        if let n = next {
            guard n.stage != .committed, n.stage != .mixing else { return }
            skipped.insert(n.song.id)
            letGo()
            next = nil
        }
        fails = 0
        lockNext(even: true)
    }

    private func letGo() {
        job?.cancel()
        turn += 1
        let had = coming != nil
        (coming, loaded) = (nil, nil)
        if had { next?.placed = nil; send() }
    }

    /// The same song with other wishes.
    private func planAgain() {
        guard next?.stage == .locked, let track = loaded else { return }
        turn += 1
        Task { await schedule(track, false) }
    }

    /// After the next one.
    public func add(_ song: AIDJSong) {
        guard song.id != now?.song.id, song.id != next?.song.id, !queue.contains(where: { $0.id == song.id }) else { return }
        skipped.remove(song.id)
        queue.append(song)
        lockNext()
    }

    public func removeFromQueue(_ id: String) { queue.removeAll { $0.id == id } }

    private func lockNext(even: Bool = false) {
        guard let now, next == nil, status == .playing, fails < Self.tries else { return }
        let gone = Set(history.map(\.song.id)).union(broken)
        if let first = queue.first(where: { !gone.contains($0.id) }) { return lock(first, byItself: true, queued: true) }
        guard chooses || even else { return }
        let here = LabPick.Song(now.song, now.analysis)
        func pick(_ gone: Set<String>) -> (song: AIDJSong, why: LabPick.Why)? {
            LabPick.auto(after: here, pool, setBpm: setBpm, played: gone, mode: mode, window: window, last: lastJump, thumbs: thumbs)
        }
        // When there is no other, rather one you passed over than silence.
        guard let pick = pick(gone.union(skipped)) ?? pick(gone) else { return }
        log("lab: picks \(pick.song.title) (\(pick.why.rawValue))")
        lock(pick.song, byItself: true)
    }

    // MARK: Time goes by

    /// Call it a few times a second.
    public func tick() {
        mixer.tidy()
        guard let p = playing else { return }
        let t = clock
        if let placed = next?.placed, coming != nil {
            if next?.stage == .locked, t >= placed.entry - Self.commit * rate { next?.stage = .committed }
            if next?.stage == .committed, t >= placed.begins { next?.stage = .mixing }
            if t >= placed.end { goOn(placed) }
        } else if p.deck.place(at: t) >= p.track.sound.seconds {
            log("lab: set over, nothing was locked after \(p.track.song.title)")
            stop()
            message = "The set is over: there was no next song"
        }
    }

    /// The old song is gone, and the new one plays.
    private func goOn(_ placed: Placed) {
        guard let new = coming, let n = next, let plan = n.plan else { return }
        let old = playing?.track.song
        fails = 0
        if let jump = plan.jump { setBpm = LabMath.round(jump.toBpm * 10) / 10 }
        history.append(Played(song: new.track.song, at: (placed.begins - zero) / rate, from: old, plan: plan, lock: n.lock))
        now = Now(song: new.track.song, analysis: new.track.analysis, rate: new.rate, floorBar: plan.deB)
        (playing, coming, loaded, cut) = (new, nil, nil, nil)
        next = nil
        send()
        lockNext()
    }

    /// For the server, as the web Lab keeps a set (src/lib/dj-lab/sets.ts): its past sets and its known transitions
    /// come from there. Nil before the second song.
    public var record: Data? {
        guard history.count > 1 else { return nil }
        struct Cues: Encodable { let kind: LabPlan.Kind, entryA, cueB, N, S: Int, kill: Double, bass: LabRecipe.Bass, endA, deB, hold: Int, jump: LabPlan.Jump? }
        struct Song: Encodable { let id, title, artist: String, at: Double, kind: LabPlan.Kind?, bars: Int?, lockMs: Double?, locked: Bool?, cues: Cues?, lockShift, lockDrift: Double? }
        struct Whole: Encodable { let id: String, startedAt, updatedAt: Date, setBpm: Double, mode: LabRecipe.Mode, tracks: [Song] }
        let songs = history.map { h -> Song in
            let used = h.lock.flatMap { $0.isUsable ? $0 : nil }
            return Song(id: h.song.id, title: h.song.title, artist: h.song.artist, at: h.at, kind: h.plan?.kind, bars: h.plan?.N, lockMs: h.lock?.p90Ms, locked: h.lock?.verified,
                        cues: h.plan.map { Cues(kind: $0.kind, entryA: $0.entryA, cueB: $0.cueB, N: $0.N, S: $0.S, kill: $0.kill, bass: $0.bass, endA: $0.endA, deB: $0.deB, hold: $0.hold, jump: $0.jump) },
                        lockShift: used?.shift, lockDrift: used?.drift)
        }
        let coder = JSONEncoder()
        coder.dateEncodingStrategy = .iso8601
        return try? coder.encode(Whole(id: id, startedAt: began, updatedAt: Date(), setBpm: startBpm, mode: mode, tracks: songs))
    }

    /// Your word on how a song came in: it counts when the next ones are chosen.
    public func thumb(up: Bool, _ p: Played) {
        guard let from = p.from else { return }
        thumbs.removeAll { $0.from.isSame(as: .init(from)) && $0.to.isSame(as: .init(p.song)) }
        thumbs.append(LabThumb(from: .init(from), to: .init(p.song), up: up))
        onChange()
    }

    public func thumb(for p: Played) -> Bool? {
        guard let from = p.from else { return nil }
        return thumbs.last { $0.from.isSame(as: .init(from)) && $0.to.isSame(as: .init(p.song)) }?.up
    }
}

private extension Result where Failure == Error {
    init(_ work: () async throws -> Success) async { do { self = .success(try await work()) } catch { self = .failure(error) } }
}
