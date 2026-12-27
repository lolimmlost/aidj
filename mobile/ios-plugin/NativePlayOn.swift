import AVFoundation
import AVKit
import Capacitor
import SwiftUI
import UIKit
import WebKit

/**
 * "Play on": choose which device or speaker plays, and be its remote. The rules are in
 * PlayTargets (AIDJKit); here they are shown and carried out.
 *
 * Other devices are reached over a playback socket of its own (PlayTargets.Link), not the web
 * page's: that one can be asleep, or dead without knowing. Speakers are plain HTTP. This phone is
 * started through the web page, like Play here, so that its queue and the server follow; the last
 * part of this file is all that touches the player.
 *
 * One message per move, and it isn't POST /api/playback/transfer: that only writes down that a
 * device plays, before it has heard anything.
 */
@available(iOS 15.0, *)
@MainActor
final class PlayOnModel: ObservableObject {
    static let shared = PlayOnModel()

    @Published private(set) var board = PlayTargets.Board()
    @Published private(set) var move: PlayTargets.Move?
    /// What went wrong, or isn't certain.
    @Published private(set) var note: String?
    /// Why the other devices can't be seen.
    @Published private(set) var offline: String?
    /// The sheet is up: it shows the note itself.
    var isOpen = false { didSet { if isOpen { note = nil; stayAwake() } } }

    private var player: NativeAudioPlugin? { NativeAudioPlugin.shared }
    private let link = PlayTargets.Link(request: { await NativeAudioPlugin.shared?.playOnSocket() },
                                        hear: { word in Task { @MainActor in PlayOnModel.shared.hear(word) } })
    private var loop: Task<Void, Never>?
    private var awakeUntil = Date.distantPast
    /// When each was last asked.
    private var polledAt = Date.distantPast, saidHelloAt = Date.distantPast, speakerAt = Date.distantPast
    private static let helloEvery = 20.0
    /// What is being done, one thing after the other.
    private var work: Task<Void, Never>?
    /// A button was pressed for this device, and it hasn't said anything since.
    private var pressed: (id: String, name: String, at: Date)?
    /// The web page was asked for the speaker it plays on.
    private var askedPage = false

    private init() {
        board.phoneId = UserDefaults.standard.string(forKey: "aidj.playOn.phoneId")
        if let s = UserDefaults.standard.stringArray(forKey: "aidj.playOn.speaker"), s.count == 2 { adopt(s[0], s[1]) }
    }

    // MARK: What the screens use

