import SwiftUI
import UIKit

/*
 * The full-screen visualizers. Paint has its own screen (NativeVisualizerScreen.swift) and
 * is shown as it is; the scenes share the one below. The menu at the top changes between
 * them and the choice is kept.
 *
 * The phone doesn't lock itself while music plays under a visualizer.
 */

/// What the menu offers.
@available(iOS 15.0, *)
enum VizPick: String, CaseIterable, Identifiable {
    case paint, tunnel, sleeves
    static let key = "aidj.vizScene"
    var id: String { rawValue }

    var name: String {
        switch self {
        case .paint: return "Paint"
        case .tunnel: return "Tunnel"
        case .sleeves: return "Sleeves"
        }
    }

    /// Nil for Paint, which has a screen of its own.
    private var kind: VizScene.Type? {
        switch self {
        case .paint: return nil
        case .tunnel: return TunnelScene.self
        case .sleeves: return SleevesScene.self
        }
    }

    var ownColors: VizColors { (kind ?? TunnelScene.self).ownColors }
    var hasLooks: Bool { (kind ?? TunnelScene.self).hasLooks }
    func makeScene() -> VizScene { (kind ?? TunnelScene.self).init() }
}

@available(iOS 15.0, *)
struct VisualizerHost: View {
    @ObservedObject var model: NowModel
    var onClose: () -> Void
    /// Development only: drive it with a made-up beat.
    var demo = false
    @AppStorage(VizPick.key) private var picked = VizPick.paint.rawValue

    var body: some View {
        let pick = VizPick(rawValue: picked) ?? .paint
        ZStack(alignment: .top) {
            if pick == .paint {
                VisualizerScreen(model: model, onClose: onClose, demo: demo)
                VizMenu(picked: $picked) // between Paint's own two buttons
            } else {
                SceneScreen(pick: pick, model: model, picked: $picked, onClose: onClose, demo: demo).id(pick)
            }
        }
        .onAppear { stayAwake(model.playing) }
        .onChange(of: model.playing) { stayAwake($0) }
        .onDisappear { stayAwake(false) }
    }

    private func stayAwake(_ on: Bool) { UIApplication.shared.isIdleTimerDisabled = on || demo }
}

/// The visualizers, and whether the one that is open shows the lyrics.
@available(iOS 15.0, *)
struct VizMenu: View {
    @Binding var picked: String
    /// Nil where there are none to show.
    var lyrics: Binding<Bool>?

    private var name: String { (VizPick(rawValue: picked) ?? .paint).name }

    var body: some View {
        Menu {
            Picker("Visualizer", selection: $picked) {
                ForEach(VizPick.allCases) { Text($0.name).tag($0.rawValue) }
            }
            if let lyrics {
                Divider()
                Toggle(isOn: lyrics) { Label("Lyrics", systemImage: "quote.bubble") }
            }
        } label: {
            HStack(spacing: 5) {
                Text(name)
                Image(systemName: "chevron.down").font(.caption.weight(.bold))
            }
            .font(.headline)
            .foregroundColor(.primary)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Capsule().fill(.ultraThinMaterial))
        }
        .accessibilityLabel("Visualizer")
        .accessibilityValue(name)
    }
}

/// Keeps a scene and its clock between drawn frames.
@available(iOS 15.0, *)
final class SceneKeeper: ObservableObject {
    let scene: VizScene
    private var clock = VizClock()
    private var pace = VizPace()
    private var start: Date?
    private var last: (at: Date, size: CGSize, moment: VizMoment)?
    /// Low Power Mode, or too hot; looked at now and then.
    private var saving = false, lookedAt = -9.0
    private var sung: (lyrics: Lyrics, period: Double?, heard: Bool, lines: [SungLine])?
    /// When the words of these lyrics are sung, once that is known.
    var words: (lyrics: Lyrics, times: [[Double]])? { didSet { sung = nil } }

    init(_ scene: VizScene) { self.scene = scene }

    /// When a finger last held the picture: that it goes up then is no tap.
    private(set) var heldAt = Date.distantPast

    /// The moment for a picture. Asked twice for the same one it doesn't move on. `place`: how far
    /// into the song; `finger`: where one touches the screen.
    func moment(at date: Date, size: CGSize, heard: Heard, place: Double, finger: CGPoint?) -> VizMoment {
        if let l = last, l.at == date, l.size == size { return l.moment }
        let t = date.timeIntervalSince(start ?? date)
        if start == nil { start = date }
        var now = clock.moment(at: t, heard, place: place, finger: finger)
        if clock.isHeld { heldAt = Date() }
        if t - lookedAt > 2 {
            lookedAt = t
            saving = ProcessInfo.processInfo.isLowPowerModeEnabled || ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue
        }
        pace.frame(now.dt, saving: saving)
        now.detail = pace.detail
        scene.move(now, size: size)
        last = (date, size, now)
        return now
    }

