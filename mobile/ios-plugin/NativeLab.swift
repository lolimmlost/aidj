import AVFoundation
import MediaPlayer
import SwiftUI
import UIKit

/*
 * The DJ Lab: a set that mixes itself, drop to drop, also while the phone is locked. The rules and the sound are in
 * AIDJKit (LabSet, LabMixer); here are a speaker, the songs from the server, the lock screen and a plain screen.
 *
 * It mixes songs the web Lab has analysed (GET /api/dj/grids). A set ends when this screen is closed; the server
 * keeps what was played, next to the web Lab's sets. What can be done with those afterwards is in NativeLabReview.swift.
 */

@available(iOS 15.0, *)
@MainActor
final class LabModel: ObservableObject {
    let lab: LabSet
    private let client: AIDJClient
    private let engine = AVAudioEngine()
    private let phone = AudioSessionMonitor()
    private var timer: Timer?, observer: NSObjectProtocol?
    /// A set has begun: the phone's sound is the Lab's until it is closed.
    private var hasSound = false

    @Published private(set) var playlists = [AIDJPlaylist.liked]
    @Published private(set) var playlist: AIDJPlaylist?
    @Published private(set) var problem: String?
    /// The playlist's songs, and of how many it is known whether the Lab has analysed them.
    @Published private(set) var songs: [AIDJSong] = []
    @Published private(set) var checked = 0
    @Published private(set) var candidates: [LabPick.Candidate] = []
    @Published private(set) var past: [LabSavedSet]?
    /// The page of past sets is open. Playing one again closes it.
    @Published var showsPast = false
    /// The set that has just ended, to look back at, and whether the server has all of it.
    @Published var ended: LabSavedSet?
    @Published private(set) var isKept = false
    /// It looks for the songs of an old set.
    @Published private(set) var isLooking = false
    /// Plays mixes again, one after the other.
    weak var review: LabReview? { didSet { objectWillChange.send() } }
    weak var editor: LabEditor?
    /// A mix plays by itself, outside of a set.
    private var hearsMix: Bool { review?.isPlaying == true || editor?.isPlaying == true }

    /// Before the first sound of a set: the app's own player has to be quiet, and leave the lock screen to it.
    var onBegin: () -> Void = {}
    var onClose: () -> Void = {}
    private let log: (String) -> Void

    private static let settings = UserDefaults.standard
    private var art: (id: String, image: UIImage)?, ranked = "", ticks = 0
    /// How many songs of which set the server has.
    private var sent = (set: "", songs: 0)
    private var wasOn = false, isClosing = false
    /// Sets with everything the server has of them, and the library's song for each of theirs (nil: there is none any more).
    private var wholes: [String: LabSavedSet] = [:], found: [String: AIDJSong?] = [:]
    private var crate: Task<Void, Never>?