    /// Look and listen for this long: while the sheet is up, or something else has the music.
    func stayAwake(_ sec: Double = 30) {
        awakeUntil = max(awakeUntil, Date().addingTimeInterval(sec))
        guard loop == nil else { return }
        (polledAt, saidHelloAt, askedPage) = (.distantPast, .distantPast, false)
        look()
        loop = Task { [weak self] in
            await self?.link.open()
            while let self, self.isOpen || Date() < self.awakeUntil {
                self.turn()
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            guard let self else { return }
            self.loop = nil // before the wait: something asked for now starts a new one
            await self.link.close()
        }
    }

    /// Bring the music there, at the same spot.
    func play(on target: PlayTargets.Target) {
        look()
        let now = Date(), rows = board.rows(nil, now: now)
        guard let row = (rows.devices + rows.speakers).first(where: { $0.target == target }) else { return }
        guard let music = board.holder(now: now) else { return say("Nothing to play yet: pick a song first.") }
        // It can't be called back once it is told to start.
        if let m = move, m.isUnderWay, case .speaker = m.to { return say("\(m.name) is still starting.") }
        (move, note, pressed) = (nil, nil, nil)
        work?.cancel()
        guard music.target != target else {
            if !music.report.playing, !press(.play) { player?.offlineToggle() } // this phone: its own Play
            return
        }
        board.pausedId = nil
        stayAwake(60)
        let (m, actions) = PlayTargets.Move.start(music, to: target, name: row.name, phoneId: board.phoneId ?? "aidj-ios", now: now)
        move = m
        carryOut(actions)
    }

    /// A button pressed here, for whatever plays somewhere else; nil: play or pause. False when this
    /// phone has the music: then the button is its own.
    @discardableResult
    func press(_ order: PlayTargets.Order?) -> Bool {
        guard !startingHere else { return false }
        look()
        let now = Date()
        guard board.phone?.playing != true else { return false }
        guard let h = board.holder(now: now), h.target != .phone, h.report.song != nil else { return false }
        let order = order ?? (h.report.playing ? .pause : .play)
        let actions = PlayTargets.remote(order, h, now: now)
        guard !actions.isEmpty else { say("\(h.name) is paused: press Play first."); return true }
        stayAwake()
        note = nil
        if move?.step == .checking { move = nil } // it stops or jumps because you say so
        player?.playOnLog("play on: \(order) for \(h.name)")
        if case .device(let id) = h.target {
            pressed = (id, h.name, now)
            if order == .pause { board.pausedId = id }
            // Where you put it, until it says so itself.
            if case .send(.play(_, _, let sec))? = actions.first { board.words[id]?.positionSec = sec; board.words[id]?.at = now }
        }
        carryOut(actions)
        return true
    }

    /// For Now Playing and the bar: what plays somewhere else, as if it played here. True then.
    /// Asked twice a second while the app runs, which keeps this awake for as long as that lasts.
    func show(in n: inout NowInfo) -> Bool {
        guard !n.playing else { return false }
        let h = board.holder(now: Date()).flatMap { $0.target == .phone ? nil : $0 }
        if h != nil || n.playingOn != nil || board.speaker != nil { stayAwake(5) }
        guard let h, let song = h.report.song else { return false }
        if n.id != song.id {
            (n.id, n.title, n.artist, n.album) = (song.id, song.title, song.artist, song.album)
            (n.art, n.image, n.quality, n.liked) = (nil, nil, nil, nil)
        }
        (n.playingOn, n.playingOnSong) = (h.name, [song.title, song.artist].filter { !$0.isEmpty }.joined(separator: " · "))
        (n.playing, n.position, n.duration) = (h.report.playing, h.report.position(now: Date()), song.durationSec ?? n.duration)
        return true
    }

    /// Somebody else signed in: their devices from now on. The line was the last one's.
    func forget() {
        work?.cancel()
        (move, note, offline, pressed) = (nil, nil, nil, nil)
        let phone = board.phoneId
        board = PlayTargets.Board()
        board.phoneId = phone
        UserDefaults.standard.removeObject(forKey: "aidj.playOn.speaker")
        (polledAt, saidHelloAt) = (.distantPast, .distantPast)
        let link = link, on = loop != nil
        Task { await link.close(); if on { await link.open() } }
    }

    /// The server can be reached again: ask for the devices and speakers now, not at the next turn.
    func lookAgain() {
        offline = nil
        (polledAt, saidHelloAt, askedPage) = (.distantPast, .distantPast, false)
    }

    // MARK: Looking and listening

    private func turn() {
        let now = Date()
        look()
        if now.timeIntervalSince(polledAt) > 10 {
            polledAt = now
            Task { await whoAmI() }
            Task { await poll() }
        }
        if now.timeIntervalSince(saidHelloAt) > Self.helloEvery {
            saidHelloAt = now
            Task { await link.send(.hello) }
        }
        if board.speaker != nil, now.timeIntervalSince(speakerAt) > 3 {
            speakerAt = now
            Task { await followSpeaker() }
        }
        if board.phone?.playing == true { tell(.phonePlays) }
        tell(.tick)
        if let p = pressed, now.timeIntervalSince(p.at) > 5 {
            pressed = nil
            say("\(p.name) doesn't answer.")
        }
    }

    /// This phone's player. Only what changed: the sheet would be drawn again at each look.
    private func look() {
        let r = player?.playOnReport(), old = board.phone, now = Date()
        if let r, let old, r.playing == old.playing, r.songs == old.songs, abs(r.position(now: now) - old.position(now: now)) < 1 { return }
        if r != old { board.phone = r }
    }

    private func poll() async {
        guard let p = player else { return }
        do {
            let devices = try PlayTargets.devices(await p.apiGet("api/playback/devices", [:]))
            let saved = try PlayTargets.session(await p.apiGet("api/playback/state", [:]))
            if devices != board.listed { board.listed = devices }
            (board.saved, board.savedAt) = (saved, Date())
            offline = nil
        } catch { offline = error.localizedDescription }
        if let d = try? await p.apiGet("api/speakers", [:]), let s = try? PlayTargets.speakers(d), s != board.speakers { board.speakers = s }
    }

    /// The web page knows this phone's id, and a speaker chosen in the AIDJ tab.
    private func whoAmI() async {
        if let id = await player?.playOnPage("aidj_device_id"), id != board.phoneId {
            UserDefaults.standard.set(id, forKey: "aidj.playOn.phoneId")
            board.phoneId = id
            board.words[id] = nil
        }
        guard board.speaker == nil, !askedPage else { return }
        askedPage = true
        guard let text = await player?.playOnPage("aidj-speaker-output"),
              let o = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let a = (o["state"] as? [String: Any])?["active"] as? [String: Any],
              let id = a["id"] as? String, let name = a["name"] as? String else { return }
        adopt(id, name)
    }

    /// A speaker that has our music already: what it plays comes with the next look at it.
    private func adopt(_ id: String, _ name: String) {
        board.speaker = .init(.speaker(id), name, .init(playing: false, songs: [], positionSec: 0, at: Date()))
    }

    private func followSpeaker() async {
        guard case .speaker(let id)? = board.speaker?.target, let s = try? await speakerState(id), board.speaker?.target == .speaker(id) else { return }
        board.speakerSaid(s, now: Date())
        if board.speaker == nil { speakerIs(nil) }
    }

    private func speakerState(_ id: String) async throws -> PlayTargets.SpeakerState {
        guard let p = player else { throw SubsonicError.failed("no player") }
        return try PlayTargets.speakerState(await p.apiGet("api/speakers/state", ["playerId": id]))
    }

    private func hear(_ word: PlayTargets.Word) {
        switch word {
        case .report(let r):
            offline = nil
            board.hear(r)
            if r.deviceId == pressed?.id { pressed = nil }
            tell(.word(r))
        case .askAgain:
            polledAt = .distantPast
            saidHelloAt = .distantPast
        case .closed(let why):
            offline = why
            tell(.lineDown(why))
        }
    }

    // MARK: Doing it

    private func tell(_ event: PlayTargets.Move.Event) {
        guard var m = move else { return }
        let was = m.step, now = Date()
        let actions = m.handle(event, holder: board.holder(now: now), now: now)
        guard m != move else { return carryOut(actions) }
        move = m
        if m.step != was {
            player?.playOnLog("play on: \(m.music.name) → \(m.name): \(m.step)\(m.note.map { ", " + $0 } ?? "")")
            if m.step == .done, m.note == nil { UIAccessibility.post(notification: .announcement, argument: "Playing on \(m.name)") }
        }
        if m.step == .done || m.step == .failed { note = nil; m.note.map(say) }
        carryOut(actions)
    }

    private func say(_ text: String) {
        note = text
        if !isOpen { NativeShell.tabs?.nowModel.flash(text, seconds: 4) }
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    private func carryOut(_ actions: [PlayTargets.Action]) {
        guard !actions.isEmpty else { return }
        let before = work
        work = Task {
            await before?.value
            for a in actions where !Task.isCancelled {
                do { try await carryOut(a) } catch {
                    guard !Task.isCancelled, !(error is CancellationError) else { return }
                    player?.playOnLog("play on: \(error.localizedDescription)")
                    if move.map({ $0.step == .starting || $0.step == .stopping }) == true { tell(.error(error.localizedDescription)) }
                    else { say(error.localizedDescription) }
                    return
                }
            }
        }
    }

    private func carryOut(_ action: PlayTargets.Action) async throws {
        guard let p = player else { return }
        switch action {
        case .send(let m):
            await link.send(m)
        case .askSoon:
            saidHelloAt = Date().addingTimeInterval(1 - Self.helloEvery)
        case .pausePhone:
            if p.offlineNowPlaying().playing { p.offlineToggle() }
        case let .playPhone(r, sec):
            startingHere = true
            defer { startingHere = false }
            try await p.playOnStart(r, at: sec)
        case .save(let r):
            for last in [false, true] {
                do {
                    let body = try PlayTargets.saving(r, over: await p.apiGet("api/playback/state", [:]), now: Date())
                    if let body { _ = try await p.apiPost("api/playback/state", body) }
                    return
                } catch where !last { try await Task.sleep(nanoseconds: 1_000_000_000) } // the web page may be saving it now
            }
        case let .playSpeaker(id, r, sec):
            let name = board.speakers?.first { $0.id == id }?.name ?? board.speaker?.name ?? "The speaker"
            do {
                _ = try await p.apiPost("api/speakers/play", ["playerId": id, "songIds": r.nextIds, "positionSec": sec])
            } catch {
                // A cold one can take longer than we wait: look before calling it a failure.
                guard let s = try? await speakerState(id), s.state == .playing, s.songId == r.song?.id else {
                    throw SubsonicError.failed("\(name) didn't start: \(error.localizedDescription).")
                }
            }
            try Task.checkCancellation()
            board.speaker = .init(.speaker(id), name, .init(playing: true, songs: r.songs, index: r.index, positionSec: sec, at: Date()))
            speakerIs((id, name))
            tell(.speaker(.init(state: .playing, songId: r.song?.id, positionSec: sec)))
        case let .speaker(id, what, value):
            var body: [String: Any] = ["playerId": id, "action": what]
            if let value { body["value"] = value }
            let name = board.speaker?.name ?? "The speaker"
            do {
                // It may have stopped long ago, or be somebody else's by now: Play would start it again.
                guard try await speakerState(id).state != .idle else {
                    board.speaker = nil
                    speakerIs(nil)
                    return say("\(name) has stopped.")
                }
                _ = try await p.apiPost("api/speakers/control", body)
            } catch { throw SubsonicError.failed("\(name): \(error.localizedDescription).") }
            await followSpeaker()
        case .stopSpeaker(let id):
            // Where it is by our own count, should it not say.
            let r = board.speaker?.report, s = try? await speakerState(id)
            _ = try await p.apiPost("api/speakers/control", ["playerId": id, "action": "stop"])
            board.speaker = nil
            speakerIs(nil)
            tell(.speaker(s ?? .init(state: .paused, songId: r?.song?.id, positionSec: r?.position(now: Date()) ?? 0)))
        }
    }

    /// This phone is being started: the player's own functions are for the phone then.
    private var startingHere = false

    /// Remembered for the next start of the app, and told to the web page: it is the speaker's
    /// remote then, and doesn't start this phone as well.
    private func speakerIs(_ s: (id: String, name: String)?) {
        UserDefaults.standard.set(s.map { [$0.id, $0.name] }, forKey: "aidj.playOn.speaker")
        var o: [String: Any] = ["command": "speaker"]
        if let s { o["speaker"] = ["id": s.id, "name": s.name] }
        player?.notifyListeners("remoteCommand", data: o)
    }
}

// MARK: - The sheet

@available(iOS 15.0, *)
struct PlayOnSheet: View {
    @ObservedObject private var model = PlayOnModel.shared
    @StateObject private var output = AudioOutput()
    @Environment(\.dismiss) private var dismiss
    /// In use by something else: asked first.
    @State private var takeOver: PlayTargets.Speaker?

    var body: some View {
        let now = Date(), music = model.board.holder(now: now), rows = model.board.rows(model.move, now: now)
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Play on").font(.headline).accessibilityAddTraits(.isHeader)
                    nowOn(music).font(.subheadline).foregroundColor(.secondary)
                }
                Spacer()
                Button("Done") { dismiss() }
            }
            .padding(.horizontal).padding(.top, 14).padding(.bottom, 6)
            List {
                if let note = model.note { Label(note, systemImage: "exclamationmark.triangle") }
                if let music, music.target != .phone { PlayOnRemote(model: model, music: music) }
                Section {
                    row(rows.devices[0])
                    airPlay
                    ForEach(rows.devices.dropFirst()) { row($0) }
                } header: { Text("Devices") } footer: { Text(footer) }
                if !rows.speakers.isEmpty {
                    Section { ForEach(rows.speakers) { row($0) } } header: { Text("Speakers") }
                }
            }
            .listStyle(.insetGrouped)
        }
        .onAppear { model.isOpen = true }
        .onDisappear { model.isOpen = false }
        .confirmationDialog("\(takeOver?.name ?? "") is in use: \(takeOver.flatMap { model.board.inUse($0) } ?? "")",
                            isPresented: Binding(get: { takeOver != nil }, set: { if !$0 { takeOver = nil } }), titleVisibility: .visible) {
            Button("Take it over") { if let s = takeOver { model.play(on: .speaker(s.id)) } }
        }
    }

    private func nowOn(_ h: PlayTargets.Holder?) -> Text {
        guard let h else { return Text("Nothing is playing") }
        let name = Text(h.target == .phone ? "this iPhone" : h.name)
        return h.report.playing ? Text("Now on ") + (h.target == .phone ? name : name.foregroundColor(.green)) : Text("Paused on ") + name
    }

    private var footer: String {
        if let why = model.offline { return why }
        return model.board.phoneId == nil ? "Open the AIDJ tab once to see your other devices."
            : "Your other devices show here while AIDJ is open on them."
    }

    private func row(_ r: PlayTargets.Row) -> some View {
        Button {
            if case .speaker(let id) = r.target, let s = model.board.speakers?.first(where: { $0.id == id }), model.board.inUse(s) != nil { takeOver = s }
            else if r.state == .ready || r.state == .paused { model.play(on: r.target) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: ["phone": "iphone", "mobile": "iphone", "tablet": "ipad", "speaker": "hifispeaker"][r.kind] ?? "desktopcomputer")
                    .frame(width: 28).foregroundColor(r.state == .playing ? .green : .secondary).accessibilityHidden(true)
                LabeledRow(title: r.name, detail: r.text)
                Spacer()
                if r.state == .connecting { ProgressView().accessibilityHidden(true) }
                if r.state == .playing { Image(systemName: "checkmark").foregroundColor(.green).accessibilityHidden(true) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(r.state == .playing ? .isSelected : [])
        .accessibilityHint(r.state == .ready || r.state == .paused ? "Plays the music there" : "")
    }

    /// Belongs to this phone: where its own sound goes.
    private var airPlay: some View {
        HStack(spacing: 12) {
            Image(systemName: "airplayaudio").frame(width: 28).foregroundColor(.secondary).accessibilityHidden(true)
            LabeledRow(title: "AirPlay and Bluetooth", detail: output.name).accessibilityElement(children: .combine)
            Spacer()
            SystemPicker(view: output.picker).frame(width: 30, height: 30)
        }
        .padding(.leading, 16)
        .contentShape(Rectangle())
        .onTapGesture { output.open() }
    }

    /// Where this phone's sound goes, and the system's list to change it.
    private final class AudioOutput: ObservableObject {
        @Published var name = AudioOutput.current
        let picker = AVRoutePickerView()
        private var watch: NSObjectProtocol?

        init() {
            picker.prioritizesVideoDevices = false
            picker.tintColor = .secondaryLabel
            picker.activeTintColor = .systemGreen
            watch = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
                self?.name = AudioOutput.current
            }
        }

        deinit { watch.map(NotificationCenter.default.removeObserver) }

        /// From anywhere in the row: the system only opens it from its own button.
        func open() { (picker.subviews.first { $0 is UIButton } as? UIButton)?.sendActions(for: .touchUpInside) }

        static var current: String {
            let out = AVAudioSession.sharedInstance().currentRoute.outputs.first
            return out.map { $0.portType == .builtInSpeaker ? "iPhone speaker" : $0.portName } ?? "iPhone speaker"
        }
    }

    private struct SystemPicker: UIViewRepresentable {
        let view: AVRoutePickerView
        func makeUIView(context: Context) -> AVRoutePickerView { view }
        func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
    }
}