    /// With how many of the screen's pixels each way to draw.
    var pixels: Double { pace.pixels }

    /// The lyrics with a time for every word, put together once, and again when the beat is known.
    func lines(_ lyrics: Lyrics?, _ beat: (period: Double, at: Double)?) -> [SungLine] {
        guard let lyrics, !lyrics.synced.isEmpty else { return [] }
        let heard = words.flatMap { $0.lyrics == lyrics ? $0.times : nil }
        if let sung, sung.lyrics == lyrics, sung.period == beat?.period, sung.heard == (heard != nil) { return sung.lines }
        let lines = lyrics.sung(beat: beat, heard: heard)
        sung = (lyrics, beat?.period, heard != nil, lines)
        return lines
    }

    var report: String {
        String(format: "%.0f pictures a second for %.0f s", pace.perSecond, pace.seconds) + (pace.pixels < 1 ? ", fewer pixels" + (saving ? " (saving)" : "") : "") + (pace.detail < 1 ? ", drawn plainer (\(Int(pace.detail * 100))%)" : "")
    }
}

/// A scene, full screen. Tap it for the buttons and for what each sound moves; they go away by
/// themselves while the music plays. Hold it and it follows the finger.
@available(iOS 15.0, *)
struct SceneScreen: View {
    let pick: VizPick
    @ObservedObject var model: NowModel
    @Binding var picked: String
    var onClose: () -> Void
    var demo = false