    init(origin: URL, log: @escaping (String) -> Void) {
        let client = AIDJClient(origin: origin), known = Analyses()
        self.client = client
        self.known = known
        self.log = log
        lab = LabSet(mixer: LabMixer(sampleRate: 48000)) { try await LabModel.fetch($0, client, known) }
        let s = Self.settings
        lab.chooses = s.object(forKey: "aidj.lab.chooses") as? Bool ?? true
        lab.hard = s.object(forKey: "aidj.lab.hard") as? Bool ?? true
        lab.window = s.data(forKey: "aidj.lab.window").flatMap { try? JSONDecoder().decode(LabPick.Window.self, from: $0) } ?? .init()
        lab.thumbs = s.data(forKey: "aidj.lab.thumbs").flatMap { try? JSONDecoder().decode([LabThumb].self, from: $0) } ?? []
        lab.takes = s.data(forKey: "aidj.lab.takes").flatMap { try? JSONDecoder().decode([String: LabPlan].self, from: $0) } ?? [:]
        lab.provenFirst = s.object(forKey: "aidj.lab.proven") as? Bool ?? true
        lab.log = log
        lab.onChange = { [weak self] in self?.changed() }
        phone.log = { log("lab: \($0)") }
        phone.appState = { UIApplication.shared.applicationState == .active ? .active : UIApplication.shared.applicationState == .inactive ? .inactive : .background }
        phone.onDecision = { [weak self] in self?.decide($0) }
        connect()
        // To judge a mix takes your eyes and a finger.
        away = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.review?.pause(); self?.editor?.pause() }
        }
    }
    private var away: NSObjectProtocol?

    func screen() -> UIViewController {
        let vc = UIHostingController(rootView: LabView(model: self))
        vc.modalPresentationStyle = .fullScreen
        return vc
    }

    // MARK: The speaker

    private func connect() {
        let mixer = lab.mixer, format = AVAudioFormat(standardFormatWithSampleRate: mixer.sampleRate, channels: 2)!
        let source = AVAudioSourceNode(format: format) { _, _, count, out in
            let to = UnsafeMutableAudioBufferListPointer(out)
            if to.count > 1, let l = to[0].mData?.assumingMemoryBound(to: Float.self), let r = to[1].mData?.assumingMemoryBound(to: Float.self) {
                mixer.render(l, r, Int(count))
            }
            return noErr
        }
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: format)
        // Headphones, a car: another output, and the engine has stopped. Its tempo stays the same.
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            Task { @MainActor in if let self, self.lab.status == .playing || self.hearsMix { self.run("another output") } }
        }
    }

    @discardableResult
    private func run(_ why: String) -> Bool {
        phone.activate("lab: \(why)")
        if engine.isRunning { return true }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-labQuiet") { playToNobody(); return true }
        #endif
        // To the output there is now: it may take another number of samples a second than the last one.
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)
        engine.prepare()
        do { try engine.start() } catch {
            log("lab: the engine doesn't start (\(why)): \(error.localizedDescription)")
            problem = "No sound: \(error.localizedDescription)"
            return false
        }
        return true
    }

    #if DEBUG
    private var nobody: DispatchSourceTimer?

    /// Development only (-labQuiet): a Mac without any sound output has none in its simulator either.
    private func playToNobody() {
        guard nobody == nil else { return }
        let mixer = lab.mixer, began = DispatchTime.now(), left = UnsafeMutablePointer<Float>.allocate(capacity: 4800), right = UnsafeMutablePointer<Float>.allocate(capacity: 4800)
        var done = 0
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "aidj.lab.nobody", qos: .userInteractive))
        timer.schedule(deadline: .now(), repeating: .milliseconds(10))
        timer.setEventHandler {
            let due = Int(Double(DispatchTime.now().uptimeNanoseconds - began.uptimeNanoseconds) / 1e9 * mixer.sampleRate)
            while done < due { let n = min(4800, due - done); mixer.render(left, right, n); done += n }
        }
        timer.resume()
        nobody = timer
    }
    #endif

    private func decide(_ d: AudioSessionPolicy.Decision) {
        switch d {
        case .hold, .pause:
            lab.pause()
            editor?.pause()
            review?.hold()
        case let .resume(why):
            if run(why) { lab.resume(); review?.goOn() }
        case .rebuild: // every engine is dead
            end()
            problem = "iOS has restarted its audio. Close the Lab and open it again."
        case .tellPage: break
        }
        updateLockScreen()
    }

    // MARK: Buttons

    func start(_ song: AIDJSong) {
        begin("a set") { lab.start(with: song) }
    }

    /// The phone's sound is the Lab's from now on.
    func begin(_ why: String, _ play: () -> Void) {
        onBegin()
        hasSound = true
        phone.start()
        phone.hear(.played)
        guard run(why) else { return }
        problem = nil
        play()
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in Task { @MainActor in self?.tick() } }
    }

    /// It rests, because you said so.
    func rests() {
        phone.hear(.paused)
        updateLockScreen()
    }

    func toggle() {
        if lab.status == .playing {
            phone.hear(.paused)
            lab.pause()
        } else if lab.status == .paused, run("play") {
            phone.hear(.played)
            lab.resume()
        }
        updateLockScreen()
    }

    func end() {
        phone.hear(.paused)
        save()
        lab.stop()
    }

    /// Its page comes next. Without a mix there is nothing to look back at, and the Lab closes.
    func endSet() {
        let hasMixes = lab.history.count > 1
        end()
        if !hasMixes { onClose() }
    }

    /// From the lock screen.
    func remote(_ command: String) {
        if let editor {
            if command == "toggle" || command == (editor.isPlaying ? "pause" : "play") { editor.toggle() }
            return
        }
        if let review {
            if command == "toggle" || command == (review.isPlaying ? "pause" : "play") { review.toggle() }
            return
        }
        switch command {
        case "play": if lab.status == .paused { toggle() }
        case "pause": if lab.status == .playing { toggle() }
        case "toggle": toggle()
        case "next": lab.skipAhead()
        default: break
        }
    }

    func shutdown() {
        isClosing = true
        editor?.pause()
        review?.pause()
        end()
        timer?.invalidate()
        crate?.cancel()
        [observer, away].compactMap { $0 }.forEach(NotificationCenter.default.removeObserver)
        engine.stop()
        // What another app played before may go on. Without a set it is the app's own player that plays.
        if hasSound { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    }

    /// Your word on how one song came in after the other. It is kept on this iPhone and with the set.
    func thumb(up: Bool, from: LabThumb.Song, to: LabThumb.Song) {
        lab.thumb(up: up, from: from, to: to)
        keepThumbs()
        if lab.history.contains(where: { $0.from?.id == from.id && $0.song.id == to.id }) {
            sent.songs = 0
            save()
        }
        rank(again: true)
    }

    private func keepThumbs() { Self.settings.set(try? JSONEncoder().encode(lab.thumbs), forKey: "aidj.lab.thumbs") }

    func keepSettings() {
        Self.settings.set(lab.chooses, forKey: "aidj.lab.chooses")
        Self.settings.set(lab.hard, forKey: "aidj.lab.hard")
        Self.settings.set(lab.provenFirst, forKey: "aidj.lab.proven")
        Self.settings.set(try? JSONEncoder().encode(lab.window), forKey: "aidj.lab.window")
    }

    // MARK: Time goes by

    private func tick() {
        lab.tick()
        review?.tick()
        editor?.tick()
        ticks += 1
        // Twice a second is enough for a clock.
        if ticks % 3 == 0, UIApplication.shared.applicationState == .active { objectWillChange.send() }
        if ticks % 25 == 0 { updateLockScreen() }
        guard ticks % 5 == 0 else { return }
        switch lab.status {
        case .playing: if !engine.isRunning { run("it plays") }
        // It plays in a moment. Until then a running engine keeps the app awake behind a locked screen.
        case .loading: break
        // At rest it only costs battery.
        case .paused: if engine.isRunning, ticks % 10 == 0 { engine.pause() }
        case .idle:
            if hearsMix { if !engine.isRunning { run("it plays") }; return }
            if engine.isRunning { engine.pause() }
            if review == nil { lab.mixer.clear() } // the last songs: up to 200 MB
        }
    }

    private func changed() {
        objectWillChange.send()
        rank()
        save()
        updateLockScreen()
        let isOn = lab.status != .idle
        if wasOn, !isOn, !isClosing, lab.history.count > 1, let set = lab.saved {
            wholes[set.id] = set
            // The question whether to end it may only just be closing, and iOS shows nothing new until it has.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                if let self, self.lab.status == .idle, !self.isClosing { self.ended = set }
            }
        }
        wasOn = isOn
    }

    private func rank(again: Bool = false) {
        let key = "\(lab.now?.song.id ?? "") \(lab.pool.count) \(lab.history.count)"
        guard again || key != ranked else { return }
        ranked = key
        candidates = lab.candidates
    }

    /// After each transition, as the web Lab does it.
    private func save() {
        let id = lab.id, songs = lab.history.count
        if sent.set != id { sent = (id, 0) }
        guard songs > max(1, sent.songs), let record = lab.record, let body = try? JSONSerialization.jsonObject(with: record) as? [String: Any] else { return }
        sent.songs = songs
        isKept = false
        Task { [weak self, log] in
            do {
                _ = try await NativeAudioPlugin.shared?.apiPost("api/dj/lab-sets", body)
                self?.isKept = true
            } catch {
                log("lab: the set isn't on the server: \(error.localizedDescription)")
                if let self, self.sent.set == id { self.sent.songs = 0 } // with the next change
            }
        }
    }

    func updateLockScreen() {
        if let review, let m = review.mix, let s = review.snippet {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = [
                MPMediaItemPropertyTitle: "\(m.from.title) → \(m.to.title)", MPMediaItemPropertyArtist: "DJ Lab · Review",
                MPMediaItemPropertyPlaybackDuration: s.seconds, MPNowPlayingInfoPropertyElapsedPlaybackTime: s.place, MPNowPlayingInfoPropertyPlaybackRate: s.isPlaying ? 1.0 : 0.0,
            ]
            MPNowPlayingInfoCenter.default().playbackState = s.isPlaying ? .playing : .paused
            return
        }
        guard let h = lab.heard else { return }
        let replay = lab.replay.flatMap { r in lab.replayPlace.map { " · \($0) of \(r.set.tracks.count)" } } ?? ""
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: h.song.title, MPMediaItemPropertyArtist: "DJ Lab · \(h.song.artist)\(replay)",
            MPMediaItemPropertyPlaybackDuration: h.length, MPNowPlayingInfoPropertyElapsedPlaybackTime: h.place,
            MPNowPlayingInfoPropertyPlaybackRate: lab.status == .playing ? 1.0 : 0.0,
        ]
        if let art, art.id == h.song.id { info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: art.image.size) { _ in art.image } } else { getArt(h.song) }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = lab.status == .playing ? .playing : .paused
    }

    private var asksForArt: String?
    private func getArt(_ song: AIDJSong) {
        guard asksForArt != song.id, let album = song.albumId else { return }
        asksForArt = song.id
        Task {
            guard let image = await signed().coverArt(album).flatMap(UIImage.init(data:)) else { return }
            art = (song.id, image)
            updateLockScreen()
        }
    }

    // MARK: Songs

    /// What the Lab knows about each song; nil: it hasn't analysed it.
    fileprivate actor Analyses {
        private var all: [String: LabAnalysis?] = [:]
        subscript(_ id: String) -> LabAnalysis?? { all[id] }
        func keep(_ a: LabAnalysis?, _ id: String) { all[id] = .some(a) }
    }
    private let known: Analyses

    private func signed() -> AIDJClient {
        client.credential = NativeAudioPlugin.shared?.signIn?.credential
        return client
    }

    private struct NotAnalysed: LocalizedError { var errorDescription: String? { "The Lab hasn't analysed it yet. Play it in the web Lab once." } }

    private nonisolated static func analysis(_ id: String, _ client: AIDJClient, _ known: Analyses) async throws -> LabAnalysis? {
        if let there = await known[id] { return there }
        let answer = try await client.json("/api/dj/grids?id=\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)")
        // Those of before version 2 got some tempos wrong: the web doesn't take them either.
        let grid = (answer["data"] as? [String: Any]).flatMap { ($0["version"] as? Int ?? 0) >= 2 ? $0["analysis"] : nil }
        let found = grid.flatMap { try? JSONSerialization.data(withJSONObject: $0) }.flatMap { try? JSONDecoder().decode(LabAnalysis.self, from: $0) }
        await known.keep(found, id)
        return found
    }

    /// The song's file and what the Lab knows about it. The file that is on the phone, if it is the original: in a smaller
    /// copy the beats are somewhere else.
    private nonisolated static func fetch(_ song: AIDJSong, _ client: AIDJClient, _ known: Analyses) async throws -> LabSet.Track {
        let (stored, credential) = await MainActor.run { (NativeAudioPlugin.shared?.storedOriginal(song.id), NativeAudioPlugin.shared?.signIn?.credential) }
        client.credential = credential
        // Not `async let`: an optimized build crashes here with it.
        let about = Task { try await analysis(song.id, client, known) }
        let file: URL
        if let stored { file = stored } else { file = try await client.cachedFile(song) }
        guard let a = try await about.value else { throw NotAnalysed() }
        let work = Task.detached(priority: .userInitiated) { try LabSound(file, isCancelled: { Task.isCancelled }) }
        let sound = try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
        return LabSet.Track(song, sound, a)
    }

    func open() async {
        guard playlist == nil else { return }
        do { playlists = [AIDJPlaylist.liked] + (try await signed().playlists()) } catch { problem = error.localizedDescription }
        let last = Self.settings.string(forKey: "aidj.lab.playlist")
        choose(playlists.first { $0.id == last } ?? AIDJPlaylist.liked)
        // Your proven transitions, and thumbs from another device: they count when the next song is chosen.
        await loadBook()
        await loadPast(quietly: true)
    }

    /// The songs to choose from. A set that plays goes on with those of the new playlist.
    func choose(_ p: AIDJPlaylist) {
        playlist = p
        Self.settings.set(p.id, forKey: "aidj.lab.playlist")
        songs = []
        checked = 0
        problem = nil
        lab.pool = []
        crate?.cancel()
        crate = Task { [weak self] in
            guard let self else { return }
            do { self.songs = try await self.signed().songs(of: p).filter { $0.duration < 1200 } } catch { if !Task.isCancelled { self.problem = error.localizedDescription }; return }
            let all = self.songs, client = self.signed(), known = self.known
            // Eight at a time, and the songs show up as they come.
            for from in stride(from: 0, to: all.count, by: 8) {
                let some = Array(all[from..<min(all.count, from + 8)])
                let found = await withTaskGroup(of: (Int, LabAnalysis?).self) { group -> [LabPick.Song] in
                    for (i, s) in some.enumerated() { group.addTask { (i, try? await LabModel.analysis(s.id, client, known)) } }
                    var got: [(Int, LabAnalysis?)] = []
                    for await r in group { got.append(r) }
                    return got.sorted { $0.0 < $1.0 }.compactMap { i, a in a.map { LabPick.Song(some[i], $0) } }
                }
                guard !Task.isCancelled else { return }
                self.checked = min(all.count, from + 8)
                if !found.isEmpty { self.lab.pool += found }
                self.rank()
            }
            if self.lab.pool.isEmpty { self.problem = "The Lab hasn't analysed any song of this playlist yet. Open it in the web Lab once." }
        }
    }

    // MARK: Past sets

    func loadPast(quietly: Bool = false) async {
        do {
            guard let data = try await NativeAudioPlugin.shared?.apiGet("api/dj/lab-sets", ["limit": "30"]) else { return }
            let sets = try JSONDecoder().decode(LabList<LabSavedSet>.self, from: data).data
            past = sets
            lab.learn(from: sets)
            keepThumbs()
        } catch {
            if quietly { return }
            if past == nil { past = [] }
            problem = "Past sets: \(error.localizedDescription)"
        }
    }

    /// With the bars of every mix: the list of all sets doesn't have them.
    func whole(_ set: LabSavedSet) async throws -> LabSavedSet {
        if let known = wholes[set.id] { return known }
        guard let data = try await NativeAudioPlugin.shared?.apiGet("api/dj/lab-sets", ["id": set.id]) else { return set }
        let whole = try JSONDecoder().decode(LabOne<LabSavedSet>.self, from: data).data
        wholes[set.id] = whole
        return whole
    }

    /// Whether the library still has a set's song. Nil: nobody has looked yet.
    func isGone(_ t: LabSavedSet.Song) -> Bool? { found[t.id].map { $0 == nil } }

    /// The library's song for each of these; nil where there is none any more.
    func find(_ tracks: [LabSavedSet.Song]) async throws -> [AIDJSong?] {
        for s in songs { found[s.id] = s }
        let open = tracks.filter { found[$0.id] == nil }, client = signed()
        for from in stride(from: 0, to: open.count, by: 8) {
            let some = Array(open[from..<min(open.count, from + 8)])
            for (id, song) in try await withThrowingTaskGroup(of: (String, AIDJSong?).self, returning: [(String, AIDJSong?)].self, body: { group in
                for t in some { group.addTask { (t.id, try await Self.lookUp(t, client)) } }
                var got: [(String, AIDJSong?)] = []
                for try await r in group { got.append(r) }
                return got
            }) { found[id] = .some(song) }
        }
        objectWillChange.send()
        return tracks.map { found[$0.id] ?? nil }
    }

    /// By its id, or by artist and title: a new tag can give the file a new id.
    private nonisolated static func lookUp(_ t: LabSavedSet.Song, _ client: AIDJClient) async throws -> AIDJSong? {
        do {
            if let o = try await client.subsonic("getSong?id=\(AIDJClient.queryEscape(t.id))")["song"] as? [String: Any], let song = AIDJSong(subsonic: o) { return song }
        } catch AIDJClientError.server { /* not by that id */ }
        let r = try await client.subsonic("search3?query=\(AIDJClient.queryEscape(t.title))&songCount=20&artistCount=0&albumCount=0")
        let hits = ((r["searchResult3"] as? [String: Any])?["song"] as? [[String: Any]] ?? []).compactMap(AIDJSong.init(subsonic:))
        return hits.first { t.name.isSame(as: .init($0)) }
    }

    /// A song of an old set, ready to be mixed.
    func track(_ t: LabSavedSet.Song) async throws -> LabSet.Track {
        guard let song = try await find([t])[0] else { throw Gone(title: t.title) }
        return try await Self.fetch(song, signed(), known)
    }
    private struct Gone: LocalizedError { let title: String; var errorDescription: String? { "\(title) is no longer in your library." } }

    /// An old set once more, from one of its songs on (0 is the first). `bar`: where that song came in, to go on from there.
    func play(_ set: LabSavedSet, from: Int = 0, bar: Int? = nil) async {
        guard lab.status == .idle, !isLooking else { return }
        isLooking = true
        defer { isLooking = false }
        do {
            let set = try await whole(set), songs = try await find(set.tracks)
            guard let replay = LabSet.Replay(set, songs, from: from) else { problem = "None of these songs is in your library any more."; return }
            begin("a replay") { lab.play(replay, fromBar: replay.entries[0].place == from + 1 ? bar : nil) }
            (showsPast, ended) = (false, nil)
        } catch { problem = "Couldn't play the set again: \(error.localizedDescription)" }
    }

    func saveAsPlaylist(_ set: LabSavedSet) async throws {
        var ids: [String] = []
        for t in set.tracks where !ids.contains(t.id) { ids.append(t.id) }
        _ = try await NativeAudioPlugin.shared?.apiPost("api/playlists/create-from-ids", ["name": "Lab set · \(set.day)", "songIds": ids])
    }

    // MARK: Your word on a mix

    /// Your known transitions. `fresh`: with those of the set you have just played.
    func loadBook(fresh: Bool = false) async {
        guard let p = NativeAudioPlugin.shared else { return }
        if fresh { _ = try? await p.apiPost("api/dj/known-transitions/import", [:]) }
        do { lab.book = LabBook(try JSONDecoder().decode(LabList<LabKnown>.self, from: try await p.apiGet("api/dj/known-transitions", [:])).data) } catch { log("lab: no known transitions: \(error.localizedDescription)") }
        objectWillChange.send()
    }

    /// For the book. `heard`: the mix as it just played, and as the Lab will play it when it is proven.
    func judge(_ m: LabSavedSet.Mix, _ heard: LabPlan, _ status: LabKnown.Status, why: String = "") async throws {
        var body: [String: Any] = ["status": status.rawValue, "preferred": LabKnown.Take(heard).json]
        if !why.isEmpty { body["note"] = LabKnown.note(lab.book[m.from.id, m.to.id]?.note, add: why) }
        try await write(m, body)
        keep(status == .proven ? heard : nil, m)
        log("lab: \(m.from.title) into \(m.to.title), \(heard.summary): \(status.rawValue)")
    }

    /// To the bar on this iPhone too: an older server only keeps where it begins.
    private func keep(_ plan: LabPlan?, _ m: LabSavedSet.Mix) {
        lab.takes[m.from.id + ">" + m.to.id] = plan
        Self.settings.set(try? JSONEncoder().encode(lab.takes), forKey: "aidj.lab.takes")
    }

    /// The way the Lab mixes these two from now on; nil: as the rules say.
    func choose(_ plan: LabPlan?, _ m: LabSavedSet.Mix, status: LabKnown.Status? = nil) async throws {
        var body: [String: Any] = ["preferred": plan.map { LabKnown.Take($0).json as Any } ?? NSNull()]
        if let status { body["status"] = status.rawValue } else if plan != nil { body.merge(open(m)) { $1 } }
        try await write(m, body)
        keep(plan, m)
    }
    /// A way that hasn't been heard here: where it begins is all there is of it.
    func choose(_ take: LabKnown.Take, _ m: LabSavedSet.Mix) async throws {
        try await write(m, open(m).merging(["preferred": take.json]) { $1 })
        keep(nil, m)
    }
    /// With "needs work" the Lab goes by the rules. Another way for the pair is there to be tried: not judged yet.
    private func open(_ m: LabSavedSet.Mix) -> [String: Any] { lab.book[m.from.id, m.to.id]?.status == .needsWork ? ["status": LabKnown.Status.lab.rawValue] : [:] }

    /// The versions you made by hand, by "from>to". They stay when the Lab plays another way.
    private(set) lazy var byHand: [String: LabPlan] = Self.settings.data(forKey: "aidj.lab.byhand").flatMap { try? JSONDecoder().decode([String: LabPlan].self, from: $0) } ?? [:]
    func made(_ plan: LabPlan, _ m: LabSavedSet.Mix) {
        byHand[m.from.id + ">" + m.to.id] = plan
        Self.settings.set(try? JSONEncoder().encode(byHand), forKey: "aidj.lab.byhand")
    }

    func say(_ status: LabKnown.Status, _ m: LabSavedSet.Mix) async throws { try await write(m, ["status": status.rawValue]) }

    /// The pair's own way with everything, also when the server only has where it begins.
    func own(_ k: LabKnown) -> LabKnown.Take? {
        guard let take = k.preferred else { return nil }
        if take.exact == nil, let plan = lab.takes[k.fromSongId + ">" + k.toSongId], take.kind == plan.kind.rawValue, take.bars == plan.N, take.entryA == plan.entryA, take.cueB == plan.cueB { return LabKnown.Take(plan) }
        return take
    }

    func role(_ role: LabKnown.Role?, _ m: LabSavedSet.Mix) async throws { try await write(m, ["role": role?.rawValue ?? NSNull()]) }

    private func write(_ m: LabSavedSet.Mix, _ body: [String: Any]) async throws {
        if lab.book[m.from.id, m.to.id] == nil { await loadBook(fresh: true) }
        guard let p = NativeAudioPlugin.shared, let known = lab.book[m.from.id, m.to.id] else { throw NotInBook() }
        lab.book.put(try JSONDecoder().decode(LabOne<LabKnown>.self, from: try await p.apiSend("PATCH", "api/dj/known-transitions/\(known.id)", body)).data)
        objectWillChange.send()
    }
    private struct NotInBook: LocalizedError { var errorDescription: String? { "The server doesn't know this pair yet. Try again in a moment." } }
}

