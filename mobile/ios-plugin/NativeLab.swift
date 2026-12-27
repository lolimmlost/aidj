import AVFoundation
import MediaPlayer
import SwiftUI
import UIKit

/*
 * The DJ Lab: a set that mixes itself, drop to drop, also while the phone is locked. The rules and the sound are in
 * AIDJKit (LabSet, LabMixer); here are a speaker, the songs from the server, the lock screen and a plain screen.
 *
 * It mixes songs the web Lab has analysed (GET /api/dj/grids). A set ends when this screen is closed; the server
 * keeps what was played, next to the web Lab's sets.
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
    @Published private(set) var past: [PastSet]?

    /// Before the first sound of a set: the app's own player has to be quiet, and leave the lock screen to it.
    var onBegin: () -> Void = {}
    var onClose: () -> Void = {}
    private let log: (String) -> Void

    private static let settings = UserDefaults.standard
    private var art: (id: String, image: UIImage)?, sent = 0, ranked = "", ticks = 0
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
        lab.log = log
        lab.onChange = { [weak self] in self?.changed() }
        phone.log = { log("lab: \($0)") }
        phone.appState = { UIApplication.shared.applicationState == .active ? .active : UIApplication.shared.applicationState == .inactive ? .inactive : .background }
        phone.onDecision = { [weak self] in self?.decide($0) }
        connect()
    }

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
            Task { @MainActor in if let self, self.lab.status == .playing { self.run("another output") } }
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
        case .hold, .pause: lab.pause()
        case let .resume(why): if run(why) { lab.resume() }
        case .rebuild: // every engine is dead
            end()
            problem = "iOS has restarted its audio. Close the Lab and open it again."
        case .tellPage: break
        }
        updateLockScreen()
    }

    // MARK: Buttons

    func start(_ song: AIDJSong) {
        onBegin()
        hasSound = true
        phone.start()
        phone.hear(.played)
        guard run("a set") else { return }
        problem = nil
        sent = 0
        lab.start(with: song)
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in Task { @MainActor in self?.tick() } }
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

    /// From the lock screen.
    func remote(_ command: String) {
        switch command {
        case "play": if lab.status == .paused { toggle() }
        case "pause": if lab.status == .playing { toggle() }
        case "toggle": toggle()
        case "next": lab.skipAhead()
        default: break
        }
    }

    func shutdown() {
        end()
        timer?.invalidate()
        crate?.cancel()
        observer.map(NotificationCenter.default.removeObserver)
        engine.stop()
        // What another app played before may go on. Without a set it is the app's own player that plays.
        if hasSound { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    }

    func thumb(up: Bool, _ p: LabSet.Played) {
        lab.thumb(up: up, p)
        Self.settings.set(try? JSONEncoder().encode(lab.thumbs), forKey: "aidj.lab.thumbs")
        rank(again: true)
    }

    func keepSettings() {
        Self.settings.set(lab.chooses, forKey: "aidj.lab.chooses")
        Self.settings.set(lab.hard, forKey: "aidj.lab.hard")
        Self.settings.set(try? JSONEncoder().encode(lab.window), forKey: "aidj.lab.window")
    }

    // MARK: Time goes by

    private func tick() {
        lab.tick()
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
            if engine.isRunning { engine.pause() }
            lab.mixer.clear() // the last songs: up to 200 MB
        }
    }

    private func changed() {
        objectWillChange.send()
        rank()
        save()
        updateLockScreen()
    }

    private func rank(again: Bool = false) {
        let key = "\(lab.now?.song.id ?? "") \(lab.pool.count) \(lab.history.count)"
        guard again || key != ranked else { return }
        ranked = key
        candidates = lab.candidates
    }

    /// After each transition, as the web Lab does it.
    private func save() {
        guard lab.history.count > max(1, sent), let record = lab.record, let body = try? JSONSerialization.jsonObject(with: record) as? [String: Any] else { return }
        sent = lab.history.count
        Task { [log] in
            do { _ = try await NativeAudioPlugin.shared?.apiPost("api/dj/lab-sets", body) } catch { log("lab: the set isn't on the server: \(error.localizedDescription)") }
        }
    }

    private func updateLockScreen() {
        guard let h = lab.heard else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: h.song.title, MPMediaItemPropertyArtist: "DJ Lab · \(h.song.artist)",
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

    struct PastSet: Decodable, Identifiable {
        struct Song: Decodable { let title: String, artist: String, at: Double, kind: String?, bars: Int? }
        let id: String, startedAt: String?, setBpm: Double?, tracks: [Song]
        var day: String {
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            guard let text = startedAt, let d = f.date(from: text) ?? ISO8601DateFormatter().date(from: text) else { return "A set" }
            return d.formatted(date: .abbreviated, time: .shortened)
        }
    }

    func loadPast() async {
        struct Answer: Decodable { let data: [PastSet] }
        do {
            guard let data = try await NativeAudioPlugin.shared?.apiGet("api/dj/lab-sets", ["limit": "30"]) else { return }
            past = try JSONDecoder().decode(Answer.self, from: data).data
        } catch {
            past = []
            problem = "Past sets: \(error.localizedDescription)"
        }
    }
}

// MARK: - The screen

@available(iOS 15.0, *)
struct LabView: View {
    @ObservedObject var model: LabModel
    @State private var asksToEnd = false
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
                            Button("End the set", role: .destructive) { model.onClose() }
                        } message: { Text("Closing the Lab stops the music. With the phone locked, or in another app, the set goes on.") }
                }
                ToolbarItem(placement: .primaryAction) { NavigationLink("Past sets") { PastSetsView(model: model) } }
            }
        }
        .navigationViewStyle(.stack)
        .task { await model.open() }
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
                ForEach(next.notes, id: \.self) { Text($0).font(.footnote).foregroundColor(.secondary) }
                if !isFixed { Button("Another song") { lab.another() } }
            } else {
                Text(lab.message ?? (lab.now == nil ? "Comes with the first song." : "Nothing left that goes with it. Pick another playlist below.")).foregroundColor(.secondary)
            }
        }
        if !lab.queue.isEmpty {
            Section("After that") {
                ForEach(lab.queue) { row($0, "") }.onDelete { i in i.map { lab.queue[$0].id }.forEach(lab.removeFromQueue) }
            }
        }
        if lab.now != nil {
            Section {
                ForEach(model.candidates.prefix(25), id: \.song.id) { c in
                    Button { lab.lock(c.song) } label: { candidate(c) }
                        .foregroundColor(.primary).disabled(isFixed || c.song.id == lab.next?.song.id)
                        .swipeActions { Button("After next") { lab.add(c.song) }.tint(.blue) }
                }
            } header: { Text("Goes with it") } footer: { Text("Tap to mix it in next. Swipe to play it after the next one.") }
        }
        if lab.history.count > 1 {
            Section("This set") { ForEach(lab.history.reversed()) { played($0) } }
        }
    }

    /// It begins in a moment, or has begun.
    private var isFixed: Bool { lab.next?.stage == .committed || lab.next?.stage == .mixing }

    private func stage(_ n: LabSet.Next) -> String {
        let how = n.plan.map(\.summary) ?? ""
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
            if p.from != nil {
                let mine = lab.thumb(for: p)
                Button { model.thumb(up: true, p) } label: { Image(systemName: mine == true ? "hand.thumbsup.fill" : "hand.thumbsup") }.accessibilityLabel("Good transition")
                Button { model.thumb(up: false, p) } label: { Image(systemName: mine == false ? "hand.thumbsdown.fill" : "hand.thumbsdown") }.accessibilityLabel("Bad transition")
            }
        }
        .buttonStyle(.borderless)
    }

    private func candidate(_ c: LabPick.Candidate) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            row(c.song, "\(Self.bpm(c.analysis.bpm)) BPM")
            let words = c.reasons + c.warnings
            if !words.isEmpty { Text(words.joined(separator: " · ")).font(.caption).foregroundColor(c.thumb == false ? .red : .secondary) }
        }
    }

    // MARK: How

    private var options: some View {
        Section {
            if isOn { playlistRow }
            Toggle("Choose songs by itself", isOn: Binding(get: { lab.chooses }, set: { lab.chooses = $0; model.keepSettings() }))
            Toggle("Short, hard mixes", isOn: Binding(get: { lab.hard }, set: { lab.hard = $0; model.keepSettings() }))
            Stepper("Up to \(Int(lab.window.down)) % slower", value: Binding(get: { lab.window.down }, set: { lab.window.down = $0; model.keepSettings() }), in: 0...8)
            Stepper("Up to \(Int(lab.window.up)) % faster", value: Binding(get: { lab.window.up }, set: { lab.window.up = $0; model.keepSettings() }), in: 0...8)
        } header: { Text("How it mixes") } footer: { Text("The tempo it prefers for the next song. When nothing is left there, it takes one from further away.") }
    }

    private func row(_ s: AIDJSong, _ detail: String) -> some View {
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

@available(iOS 15.0, *)
private struct PastSetsView: View {
    @ObservedObject var model: LabModel

    var body: some View {
        List {
            if let past = model.past {
                if past.isEmpty { Text("No sets yet.").foregroundColor(.secondary) }
                ForEach(past) { s in
                    NavigationLink {
                        List(Array(s.tracks.enumerated()), id: \.offset) { _, t in
                            HStack {
                                VStack(alignment: .leading) { Text(t.title).lineLimit(1); Text(t.artist).font(.footnote).foregroundColor(.secondary).lineLimit(1) }
                                Spacer()
                                Text(LabView.time(t.at) + (t.kind.map { " · \($0)" } ?? "")).font(.footnote.monospacedDigit()).foregroundColor(.secondary)
                            }
                        }
                        .navigationTitle(s.day)
                        .navigationBarTitleDisplayMode(.inline)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(s.day)
                            Text("\(s.tracks.count) songs" + (s.setBpm.map { " · \(LabView.bpm($0)) BPM" } ?? "")).font(.footnote).foregroundColor(.secondary)
                        }
                    }
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Past sets")
        .task { await model.loadPast() }
    }
}