/// The song that plays somewhere else, with its buttons.
@available(iOS 15.0, *)
private struct PlayOnRemote: View {
    let model: PlayOnModel
    let music: PlayTargets.Holder
    @State private var dragged: Double?

    var body: some View {
        let song = music.report.song, length = song?.durationSec ?? 0
        VStack(spacing: 8) {
            VStack(spacing: 2) {
                Text(song?.title ?? "Nothing").font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(song?.artist ?? "").font(.caption).foregroundColor(.secondary).lineLimit(1)
            }
            .accessibilityElement(children: .combine)
            TimelineView(.periodic(from: Date(), by: 1)) { _ in
                let at = min(dragged ?? music.report.position(now: Date()), max(1, length))
                VStack(spacing: 2) {
                    Slider(value: Binding(get: { at }, set: { dragged = $0 }), in: 0...max(1, length)) { editing in
                        if !editing, let sec = dragged { model.press(.seek(sec)); dragged = nil }
                    }
                    .disabled(length < 1 || !can(.seek(0)))
                    .accessibilityLabel("Position")
                    .accessibilityValue("\(clock(at)) of \(clock(length))")
                    .accessibilityAdjustableAction { model.press(.seek(max(0, min(length, at + ($0 == .increment ? 10 : -10))))) }
                    HStack { Text(clock(at)); Spacer(); Text("-" + clock(max(0, length - at))) }
                        .font(.caption.monospacedDigit()).foregroundColor(.secondary).accessibilityHidden(true)
                }
            }
            HStack(spacing: 44) {
                button("Back", "backward.fill", .back)
                button(music.report.playing ? "Pause" : "Play", music.report.playing ? "pause.circle.fill" : "play.circle.fill", music.report.playing ? .pause : .play)
                    .font(.system(size: 40))
                button("Next", "forward.fill", .next)
            }
            .font(.title2)
        }
        .padding(.vertical, 4)
    }