@available(iOS 15.0, *)
extension LabSavedSet {
    /// "Dec 27, 2026 at 11:57 AM", and "Dec 27".
    var day: String { began?.formatted(date: .abbreviated, time: .shortened) ?? "A set" }
    var shortDay: String { began?.formatted(.dateTime.month(.abbreviated).day()) ?? "a set" }
}

/// Who may use the DJ Lab, the server says: today only an admin (src/routes/api/dj/lab-sets.ts). The app asks, instead of
/// looking at who it is, so that opening the Lab to others doesn't take a new app.
@available(iOS 15.0, *)
@MainActor
enum LabDoor {
    private static var key: String { "aidj.lab.open." + (NativeAudioPlugin.shared?.signIn?.credential?.account ?? "") }
    static var isOpen: Bool { UserDefaults.standard.bool(forKey: key) }

    static func ask() async {
        guard let p = NativeAudioPlugin.shared, let origin = p.serverOrigin, let who = p.signIn?.credential else { return }
        let client = AIDJClient(origin: origin), key = key
        client.credential = who
        do { _ = try await client.json("/api/dj/lab-sets?id=none") } catch AIDJClientError.http(let code, _) {
            // There is no set by that name: who is told so may come in. Anything but these two says nothing.
            if code == 404 { UserDefaults.standard.set(true, forKey: key) }
            if code == 403 { UserDefaults.standard.set(false, forKey: key) }
        } catch {}
    }
}

