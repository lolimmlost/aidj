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
        /// The mix, to look at.
        public fileprivate(set) var picture: LabPicture?
        public fileprivate(set) var how = How.byRules
        fileprivate var placed: Placed?
    }
    /// As the rules say; as in the set that plays again; or the way you chose for the two, `proven` or not judged yet.
    public enum How: Sendable { case byRules, asThen, proven, yours }

    /// An old set, to play again: its songs in their order, each mixed as it was.
    public struct Replay: Sendable {
        /// `place`: the how manieth song of that set it is, from 1.
        public struct Entry: Sendable { public let song: AIDJSong, place: Int, then: LabSavedSet.Song }
        public let set: LabSavedSet, entries: [Entry]

        /// `songs`: the one for each of the set's tracks, nil where there is none any more. Nil without a song to begin with.
        public init?(_ set: LabSavedSet, _ songs: [AIDJSong?], from: Int = 0) {
            var all: [Entry] = []
            for (i, t) in set.tracks.enumerated() where i >= from {
                if i < songs.count, let song = songs[i], !all.contains(where: { $0.song.id == song.id }) { all.append(Entry(song: song, place: i + 1, then: t)) }
            }
            guard !all.isEmpty else { return nil }
            (self.set, entries) = (set, all)
        }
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
    /// Your known transitions. A proven one comes first, unless you don't want that.
    public var book = LabBook()
    public var provenFirst = true
    /// Mixes you called proven, to the bar: the book only has where they begin. By "from>to".
    public var takes: [String: LabPlan] = [:]
    /// Chooses the next song itself.
    public var chooses = true { didSet { onChange(); lockNext() } }
    /// The set that plays again, until its last song or until you leave it.
    public private(set) var replay: Replay? { didSet { onChange() } }
    /// This set began as a replay: whether it goes on by itself after that.
    public private(set) var isReplay = false
    /// What you want for every mix of this set, where the pair has no way of its own.
    public var wishes: LabRecipe?
    public var goesOn = true { didSet { onChange(); lockNext() } }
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
    /// The set this one plays again.
    private var replayOf: String?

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

    /// The songs you have a proven transition into from the one that plays, and how often you have played it.
    public var proven: [(song: LabPick.Candidate, plays: Int)] {
        guard let now else { return [] }
        let all = candidates
        return book.proven(from: now.song.id).compactMap { k in all.first { $0.song.id == k.toSongId }.map { ($0, k.plays) } }
    }

    /// Which song of the set that plays again this is, from 1.
    public var replayPlace: Int? {
        guard let replay else { return nil }
        return history.reversed().lazy.compactMap { h in replay.entries.first { $0.song.id == h.song.id }?.place }.first
    }
    /// The songs of that set still to come, after the next one.
    public var toCome: [Replay.Entry] {
        let gone = Set(history.map(\.song.id)).union(skipped).union(broken).union([next?.song.id].compactMap { $0 })
        return replay?.entries.filter { !gone.contains($0.song.id) } ?? []
    }

    /// Where the next mix is, 0...1 from the left of its picture to the right. Nil before it.
    public var placeInMix: Double? {
        guard let n = next, let p = n.picture, let placed = n.placed else { return nil }
        let x = ((clock - placed.entry) / rate + p.entry) / p.seconds
        return x < 0 ? nil : min(1, x)
    }

    private var lastJump: LabPick.LastJump? { LabPick.LastJump(history.map { $0.plan?.jump }) }

    // MARK: The set

    /// An old set once more, from the first of the replay's songs on. `fromBar`: where that one came in.
    public func play(_ r: Replay, fromBar: Int? = nil) {
        start(with: r.entries[0].song, setBpm: r.set.bpm(into: r.entries[0].place), fromBar: fromBar)
        mode = r.set.mode
        (replay, isReplay, replayOf) = (r, true, r.set.id)
        log("lab: plays the set \(r.set.id) again from song \(r.entries[0].place) of \(r.set.tracks.count), \(r.entries.count) are there")
    }

    /// The set goes on, but no longer as it was then.
    public func leaveReplay() {
        guard replay != nil else { return }
        replay = nil
        goesOn = true
    }

    /// Begins a set with this song, from its first second. Its tempo is the set's, or the one you want, if it is near.
    public func start(with song: AIDJSong, setBpm wanted: Double? = nil, fromBar: Int? = nil) {
        stop()
        if isReplay { mode = .dropchain }
        wishes = nil
        (replay, isReplay, replayOf) = (nil, false, nil)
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
            case let .success(track): self.begin(track, wanted, fromBar)
            case let .failure(e):
                self.message = "Couldn't load \(song.title): \(e.localizedDescription)"
                self.status = .idle
            }
        }
    }

    private func begin(_ track: Track, _ wanted: Double?, _ fromBar: Int?) {
        let bpm = wanted ?? LabMath.round(track.analysis.bpm * 10) / 10, a = track.analysis.fitted(to: bpm), r = bpm / a.bpm
        guard abs(r - 1) <= LabPick.maxStretch else {
            message = "\(track.song.title) is \(LabPlan.short(a.bpm)) BPM, more than 8 % from the set tempo"
            status = .idle
            return
        }
        (setBpm, startBpm, began, id) = (bpm, bpm, Date(), String(Int(Date().timeIntervalSince1970 * 1000), radix: 36))
        loudness = a.dropLevel()
        let t = Track(track.song, track.sound, a), at = clock + 0.1 * rate
        playing = Live(track: t, deck: LabDeck(t.sound, rate: r, begins: at, from: fromBar.map { max(0, a.time(ofBar: $0)) } ?? 0, sampleRate: rate, softly: true), rate: r)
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
    private func schedule(_ own: Track, _ byItself: Bool, by hand: LabPlan? = nil, rules: Bool = false) async {
        guard let p = playing, let floor = now?.floorBar else { return }
        let A = p.track.analysis, fitted = own.analysis.fitted(to: setBpm), far = abs(setBpm / fitted.bpm - 1) > LabPick.maxStretch
        let track = Track(own.song, own.sound, far ? own.analysis : fitted), B = track.analysis
        let from = Int(A.bar(at: p.deck.place(at: clock + Self.lead * rate)).rounded(.up))
        var known = hand != nil ? (plan: hand, recipe: wishes, how: How.yours) : rules ? (plan: nil, recipe: wishes, how: .byRules) : asBefore(own.song, B)
        let o = LabPlan.Options(mode: mode, fromBar: from, floorBar: floor, setBpm: setBpm, recipe: known.recipe, hard: hard)
        var notes: [String] = [], planned: LabPlan?
        if var p = known.plan {
            p.hold = 0
            let same = p.jump.map { far && abs($0.fromBpm - setBpm) < 0.1 } ?? !far
            if same, p.entryA >= from, known.how == .asThen || hand != nil || p.entryA >= floor, p.fits(A, B) { planned = p } else { notes.append("Not at the same place as before: that one is over already, or the songs have changed") }
        }
        if hand != nil, planned == nil { known.how = .byRules }
        guard let plan = planned ?? (far ? LabPlan.jump(A, B, o) : LabPlan.make(A, B, o)) else { return failed(own.song, "There is no place left in this song to mix from", byItself) }
        let mine = turn, rateA = p.rate
        // Two beats that play together have to be together. A jump never overlaps them.
        let heard = await Task.detached(priority: .userInitiated) { () -> (plan: LabPlan, note: String?, lock: LabLock?, picture: LabPicture) in
            let lock = far ? nil : LabSet.check(p.track, track, plan, rateA), sure = plan.held(by: lock)
            return (sure.plan, sure.note, lock, LabPicture(p.track, track, sure.plan, rateA: rateA))
        }.value
        // Meanwhile it may have begun, the way it was.
        guard turn == mine, next?.stage != .committed, next?.stage != .mixing else { return }
        // Somebody jumped in the song meanwhile, or wants it another way.
        guard playing?.deck === p.deck, hard == o.hard else { return await schedule(own, byItself, by: hand, rules: rules) }
        notes += [plan.unmet, heard.note].compactMap { $0 }
        loaded = track
        next = Next(song: own.song, stage: .locked, analysis: B, plan: heard.plan, lock: heard.lock, notes: notes, picture: heard.picture, how: known.how)
        place(track, heard.plan, heard.lock)
        send()
        fails = 0
        message = nil
        log("lab: locked \(own.song.title), \(plan.summary) in \(Int(untilNext ?? 0)) s\(known.how == .byRules ? "" : planned == nil ? ", \(known.how) by the rules" : ", \(known.how)"), \(heard.lock.map { $0.verified ? String(format: "beats %.1f ms apart", $0.p90Ms ?? 0) : "beats not sure" } ?? "own tempo")")
    }

    /// How these two were mixed before: in the set that plays again, or as you chose for them.
    private func asBefore(_ song: AIDJSong, _ B: LabAnalysis) -> (plan: LabPlan?, recipe: LabRecipe?, how: How) {
        guard let now else { return (nil, nil, .byRules) }
        let known = book[now.song.id, song.id], take = known?.take, yours = take?.recipe(into: B)
        if let replay, let e = replay.entries.first(where: { $0.song.id == song.id }) {
            // To the bar only after the same song as then.
            let same = replay.entries.contains { $0.place == e.place - 1 && $0.song.id == now.song.id }
            return (same ? LabPlan(e.then, replay.set.mode) : nil, e.then.wishes?.over(yours) ?? yours, .asThen)
        }
        guard let take else { return (nil, wishes, .byRules) }
        let kept = take.exact ?? takes[now.song.id + ">" + song.id].flatMap { take.isOf($0) ? $0 : nil }
        return (kept ?? take.plan(now.analysis, B, .init(mode: mode, fromBar: 0, floorBar: now.floorBar, setBpm: setBpm, hard: hard)), yours, known?.status == .proven ? .proven : .yours)
    }

    /// Where on the clock it all happens.
    private func place(_ B: Track, _ plan: LabPlan, _ lock: LabLock?) {
        guard let p = playing else { return }
        let b = B.analysis, placed = Self.meet(p.track.analysis, b, plan, lock, entry: p.deck.time(of: p.track.analysis.time(ofBar: plan.entryA)), rateA: p.rate, rate)
        let trim = max(-6, min(6, loudness - b.dropLevel()))
        coming = Live(track: B, deck: LabDeck(B.sound, rate: placed.rate, begins: placed.begins, from: placed.from, sampleRate: rate, trim: trim,
                                              coming: .coming(plan, at: placed.entry, bar: placed.barB)), rate: placed.rate)
        next?.placed = placed
    }

    /// When the two meet, and how quickly B goes, once it is known when A gets to the bar where B begins (`entry`).
    nonisolated static func meet(_ a: LabAnalysis, _ b: LabAnalysis, _ plan: LabPlan, _ lock: LabLock?, entry: Double, rateA: Double, _ rate: Double) -> Placed {
        let bar = a.barLen / rateA
        if let jump = plan.jump {
            let r = jump.toBpm / b.bpm, barB = b.barLen / r
            return Placed(entry: entry, bar: bar * rate, barB: barB * rate, begins: entry, from: max(0, b.time(ofBar: plan.cueB)), rate: r,
                          end: entry + max(Double(plan.N) * bar, Double(plan.S + 1) * barB) * rate)
        }
        let use = lock.flatMap { $0.isUsable ? $0 : nil }, even = b.barLen / bar, r = even * (1 + (use?.drift ?? 0))
        var from = b.time(ofBar: plan.cueB) + (use?.shift ?? 0) * even, begins = entry
        if from < 0 { begins -= from / r * rate; from = 0 }
        return Placed(entry: entry, bar: bar * rate, barB: bar * rate, begins: begins, from: from, rate: r, end: entry + Double(plan.N + 1) * bar * rate)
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

    /// The next mix, to change it by hand while the set plays. Nil once it begins, and for a tempo jump.
    public var edit: LabEdit? {
        guard next?.stage == .locked, let p = playing, let plan = next?.plan, let b = next?.analysis, let floor = now?.floorBar else { return nil }
        let a = p.track.analysis, from = Int(a.bar(at: p.deck.place(at: clock + Self.lead * rate)).rounded(.up))
        return LabEdit(a, b, plan, .init(mode: mode, fromBar: from, floorBar: floor, setBpm: setBpm, hard: hard))
    }

    /// This way, then. Nil: as the rules say. `rest`: also for the mixes after it.
    public func change(_ plan: LabPlan?, rest: LabRecipe? = nil) {
        guard next?.stage == .locked, let track = loaded else { return }
        wishes = rest
        turn += 1
        Task { await schedule(track, false, by: plan, rules: plan == nil) }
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
        if replay != nil {
            if let e = toCome.first { return lock(e.song, byItself: true) }
            log("lab: the replay is over, \(goesOn ? "it goes on by itself" : "and so is the set")")
            replay = nil
        }
        guard isReplay ? goesOn || even : chooses || even else { return }
        let here = LabPick.Song(now.song, now.analysis), known = provenFirst ? book.proven(from: now.song.id).map(\.toSongId) : []
        func pick(_ gone: Set<String>) -> (song: AIDJSong, why: LabPick.Why)? {
            LabPick.auto(after: here, pool, setBpm: setBpm, played: gone, mode: mode, window: window, last: lastJump, thumbs: thumbs, proven: known)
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
            message = isReplay && !goesOn ? "The replay is over" : "The set is over: there was no next song"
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
        struct Cues: Encodable { let kind: LabPlan.Kind, entryA, cueB, N, S: Int, kill: Double, bass: LabRecipe.Bass, endA, deB, hold: Int, jump: LabPlan.Jump?, depth: LabRecipe.Depth? }
        struct Song: Encodable { let id, title, artist: String, at: Double, kind: LabPlan.Kind?, bars: Int?, lockMs: Double?, locked: Bool?, cues: Cues?, lockShift, lockDrift: Double?, thumb: String? }
        struct Whole: Encodable { let id: String, startedAt, updatedAt: Date, setBpm: Double, mode: LabRecipe.Mode, tracks: [Song], replayOf: String? }
        let songs = history.map { h -> Song in
            let used = h.lock.flatMap { $0.isUsable ? $0 : nil }
            return Song(id: h.song.id, title: h.song.title, artist: h.song.artist, at: h.at, kind: h.plan?.kind, bars: h.plan?.N, lockMs: h.lock?.p90Ms, locked: h.lock?.verified,
                        cues: h.plan.map { Cues(kind: $0.kind, entryA: $0.entryA, cueB: $0.cueB, N: $0.N, S: $0.S, kill: $0.kill, bass: $0.bass, endA: $0.endA, deB: $0.deB, hold: $0.hold, jump: $0.jump, depth: $0.depth) },
                        lockShift: used?.shift, lockDrift: used?.drift, thumb: thumb(for: h).map { $0 ? "up" : "down" })
        }
        let coder = JSONEncoder()
        coder.dateEncodingStrategy = .iso8601
        return try? coder.encode(Whole(id: id, startedAt: began, updatedAt: Date(), setBpm: startBpm, mode: mode, tracks: songs, replayOf: replayOf))
    }

    /// The set as it is on the server, once there are two songs in it.
    public var saved: LabSavedSet? { record.flatMap { try? JSONDecoder().decode(LabSavedSet.self, from: $0) } }

    /// Your word on how a song came in: it counts when the next ones are chosen.
    public func thumb(up: Bool, from: LabThumb.Song, to: LabThumb.Song) {
        thumbs.removeAll { $0.from.isSame(as: from) && $0.to.isSame(as: to) }
        thumbs.append(LabThumb(from: from, to: to, up: up))
        onChange()
    }
    public func thumb(from: LabThumb.Song, to: LabThumb.Song) -> Bool? { thumbs.last { $0.from.isSame(as: from) && $0.to.isSame(as: to) }?.up }

    public func thumb(up: Bool, _ p: Played) { if let from = p.from { thumb(up: up, from: .init(from), to: .init(p.song)) } }
    public func thumb(for p: Played) -> Bool? { p.from.flatMap { thumb(from: .init($0), to: .init(p.song)) } }

    /// Thumbs you gave on another device, with the sets they are in. Yours on this one count more.
    public func learn(from sets: [LabSavedSet]) {
        for set in sets.sorted(by: { ($0.began ?? .distantPast) > ($1.began ?? .distantPast) }) {
            for m in set.mixes { if let up = m.to.thumb, thumb(from: m.from.name, to: m.to.name) == nil { thumbs.append(LabThumb(from: m.from.name, to: m.to.name, up: up, at: set.began ?? Date())) } }
        }
    }

    /// The mixes of a set you liked and haven't judged yet.
    public func toReview(in set: LabSavedSet) -> [LabSavedSet.Mix] {
        set.mixes.filter { m in
            let judged = book[m.from.id, m.to.id]?.status
            return judged != .proven && judged != .needsWork && thumb(from: m.from.name, to: m.to.name) == true
        }
    }
}

extension LabPlan {
    /// Where the beats aren't sure to be together, only four bars of them meet.
    func held(by lock: LabLock?) -> (plan: LabPlan, note: String?) {
        guard let lock, !lock.verified else { return (self, nil) }
        if kind == .chain || kind == .playout && S == N {
            var p = self
            p.hold = min(4, N)
            return (p, "Too few clear beats to compare: the new song only joins for the last 4 bars")
        }
        return (self, bass == .sweep ? "Too few clear beats to compare the two" : nil)
    }
}

private extension Result where Failure == Error {
    init(_ work: () async throws -> Success) async { do { self = .success(try await work()) } catch { self = .failure(error) } }
}