    private func button(_ label: String, _ icon: String, _ order: PlayTargets.Order) -> some View {
        Button { model.press(order) } label: { Image(systemName: icon) }
            .buttonStyle(.borderless) // each its own button within the row
            .disabled(!can(order))
            .accessibilityLabel("\(label), \(music.name)")
    }

    private func can(_ order: PlayTargets.Order) -> Bool { !PlayTargets.remote(order, music, now: Date()).isEmpty }

    private func clock(_ sec: Double) -> String { String(format: "%d:%02d", Int(sec) / 60, Int(sec) % 60) }
}

/// For Now Playing, in the place of the AirPlay button: green while something else has the music.
@available(iOS 15.0, *)
struct PlayOnButton: View {
    let elsewhere: Bool
    @State private var open = false

    var body: some View {
        Button { open = true } label: { Image(systemName: elsewhere ? "hifispeaker.fill" : "hifispeaker").foregroundColor(elsewhere ? .green : .secondary) }
            .accessibilityLabel("Play on")
            .sheet(isPresented: $open) { PlayOnSheet().halfSheet(true) }
    }
}

// MARK: - This phone's player and page

extension NativeAudioPlugin {
    /// A button of the player's own screens: true when it was for something that plays elsewhere.
    func playOnTakes(_ order: PlayTargets.Order?) -> Bool {
        guard #available(iOS 15.0, *), Thread.isMainThread else { return false }
        return MainActor.assumeIsolated { PlayOnModel.shared.press(order) }
    }