// MARK: - The screen

@available(iOS 15.0, *)
struct LabView: View {
    @ObservedObject var model: LabModel
    @State private var asksToEnd = false
    @State private var picks = false
    @State private var changes = false
    private var lab: LabSet { model.lab }
    private var isOn: Bool { lab.status != .idle }

    var body: some View {
        NavigationView {
            List {
                if let problem = model.problem { Section { Text(problem).foregroundColor(.red) } }
                if isOn { playing } else { opening }
                options
            }
            .listStyle(.insetGrouped)
            .navigationTitle("DJ Lab")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { if isOn { asksToEnd = true } else { model.onClose() } }
                        .confirmationDialog("End this set?", isPresented: $asksToEnd, titleVisibility: .visible) {
                            Button("End the set", role: .destructive) { model.endSet() }
                        } message: { Text("Closing the Lab stops the music. With the phone locked, or in another app, the set goes on.") }
                }
                ToolbarItem(placement: .primaryAction) { NavigationLink("Past sets", isActive: $model.showsPast) { PastSetsView(model: model) } }
            }
        }
        .navigationViewStyle(.stack)
        .task { await model.open() }
        .sheet(isPresented: $picks) { PickNextView(model: model, isOpen: $picks) }
        .background(EmptyView().sheet(isPresented: $changes) { ChangeNextView(model: model, isOpen: $changes) })
        // Not a second sheet on the same view: iOS 15 shows only one of them.
        .background(EmptyView().sheet(item: $model.ended) { AfterSetView(model: model, set: $0) })
    }

    // MARK: No set yet

    @ViewBuilder private var opening: some View {
        Section {
            playlistRow
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text(model.checked < model.songs.count ? "Looking for songs the Lab has analysed: \(model.checked) of \(model.songs.count)" : "\(lab.pool.count) of \(model.songs.count) songs are analysed and can be mixed.")
                if NativeAudioPlugin.shared?.isOnCellular == true { Text("You are on mobile data. The Lab downloads each song whole, often 30 MB or more, unless its original is on this iPhone.") }
            }
        }
        if let message = lab.message { Section { Text(message).foregroundColor(.secondary) } }
        if !lab.book.all.isEmpty {
            Section { NavigationLink { KnownView(model: model) } label: { HStack { Text("Known transitions"); Spacer(); Text("\(lab.book.all.filter { $0.status == .proven }.count) proven").foregroundColor(.secondary) } } }
        }
        Section("Begin with") {
            ForEach(lab.pool, id: \.song.id) { s in
                Button { model.start(s.song) } label: { row(s.song, "\(Self.bpm(s.analysis.bpm)) BPM") }.foregroundColor(.primary)
            }
        }
    }

    private var playlistRow: some View {
        Menu {
            ForEach(model.playlists) { p in Button(p.count > 0 ? "\(p.name) (\(p.count))" : p.name) { model.choose(p) } }
        } label: {
            HStack { Text("Playlist").foregroundColor(.primary); Spacer(); Text(model.playlist?.name ?? "…").lineLimit(1); Image(systemName: "chevron.up.chevron.down").font(.footnote) }
        }
    }

    // MARK: A set

    @ViewBuilder private var playing: some View {
        if let replay = lab.replay {
            Section {
                HStack {
                    VStack(alignment: .leading) {
                        Text("Replay of \(replay.set.shortDay)")
                        Text("Song \(lab.replayPlace ?? replay.entries[0].place) of \(replay.set.tracks.count), mixed as it was").font(.footnote).foregroundColor(.secondary)
                    }
                    Spacer()
                    Button("Leave") { lab.leaveReplay() }.buttonStyle(.borderless)
                }
            }
        }
        Section("Playing") {
            if let now = lab.now {
                row(now.song, "\(Self.bpm(lab.setBpm)) BPM")
                ProgressView(value: min(1, max(0, lab.place / max(1, lab.length))))
                HStack { Text(Self.time(lab.place)); Spacer(); Text("-" + Self.time(lab.length - lab.place)) }.font(.caption.monospacedDigit()).foregroundColor(.secondary)
            } else {
                HStack { ProgressView(); Text(lab.message ?? "Loading…").padding(.leading, 6) }
            }
            HStack {
                Button { model.toggle() } label: { Label(lab.status == .paused ? "Play" : "Pause", systemImage: lab.status == .paused ? "play.fill" : "pause.fill") }
                    .disabled(lab.now == nil)
                Spacer()
                Button { lab.skipAhead() } label: { Label("To the next mix", systemImage: "forward.end.fill") }.disabled(lab.now == nil || isFixed)
            }
            .buttonStyle(.borderless)
        }
        Section("Next") {
            if let next = lab.next {
                row(next.song, next.analysis.map { "\(Self.bpm($0.bpm)) BPM" } ?? "")
                Text(stage(next)).font(.subheadline.monospacedDigit()).foregroundColor(next.stage == .failed ? .red : .secondary)
                if let picture = next.picture {
                    Button { if lab.edit != nil { changes = true } } label: { MixPicture(picture: picture) { lab.placeInMix } }
                        .buttonStyle(.plain).accessibilityLabel("The next mix").accessibilityHint("Change it")
                }
                ForEach(next.notes, id: \.self) { Text($0).font(.footnote).foregroundColor(.secondary) }
                if !isFixed { Button("Another song") { lab.another() } }
            } else {
                Text(lab.message ?? (lab.now == nil ? "Comes with the first song." : "Nothing left that goes with it. Pick another playlist below.")).foregroundColor(.secondary)
            }
            if lab.now != nil {
                Button { picks = true } label: { HStack { Text("Pick what comes next").foregroundColor(.primary); Spacer(); Image(systemName: "chevron.right").font(.footnote).foregroundColor(.secondary) } }
            }
        }
        if !lab.queue.isEmpty {
            Section("After that") {
                ForEach(lab.queue) { row($0, "") }.onDelete { i in i.map { lab.queue[$0].id }.forEach(lab.removeFromQueue) }
            }
        }
        if !lab.toCome.isEmpty {
            Section("Then, as in the set") {
                ForEach(lab.toCome.prefix(2), id: \.place) { e in
                    VStack(alignment: .leading) {
                        Text(e.song.title).lineLimit(1)
                        if let kind = e.then.kind { Text("\(kind.rawValue), \(e.then.bars ?? 0) bars").font(.footnote).foregroundColor(.secondary) }
                    }
                }
                if lab.toCome.count > 2 { Text("\(lab.toCome.count - 2) more").foregroundColor(.secondary) }
            }
        }
        if lab.history.count > 1 {
            Section("This set") { ForEach(lab.history.reversed()) { played($0) } }
        }
    }

    /// It begins in a moment, or has begun.
    private var isFixed: Bool { lab.next?.stage == .committed || lab.next?.stage == .mixing }

    private func stage(_ n: LabSet.Next) -> String {
        let how = (n.plan.map(\.summary) ?? "") + (n.how == .proven ? " · proven" : n.how == .yours ? " · yours" : "")
        switch n.stage {
        case .loading: return "Loading…"
        case .locked, .committed: return "In \(Self.time(lab.untilNext ?? 0)) · \(how)"
        case .mixing: return "Mixing now · \(how)"
        case .failed: return n.error ?? "Can't be mixed"
        }
    }

    private func played(_ p: LabSet.Played) -> some View {
        HStack {
            row(p.song, Self.time(p.at) + (p.plan.map { " · \($0.summary)" } ?? ""))
            if let from = p.from { Thumbs(model: model, from: .init(from), to: .init(p.song)) }
        }
        .buttonStyle(.borderless)
    }

    // MARK: How

    private var options: some View {
        Section {
            if isOn { playlistRow }
            if isOn, lab.isReplay {
                Toggle("Go on by itself after the last song", isOn: Binding(get: { lab.goesOn }, set: { lab.goesOn = $0 }))
            } else {
                Toggle("Choose songs by itself", isOn: Binding(get: { lab.chooses }, set: { lab.chooses = $0; model.keepSettings() }))
            }
            Toggle("Your proven transitions first", isOn: Binding(get: { lab.provenFirst }, set: { lab.provenFirst = $0; model.keepSettings(); model.objectWillChange.send() }))
            Toggle("Short, hard mixes", isOn: Binding(get: { lab.hard }, set: { lab.hard = $0; model.keepSettings() }))
            Stepper("Up to \(Int(lab.window.down)) % slower", value: Binding(get: { lab.window.down }, set: { lab.window.down = $0; model.keepSettings() }), in: 0...8)
            Stepper("Up to \(Int(lab.window.up)) % faster", value: Binding(get: { lab.window.up }, set: { lab.window.up = $0; model.keepSettings() }), in: 0...8)
        } header: { Text("How it mixes") } footer: { Text("The tempo it prefers for the next song. When nothing is left there, it takes one from further away.") }
    }

    private func row(_ s: AIDJSong, _ detail: String) -> some View { Self.row(s, detail) }

    static func row(_ s: AIDJSong, _ detail: String) -> some View {
        HStack {
            VStack(alignment: .leading) { Text(s.title).lineLimit(1); Text(s.artist).font(.footnote).foregroundColor(.secondary).lineLimit(1) }
            Spacer()
            Text(detail).font(.footnote.monospacedDigit()).foregroundColor(.secondary)
        }
        .contentShape(Rectangle())
    }

    static func bpm(_ x: Double) -> String { x == x.rounded() ? "\(Int(x))" : String(format: "%.1f", x) }
    static func time(_ s: Double) -> String { let t = max(0, Int(s)); return String(format: "%d:%02d", t / 60, t % 60) }
}