    @StateObject private var listener = SceneListener()
    @StateObject private var keeper: SceneKeeper
    @State private var song: VizSong
    @State private var controls = true
    /// Counts touches: each one starts the time until the buttons go.
    @State private var touched = 0
    @AppStorage("aidj.vizLyrics") private var withLyrics = true
    /// Light or dark, as set for Paint: Auto follows the phone.
    @AppStorage("aidj.vizLook") private var look = VizLook.auto.rawValue
    @State private var phoneIsDark = UIScreen.main.traitCollection.userInterfaceStyle == .dark
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Forgotten by itself when the finger goes up, or when something takes it away (a call, a swipe
    /// to another app).
    @GestureState private var finger: CGPoint?

    private var currentLook: VizLook { VizLook(rawValue: look) ?? .auto }
    private var light: Bool { pick.hasLooks && (currentLook == .light || (currentLook == .auto && !phoneIsDark)) }
    /// The song with what the scene has to know about it now.
    private var shown: VizSong {
        var s = song
        s.title = model.now.title
        s.light = light
        if withLyrics, listener.isShown { s.lines = keeper.lines(model.lyrics, listener.beat) }
        return s
    }

    init(pick: VizPick, model: NowModel, picked: Binding<String>, onClose: @escaping () -> Void, demo: Bool = false) {
        self.pick = pick
        self.model = model
        _picked = picked
        self.onClose = onClose
        self.demo = demo
        // Made once, not each time the song's position changes and this view with it.
        _keeper = StateObject(wrappedValue: SceneKeeper(pick.makeScene()))
        _song = State(initialValue: VizSong(colors: pick.ownColors))
    }

    var body: some View {
        ZStack(alignment: .top) {
            TimelineView(.animation(paused: reduceMotion)) { line in
                ZStack(alignment: .top) {
                    GeometryReader { geo in
                        let now = keeper.moment(at: line.date, size: geo.size, heard: listener.heard, place: listener.songTime, finger: finger)
                        let k = keeper.pixels
                        ZStack {
                            Canvas { ctx, _ in
                                ctx.scaleBy(x: k, y: k)
                                keeper.scene.draw(&ctx, size: geo.size, now: now, song: shown)
                            }
                            .frame(width: geo.size.width * k, height: geo.size.height * k)
                            .scaleEffect(1 / k)
                            .frame(width: geo.size.width, height: geo.size.height)
                            if controls { VizNames(names: keeper.scene.names(size: geo.size), now: now, color: song.colors.main.color, onLight: light) }
                        }
                    }
                    .ignoresSafeArea()
                    VizHeader(title: model.now.title, artist: model.now.artist, heard: header,
                              color: light ? song.colors.main.color : song.colors.main.mix(.white, 0.35).color, onLight: light, sticker: pick.hasLooks)
                        .padding(.horizontal, pick.hasLooks ? 14 : 20).padding(.top, 54)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture { if -keeper.heldAt.timeIntervalSinceNow > 0.15 { show(!controls) } }
            .simultaneousGesture(DragGesture(minimumDistance: 0, coordinateSpace: .global).updating($finger) { at, finger, _ in finger = at.location })
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(pick.name) visualizer, \(model.now.title), \(model.now.artist)")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Shows or hides the buttons")
            .accessibilityAction { show(!controls) }

            // Only faded: taken away, they would take an open menu with them.
            buttons.opacity(controls ? 1 : 0).allowsHitTesting(controls).accessibilityHidden(!controls)
        }
        .background((light ? Color.white : .black).ignoresSafeArea())
        .environment(\.colorScheme, light ? .light : .dark)
        .preferredColorScheme(light ? .light : .dark)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            phoneIsDark = UIScreen.main.traitCollection.userInterfaceStyle == .dark
        }
        .statusBar(hidden: !controls)
        .modifier(NoHomeBar(hidden: !controls))
        .task(id: touched) { await hideLater() }
        .task(id: coverKey) { await dress() }
        .task(id: withLyrics && model.lyrics?.synced.isEmpty == false ? model.now.id : nil) { await hearWords() }
        .onChange(of: model.playing) { _ in show(true) }
        .onChange(of: hint) { if $0 != nil { show(true) } }
        .onAppear { if demo { startDemo() } else { listener.attach() } }
        .onDisappear {
            let player = NativeAudioPlugin.shared
            player?.note("scene \(pick.rawValue): \(keeper.report), listened to \(listener.source), \(player?.tapReport() ?? "")")
            listener.detach()
        }
    }

    /// The song's own tempo until the beat is found.
    private var header: Heard {
        var h = listener.heard
        if h.bpm == nil, let d = model.details, d.id == model.now.id { h.bpm = d.bpm }
        return h
    }

    private var buttons: some View {
        VStack(spacing: 10) {
            ZStack {
                HStack {
                    Button(action: onClose) {
                        Image(systemName: "xmark").font(.headline).padding(10).background(Circle().fill(.ultraThinMaterial))
                    }
                    .accessibilityLabel("Close visualizer")
                    Spacer()
                    if pick.hasLooks {
                        Button { look = currentLook.next.rawValue; show(true) } label: {
                            Image(systemName: currentLook.icon).font(.headline).padding(10).background(Circle().fill(.ultraThinMaterial))
                        }
                        .accessibilityLabel("Look: \(currentLook.label)")
                        .accessibilityHint("Switches between Auto, Light and Dark")
                    }
                }
                VizMenu(picked: $picked, lyrics: model.lyrics?.synced.isEmpty == false ? $withLyrics : nil)
            }
            .padding(.horizontal)
            Spacer()
            if let hint {
                Text(hint)
                    .font(.footnote).multilineTextAlignment(.center)
                    .padding(.horizontal, 14).padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: 12).fill(.ultraThinMaterial))
                    .padding(.horizontal, 24)
            }
            HStack(spacing: 34) {
                Button { press { model.player?.offlinePrevious() } } label: { Image(systemName: "backward.fill").font(.title2) }
                    .accessibilityLabel("Back")
                Button { press { model.player?.offlineToggle() } } label: {
                    Image(systemName: model.playing ? "pause.fill" : "play.fill").font(.title).frame(width: 30)
                }
                .accessibilityLabel(model.playing ? "Pause" : "Play")
                Button { press { model.player?.offlineNext() } } label: { Image(systemName: "forward.fill").font(.title2) }
                    .accessibilityLabel("Next")
            }
            .padding(.horizontal, 26).padding(.vertical, 14)
            .background(Capsule().fill(.ultraThinMaterial))
            .padding(.bottom, 8)
        }
        .foregroundColor(.primary)
    }

    /// Why the scene holds still.
    private var hint: String? {
        if model.now.following, let device = model.now.playingOn { return "Playing on \(device). A scene only hears this iPhone." }
        return listener.deaf ? "The scene can't hear this song: it plays on a speaker and isn't stored on this iPhone yet." : nil
    }

    private func press(_ action: () -> Void) {
        action()
        model.tick()
        show(true)
    }

    private func show(_ on: Bool) {
        withAnimation(.easeOut(duration: 0.2)) { controls = on }
        touched += 1
    }

    /// Not while it's paused, when there is something to read, or with VoiceOver, which couldn't
    /// find the buttons again.
    private func hideLater() async {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        guard !Task.isCancelled, controls, model.playing || demo, hint == nil, !UIAccessibility.isVoiceOverRunning else { return }
        withAnimation(.easeIn(duration: 0.5)) { controls = false }
    }

    // MARK: The lyrics' words

    /// Listens to the voice of the song for when each word is sung: once, then it is kept.
    private func hearWords() async {
        guard withLyrics, let id = model.now.id, let lyrics = model.lyrics, !lyrics.synced.isEmpty else { return }
        if let times = LyricsStore.words(id, for: lyrics) {
            keeper.words = (lyrics, times)
            return
        }
        // The song may still be on its way to the phone. In the background nobody sees the words, and
        // it is half a minute of work for every song: that waits until the app is back.
        var file: URL?
        while file == nil, !Task.isCancelled {
            if UIApplication.shared.applicationState != .background { file = NativeAudioPlugin.shared?.storedFile(id) }
            if file == nil { try? await Task.sleep(nanoseconds: 1_000_000_000) }
        }
        guard let file, !Task.isCancelled else { return }
        let began = Date()
        // First what plays right now: that takes a few seconds, the whole song up to half a minute. While
        // two songs blend, the one that is heard is still the old one: this one is at its beginning.
        let near = listener.isShown ? max(0, listener.songTime - 2) : 0, part = 40.0
        let soon = Task.detached(priority: .userInitiated) { () -> [[Double]]? in
            guard let voice = SongVoice.of(file, from: near, seconds: part, isCancelled: { Task.isCancelled }) else { return nil }
            return WordTimes(voice: voice.samples, sampleRate: voice.sampleRate).match(lyrics.toHear, from: near, seconds: part)
        }
        let few = await withTaskCancellationHandler { await soon.value } onCancel: { soon.cancel() }
        guard !Task.isCancelled else { return }
        if let few { keeper.words = (lyrics, few) }
        let first = Date().timeIntervalSince(began)
        let work = Task.detached(priority: .utility) { () -> [[Double]]? in
            guard let voice = SongVoice.of(file, isCancelled: { Task.isCancelled }) else { return nil }
            return WordTimes(voice: voice.samples, sampleRate: voice.sampleRate).match(lyrics.toHear)
        }
        let times = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
        guard !Task.isCancelled else { return }
        NativeAudioPlugin.shared?.note(times == nil ? "scene words: this phone can't separate the voice" : String(format: "scene words: from %.0f s on after %.1f s, all in %.1f s", near, first, Date().timeIntervalSince(began)))
        guard let times else { return }
        LyricsStore.save(words: times, id, for: lyrics)
        keeper.words = (lyrics, times)
    }

    // MARK: The song's colours

    private var coverKey: String { "\(model.now.id ?? "")|\(model.now.art?.path ?? "")|\(model.now.image == nil ? 0 : 1)" }

    /// Colours and cover of the playing song; the scene's own colours for one without any.
    private func dress() async {
        let own = pick.ownColors
        let file = model.now.art, image = model.now.image
        // A new song's cover comes a moment after the song: keep the colours until then.
        if file == nil, image == nil {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
        }
        let new = await Task.detached(priority: .userInitiated) { () -> VizSong in
            guard let cover = (file.flatMap { UIImage(contentsOfFile: $0.path) } ?? image)?.cgImage else { return VizSong(colors: own) }
            let side = 32
            var pixels = [UInt8](repeating: 0, count: side * side * 4)
            pixels.withUnsafeMutableBytes { bytes in
                let small = CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
                small?.interpolationQuality = .medium
                small?.draw(cover, in: CGRect(x: 0, y: 0, width: side, height: side))
            }
            var colors = own
            if let c = CoverColors.pick(rgba: pixels) {
                colors.main = .init(c.main[0], c.main[1], c.main[2])
                colors.other = c.other.map { .init($0[0], $0[1], $0[2]) } ?? VizColors.opposite(colors.main)
            }
            return VizSong(colors: colors, cover: Image(decorative: cover, scale: 1))
        }.value
        guard !Task.isCancelled else { return }
        withAnimation(.easeInOut(duration: 0.6)) { song = new }
    }

    private func startDemo() {
        #if DEBUG
        listener.attachDemo()
        #endif
    }
}

/// The bar at the bottom edge goes away with the buttons (iOS 16 and later).
@available(iOS 15.0, *)
private struct NoHomeBar: ViewModifier {
    let hidden: Bool

    func body(content: Content) -> some View {
        if #available(iOS 16.0, *) { content.persistentSystemOverlays(hidden ? .hidden : .automatic) } else { content }
    }
}