    /// In the console, and through the web page in Sentry like the player's own lines.
    func playOnLog(_ text: String) {
        NSLog("[NativeAudio] %@", text)
        notifyListeners("diagnostic", data: ["message": text])
    }

    /// What this phone's player has, and what comes next.
    func playOnReport() -> PlayTargets.Report? {
        let n = offlineNowPlaying()
        guard let id = n.id, !id.isEmpty else { return nil }
        let song = LibrarySong(id: id, title: n.title, artist: n.artist, album: n.album, durationSec: n.duration > 0 ? n.duration : nil)
        return .init(playing: n.playing, songs: [song] + offlineUpNext().map(\.librarySong), positionSec: n.position, at: Date())
    }

    /// Go on here with this song from `sec`. The web page starts it: it hears the place, then the
    /// same `takeover` as for Play here (a second one can't come: only this asks for it).
    @available(iOS 15.0, *)
    @MainActor
    func playOnStart(_ r: PlayTargets.Report, at sec: Double) async throws {
        guard let song = r.song else { return }
        // The page takes the other device's queue from the server: it was told to when that one
        // stopped. For a speaker nobody tells it.
        for _ in 0..<(r.deviceId == nil ? 0 : 20) where offlineNowPlaying().id != song.id { try await Task.sleep(nanoseconds: 100_000_000) }
        if offlineNowPlaying().id == song.id {
            offlineSeek(sec)
            // Also when the other device has stopped by now: a plain Play can go on from this phone's old place.
            remoteDevice = remoteDevice ?? r.deviceName ?? "the other device"
            if takeOver() { return }
            remoteDevice = nil
            return offlineToggle()
        }
        // It didn't come: play it here all the same, and go to its place once it sounds.
        if let i = offlineUpNext().firstIndex(where: { $0.id == song.id }) { editQueue(.jump(to: i)) }
        else { nativePlay(r.songs.map(NativeSong.init), from: r.index) }
        for _ in 0..<50 {
            try await Task.sleep(nanoseconds: 100_000_000)
            let n = offlineNowPlaying()
            if n.id == song.id, n.playing, n.position > 0.2 { return sec > 3 ? offlineSeek(sec) : () }
        }
    }

    /// The playback socket, signed in.
    @available(iOS 15.0, *)
    @MainActor
    func playOnSocket() async -> URLRequest? {
        guard let origin = serverOrigin, var c = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return nil }
        c.scheme = c.scheme == "http" ? "ws" : "wss"
        c.path = "/ws/playback"
        let client = AIDJClient(origin: origin)
        await client.loadSignIn(from: bridge?.webView)
        return c.url.map(client.request(url:))
    }

    /// Something the web page keeps in its localStorage.
    @available(iOS 15.0, *)
    @MainActor
    func playOnPage(_ key: String) async -> String? {
        guard let web = bridge?.webView, web.url?.host == serverOrigin?.host else { return nil }
        return await withCheckedContinuation { c in
            web.evaluateJavaScript("localStorage.getItem('\(key)')") { value, _ in c.resume(returning: value as? String) }
        }
    }
}
