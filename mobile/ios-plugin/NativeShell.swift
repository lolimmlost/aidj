import UIKit
import SwiftUI
import AVKit

/**
 * N1, the native app shell: native tabs, with the web app as one of them, so
 * screens move to SwiftUI one at a time and nothing is lost meanwhile.
 *
 * MainViewController (the Capacitor web view, written by mobile/build-ios.sh)
 * calls NativeShell.install(web:) once it is on screen; that makes a tab bar
 * the window's root with the web view as its "AIDJ" tab.
 *
 * Tabs: Library (N2-lite) · On this iPhone (stored songs, works offline) ·
 * AIDJ (the web app). One NowModel feeds the now-playing bar on every native tab.
 *
 * Playing from a native tab makes native's queue the real one; the web app is
 * told (`queueReplaced`) and follows (see NativeAudioPlugin.nativePlay).
 */
enum NativeShell {
    private static weak var root: UIViewController?

    /// The tab bar, once installed.
    @available(iOS 15.0, *)
    static var tabs: RootTabController? { root as? RootTabController }

    static func install(web: UIViewController) {
        guard root == nil, #available(iOS 15.0, *), let window = web.view.window else { return }
        // The web view must leave the window before a tab bar can hold it: adding the
        // window's root as a child crashes (SIGSEGV). So the tab bar goes in first.
        let tabs = RootTabController(web: web)
        window.rootViewController = tabs
        tabs.attachWeb()
        root = tabs
    }
}

@available(iOS 15.0, *)
final class RootTabController: UITabBarController {
    enum Tab: Int { case library = 0, device = 1, web = 2 }
    /// The tab order changed when Library arrived: a new key, so old saved indexes don't mislead.
    private static let tabKey = "aidj.tab.v2"

    let web: UIViewController
    let nowModel: NowModel
    let deviceModel: OfflineModel
    let libraryModel: LibraryModel

    init(web: UIViewController) {
        self.web = web
        nowModel = NowModel(player: NativeAudioPlugin.shared)
        deviceModel = OfflineModel(now: nowModel,
                                   load: { NativeAudioPlugin.shared?.storedSongs() ?? [] },
                                   totals: { NativeAudioPlugin.shared?.storedTotals() ?? TrackStore.Totals() })
        libraryModel = LibraryModel(now: nowModel, player: NativeAudioPlugin.shared)
        super.init(nibName: nil, bundle: nil)
        deviceModel.player = NativeAudioPlugin.shared
        let library = UIHostingController(rootView: LibraryView(model: libraryModel))
        library.tabBarItem = UITabBarItem(title: "Library", image: UIImage(systemName: "music.note.list"), tag: 0)
        let device = UIHostingController(rootView: OfflineView(model: deviceModel))
        device.tabBarItem = UITabBarItem(title: "On this iPhone", image: UIImage(systemName: "arrow.down.circle"), tag: 1)
        web.tabBarItem = UITabBarItem(title: "AIDJ", image: UIImage(systemName: "globe"), tag: 2)
        viewControllers = [library, device]
        delegate = self
        nowModel.presenter = { [weak self] in self?.presentNowPlaying() }
        nowModel.opener = { [weak self] in self?.presentPage($0) }
    }

    /// An artist, album, playlist picker or settings as a sheet over whatever is
    /// showing (Now Playing included).
    private func presentPage(_ page: LibraryPage) {
        var top: UIViewController = self
        while let p = top.presentedViewController { top = p }
        let host = UIHostingController(rootView: PageSheet(page: page, model: libraryModel))
        host.rootView.close = { [weak host] in host?.dismiss(animated: true) }
        top.present(host, animated: true)
    }

    #if DEBUG
    /// Development only: launch with -vizDemo to open the visualizer on a made-up beat
    /// (-aidj.vizScene paint|tunnel|sleeves picks it, -aidj.vizLook dark|light|auto Paint's
    /// look), for simulator screenshots.
    /// -waveDemo opens Now Playing with a made-up song, queue and beat; add -aidj.wave.on 1
    /// for the bass wave and -demoPanel upNext | wave to open one of its panels.
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-waveDemo"), presentedViewController == nil {
            present(UIHostingController(rootView: NowPlayingSheet(model: .demo, demo: true)), animated: false)
            return
        }
        guard args.contains("-vizDemo"), presentedViewController == nil else { return }
        let host = UIHostingController(rootView: VisualizerHost(model: .demo, onClose: {}, demo: true))
        host.modalPresentationStyle = .fullScreen
        present(host, animated: false)
    }
    #endif

    /// One Now Playing sheet for every tab (each tab's bar asks the model, the model asks here).
    private func presentNowPlaying() {
        guard presentedViewController == nil else { return }
        let sheet = NowPlayingHost(rootView: NowPlayingSheet(model: nowModel))
        sheet.onClose = { [weak self] in self?.nowModel.showNow = false }
        present(sheet, animated: true)
    }

    /// The web tab gets an opaque bar, so the web app (and its own player bar) ends above it.
    /// Native tabs get the standard see-through bar: their content, and the now-playing bar,
    /// run down to it without a gap.
    private func applyBarStyle() {
        let a = UITabBarAppearance()
        if selectedIndex == Tab.web.rawValue { a.configureWithOpaqueBackground() } else { a.configureWithDefaultBackground() }
        tabBar.standardAppearance = a
        tabBar.scrollEdgeAppearance = a
        tabBar.isTranslucent = selectedIndex != Tab.web.rawValue
    }

    @MainActor required dynamic init?(coder: NSCoder) { fatalError("not used") }

    /// Adds the web app as a tab, once it is no longer the window's root.
    func attachWeb() {
        guard let natives = viewControllers, !natives.contains(web) else { return }
        viewControllers = natives + [web]
        selectedIndex = UserDefaults.standard.object(forKey: Self.tabKey) as? Int ?? Tab.web.rawValue
        applyBarStyle()
    }

    /// The tab that was open when the songs on the phone came up by themselves.
    private var cameFrom: Tab?
    private let touch = Touch()

    /// `byItself`: because the page couldn't be loaded, and not because somebody asked for them.
    func showSongsOnPhone(byItself: Bool) {
        let from = Tab(rawValue: selectedIndex)
        show(.device, remember: false)
        guard byItself, from != .device else { return }
        cameFrom = from
        if touch.view == nil { viewControllers?[Tab.device.rawValue].view.addGestureRecognizer(touch) }
    }

    /// Back to that tab, unless there is a finger on this one.
    private func goBack() {
        guard let tab = cameFrom else { return }
        cameFrom = nil
        if Date().timeIntervalSince(touch.at) > 30, deviceModel.query.isEmpty { show(tab, remember: false) }
    }

    /// The server can be reached again: load what couldn't be.
    func serverIsBack(after sec: TimeInterval) {
        libraryModel.loadIfNeeded()
        nowModel.loadMissing()
        PlayOnModel.shared.lookAgain()
        if cameFrom != .web { goBack() } // that one has nothing to show yet
        if sec >= 10 { nowModel.flash("Back online", seconds: 3) } // not each time the signal drops
    }

    /// The AIDJ page runs.
    func pageIsThere() {
        PlayOnModel.shared.lookAgain() // it knows who this phone is
        goBack()
    }

    /// `remember`: open on this tab next launch (not for the automatic switch when offline).
    func show(_ tab: Tab, remember: Bool = true) {
        cameFrom = nil
        selectedIndex = tab.rawValue
        if remember { UserDefaults.standard.set(tab.rawValue, forKey: Self.tabKey) }
        applyBarStyle()
        if tab == .device { deviceModel.reload() }
    }
}

@available(iOS 15.0, *)
extension RootTabController: UITabBarControllerDelegate {
    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        UserDefaults.standard.set(selectedIndex, forKey: Self.tabKey)
        cameFrom = nil
        applyBarStyle()
        if selectedIndex == Tab.device.rawValue { deviceModel.reload() }
    }
}

#if DEBUG
@available(iOS 15.0, *)
extension NowModel {
    /// A made-up song and queue for simulator screenshots (-waveDemo).
    static let demo: NowModel = {
        let m = NowModel(player: nil)
        m.now.id = "demo"
        m.now.title = "Song title"
        m.now.artist = "Artist"
        m.now.album = "Album"
        m.now.playing = true
        m.now.position = 84
        m.now.duration = 211
        m.now.playingFrom = "Liked songs"
        m.now.undo = "removing “Song 9”"
        m.now.upNextTotal = 351
        m.now.image = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 600)).image { c in
            for (i, color) in [UIColor.systemOrange, .systemTeal, .systemPink, .systemIndigo].enumerated() {
                color.setFill()
                c.fill(CGRect(x: i % 2 * 300, y: i / 2 * 300, width: 300, height: 300))
            }
        }
        let from: [String?] = ["next", "queue", "drip", "ai", nil, nil, nil, nil]
        m.upNext = from.enumerated().map { QueuedSong(id: "\($0.offset)", title: "Song \($0.offset + 2)", artist: "Artist", source: $0.element) }
        return m
    }()
}
#endif

// MARK: - Now Playing (native sheet)

@available(iOS 15.0, *)
final class NowPlayingHost: UIHostingController<NowPlayingSheet> {
    var onClose: (() -> Void)?

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil { onClose?() }
    }
}

@available(iOS 15.0, *)
struct NowPlayingSheet: View {
    @ObservedObject var model: NowModel
    /// Development only: the bass wave on a made-up beat.
    var demo = false
    @State private var scrubbing: Double?
    /// What opens over Now Playing: the queue, full lyrics or the song's details.
    @State private var panel: Panel?
    enum Panel: String, Identifiable { case upNext, lyrics, info, wave; var id: String { rawValue } }
    @State private var showViz = false
    /// The cover as a spinning record with the bass wave around it (⋯ menu).
    @AppStorage(WaveSettings.onKey) private var waveOn = false

    var body: some View {
        GeometryReader { geo in
            // The cover takes what's left once everything else fits.
            let cover = max(140, min(geo.size.width - 64, geo.size.height - 520))
            VStack(spacing: 12) {
                Capsule().fill(Color.secondary.opacity(0.4)).frame(width: 40, height: 5).padding(.top, 8)
                if let device = model.now.playingOn {
                    // Another device is the player: say so, with its song, and offer to take over.
                    HStack(spacing: 10) {
                        Image(systemName: "hifispeaker.fill").foregroundColor(.green)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("\(model.playing ? "Playing" : "Paused") on \(device)").font(.subheadline.weight(.semibold))
                            if let song = model.now.playingOnSong {
                                Text(song).font(.caption).foregroundColor(.secondary).lineLimit(1)
                            }
                        }
                        Spacer(minLength: 0)
                        Button("Play here") { PlayOnModel.shared.play(on: .phone) }
                            .buttonStyle(.borderedProminent).controlSize(.small)
                    }
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 12).fill(Color.green.opacity(0.12)))
                    .padding(.horizontal)
                } else if let from = model.now.playingFrom {
                    Text("Playing from \(from)").font(.caption).foregroundColor(.secondary).lineLimit(1)
                        .padding(.horizontal)
                }
                Spacer(minLength: 0)
                coverWithTouches(cover)
                lyricsPeek
                titleBlock(center: true)
                scrubber
                controls
                Spacer(minLength: 0)
                upNextStrip
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .overlay(alignment: .top) { if panel == nil { FlashBubble(model: model) } }
        #if DEBUG
        .onAppear { // -demoPanel upNext | wave | info, -demoFlash "text"
            guard demo else { return }
            panel = UserDefaults.standard.string(forKey: "demoPanel").flatMap(Panel.init(rawValue:))
            if let text = UserDefaults.standard.string(forKey: "demoFlash") { model.flash(text, seconds: 60) }
        }
        #endif
        .sheet(item: $panel) { p in
            if p == .wave { panelView(p).tunerSheet() } else { panelView(p).halfSheet(p == .upNext) }
        }
        .fullScreenCover(isPresented: $showViz) {
            VisualizerHost(model: model) { showViz = false }
        }
    }

    /// Tap for the full-screen visualizer, touch and hold to like, swipe sideways to skip.
    /// Not a double tap to like: every single tap would have to wait for a second one.
    private func coverWithTouches(_ size: CGFloat) -> some View {
        coverArt(size)
            .overlay(CoverTouches(tap: { openVisualizer() }, hold: { likeSong() }, swipe: { skip(next: $0) }))
            // One button for VoiceOver, with the other touches as its actions.
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel("Open visualizer")
            .accessibilityAction { openVisualizer() }
            .accessibilityAction(named: Text(model.now.liked == true ? "Unlike" : "Like")) { likeSong() }
            .accessibilityAction(named: Text("Next")) { skip(next: true) }
            .accessibilityAction(named: Text("Back")) { skip(next: false) }
    }

    // None of them while a panel is open: the tuning sheet leaves the cover in reach.

    private func openVisualizer() {
        if panel == nil { showViz = true }
    }

    private func likeSong() {
        guard panel == nil, model.now.id != nil else { return }
        model.toggleLike()
        model.flash(model.now.liked == true ? "Liked" : "Unliked")
    }

    /// As the Next and Back buttons.
    private func skip(next: Bool) {
        guard panel == nil else { return }
        if next { model.player?.offlineNext() } else { model.player?.offlinePrevious() }
        model.tick() // the new song at once: waiting for it invites a second swipe
    }

    @ViewBuilder private func coverArt(_ size: CGFloat) -> some View {
        if waveOn {
            WaveRecord(art: model.now.art, image: model.now.image, playing: model.playing,
                       bpm: model.details?.id == model.now.id ? model.details?.bpm : nil, size: size, demo: demo)
        } else {
            NowArt(url: model.now.art, image: model.now.image, size: size)
        }
    }

    private var controls: some View {
        VStack(spacing: 14) {
            HStack(spacing: 40) {
                Button { model.toggleLike() } label: {
                    Image(systemName: model.now.liked == true ? "heart.fill" : "heart").font(.title2)
                        .foregroundColor(model.now.liked == true ? .pink : .primary)
                }
                .accessibilityLabel(model.now.liked == true ? "Unlike" : "Like")
                Button { model.player?.offlinePrevious() } label: { Image(systemName: "backward.fill").font(.title) }
                    .accessibilityLabel("Back")
                Button { model.player?.offlineToggle() } label: {
                    Image(systemName: model.playing ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 60))
                }
                .accessibilityLabel(model.playing ? "Pause" : "Play")
                Button { model.player?.offlineNext() } label: { Image(systemName: "forward.fill").font(.title) }
                    .accessibilityLabel("Next")
                moreMenu
            }
            HStack(spacing: 30) {
                Button { model.toggleShuffle() } label: {
                    Image(systemName: "shuffle").foregroundColor(model.now.shuffle ? .accentColor : .secondary)
                }
                .accessibilityLabel(model.now.shuffle ? "Shuffle on" : "Shuffle off")
                Button { model.cycleRepeat() } label: {
                    Image(systemName: model.now.repeatMode == "one" ? "repeat.1" : "repeat")
                        .foregroundColor(model.now.repeatMode == "off" ? .secondary : .accentColor)
                }
                .accessibilityLabel("Repeat \(model.now.repeatMode)")
                sleepMenu
                PlayOnButton(elsewhere: model.now.playingOn != nil)
                Button { panel = .upNext } label: { Image(systemName: "list.bullet").foregroundColor(.secondary) }
                    .accessibilityLabel("Up next")
            }
            .font(.title3)
            if let sleep = model.now.sleep {
                Text(sleep.label(now: Date())).font(.caption).foregroundColor(.secondary)
            }
        }
    }

    /// The line being sung and the next, as the web player's LyricsPeek: synced
    /// lyrics only, and nothing at all otherwise so the layout stays put. Tap for all.
    @ViewBuilder private var lyricsPeek: some View {
        if model.lyricsState == .loaded, let l = model.lyrics, !l.synced.isEmpty {
            let i = l.lineIndex(at: model.position)
            let now = i.map { l.synced[$0].text } ?? ""
            let next = l.synced.indices.contains((i ?? -1) + 1) ? l.synced[(i ?? -1) + 1].text : ""
            Button { panel = .lyrics } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(now.isEmpty ? "♪" : now).font(.headline).lineLimit(1)
                    Text(next.isEmpty ? " " : next).font(.subheadline).foregroundColor(.secondary).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 24)
            .accessibilityLabel("Open lyrics")
        }
    }

    /// Always names the next song; tap it or swipe it up for the whole queue.
    private var upNextStrip: some View {
        Button { panel = .upNext } label: {
            HStack(spacing: 10) {
                if let t = model.upNext.first {
                    RoundedRectangle(cornerRadius: 2).fill(t.origin?.color ?? Color.secondary.opacity(0.25)).frame(width: 4, height: 32)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Up next").font(.caption2).foregroundColor(.secondary)
                        Text("\(t.title) · \(t.artist)").font(.subheadline).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if model.upNext.count > 1 {
                        Text("+\(max(model.now.upNextTotal, model.upNext.count) - 1)").font(.caption.monospacedDigit()).foregroundColor(.secondary)
                    }
                } else {
                    Text(model.keepPlaying ? "Up next is empty: the AI DJ adds songs soon" : "Nothing up next")
                        .font(.subheadline).foregroundColor(.secondary)
                    Spacer(minLength: 0)
                }
                Image(systemName: "chevron.up").font(.caption).foregroundColor(.secondary)
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(RoundedRectangle(cornerRadius: 12).fill(Color.secondary.opacity(0.12)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { if $0.translation.height < -20 { panel = .upNext } })
        .padding(.horizontal, 16).padding(.bottom, 8)
        .accessibilityLabel("Up next")
    }

    @ViewBuilder private func panelView(_ p: Panel) -> some View {
        VStack(spacing: 10) {
            HStack {
                Text(title(of: p)).font(.headline).lineLimit(1)
                Spacer()
                Button("Done") { panel = nil }
            }
            .padding(.horizontal).padding(.top, 14)
            switch p {
            case .upNext: upNext
            case .lyrics: LyricsPane(model: model)
            case .info: info
            case .wave: WaveTuner()
            }
        }
        .overlay(alignment: .bottom) { FlashBubble(model: model).padding(.bottom, 12) }
    }

    private func title(of p: Panel) -> String {
        switch p {
        case .upNext: return "Up next"
        case .lyrics: return model.now.title
        case .info: return "Song info"
        case .wave: return "Tune the bass wave"
        }
    }

    private var sleepMenu: some View {
        Menu {
            if model.now.sleep != nil { Button("Turn off") { model.setSleep(minutes: nil) } }
            Button("End of this song") { model.setSleep(minutes: 0) }
            ForEach([5, 10, 15, 30, 45, 60, 90], id: \.self) { m in Button("\(m) minutes") { model.setSleep(minutes: m) } }
        } label: {
            Image(systemName: "moon.zzz").foregroundColor(model.now.sleep == nil ? .secondary : .accentColor)
        }
        .accessibilityLabel("Sleep timer")
    }

    /// Everything else for the playing song.
    private var moreMenu: some View {
        Menu {
            if let song = model.nowSong {
                Button { model.open(.addToPlaylist([song])) } label: { Label("Add to playlist…", systemImage: "text.badge.plus") }
                Button { model.openAlbum() } label: { Label("Go to album", systemImage: "square.stack") }
                Button { model.openArtist() } label: { Label("Go to artist", systemImage: "music.mic") }
                Button { model.startRadio(kind: "song", id: song.id, name: song.title) } label: {
                    Label("Start radio", systemImage: "dot.radiowaves.left.and.right")
                }
                Button { model.moreLikeThis() } label: { Label("More like this", systemImage: "wand.and.stars") }
                Button { panel = .info } label: { Label("Song info", systemImage: "info.circle") }
                Button { panel = .lyrics } label: { Label("Lyrics", systemImage: "quote.bubble") }
                Button { showViz = true } label: { Label("Visualizer", systemImage: "waveform") }
                Toggle(isOn: $waveOn) { Label("Bass wave", systemImage: "record.circle") }
                if waveOn {
                    Button { panel = .wave } label: { Label("Tune the bass wave…", systemImage: "slider.horizontal.3") }
                }
                if model.player?.isStored(song.id) != true { // as a song's long-press menu
                    Button { model.download([song]) } label: { Label("Download", systemImage: "arrow.down.circle") }
                }
                Button(role: .destructive) { model.dislike(song) } label: { Label("Not for me", systemImage: "hand.thumbsdown") }
            }
        } label: {
            Image(systemName: "ellipsis.circle").font(.title2)
        }
        .frame(width: 24, height: 24)
        .accessibilityLabel("More")
    }

    private func titleBlock(center: Bool) -> some View {
        VStack(alignment: center ? .center : .leading, spacing: 4) {
            // The song opens its album, the artist their page.
            Button { model.openAlbum() } label: {
                Text(model.now.title).font(center ? .title3.bold() : .headline).lineLimit(2)
                    .multilineTextAlignment(center ? .center : .leading)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the album")
            HStack(spacing: 0) {
                Button { model.openArtist() } label: { Text(model.now.artist).lineLimit(1) }
                    .buttonStyle(.plain).foregroundColor(.accentColor)
                if let album = model.now.album, !album.isEmpty {
                    Text(" · ").foregroundColor(.secondary)
                    Button { model.openAlbum() } label: { Text(album).lineLimit(1) }
                        .buttonStyle(.plain).foregroundColor(.secondary)
                }
                if let y = model.details?.year { Text(" · \(String(y))").foregroundColor(.secondary).lineLimit(1) }
            }
            .font(center ? .body : .subheadline)
        }
        .padding(.horizontal, center ? 16 : 0)
    }

    /// Where the finger holds the scrubber, else where the song is.
    private var shownAt: Double { scrubbing ?? model.position }

    private var scrubber: some View {
        VStack(spacing: 2) {
            Slider(value: Binding(get: { shownAt }, set: { scrubbing = $0 }),
                   in: 0...max(1, model.duration),
                   onEditingChanged: { editing in
                       if !editing, let s = scrubbing {
                           model.seek(s)
                           scrubbing = nil
                       }
                   })
            HStack {
                Text(clock(shownAt))
                Spacer()
                Text("-" + clock(max(0, model.duration - shownAt)))
            }
            .font(.caption.monospacedDigit()).foregroundColor(.secondary)
            // What is actually playing: the stored file's real rate, or the server's file while streaming.
            if let q = model.now.quality ?? model.details.flatMap({ d in d.id == model.now.id ? d.format.map { "\($0) · streaming" } : nil }) {
                Text(q).font(.caption2.monospacedDigit()).foregroundColor(.secondary)
            }
        }
        .padding(.horizontal, 24)
    }

    @State private var editingQueue = false

    /// Undo and redo appear once there is an edit to take back.
    @ViewBuilder private var undoButtons: some View {
        if model.now.undo != nil || model.now.redo != nil {
            Button { model.edit(.undo) } label: { Image(systemName: "arrow.uturn.backward") }
                .disabled(model.now.undo == nil)
                .accessibilityLabel(model.now.undo.map { "Undo \($0)" } ?? "Undo")
            Button { model.edit(.redo) } label: { Image(systemName: "arrow.uturn.forward") }
                .disabled(model.now.redo == nil)
                .accessibilityLabel(model.now.redo.map { "Redo \($0)" } ?? "Redo")
        }
    }

    /// Everything that is about the whole queue.
    private var queueMenu: some View {
        Menu {
            Button { model.saveQueue() } label: { Label("Save queue as playlist…", systemImage: "text.badge.plus") }
            if model.now.id != nil {
                Button { model.moreLikeThis() } label: { Label("More like \(model.now.title)", systemImage: "wand.and.stars") }
            }
            if !model.upNext.isEmpty {
                Button(role: .destructive) { model.edit(.clear) } label: { Label("Clear Up next", systemImage: "trash") }
            }
        } label: {
            Image(systemName: "ellipsis.circle").font(.body)
        }
        .accessibilityLabel("Queue options")
    }

    /// Tap a song to play it now, swipe left to remove it or right to add it to a playlist,
    /// Edit to drag into a new order.
    private var upNext: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                Text(model.upNext.isEmpty ? "Nothing queued" : "\(max(model.now.upNextTotal, model.upNext.count)) songs")
                    .font(.caption).foregroundColor(.secondary).lineLimit(1)
                Spacer(minLength: 0)
                Toggle(isOn: Binding(get: { model.keepPlaying }, set: { model.keepPlaying = $0 })) {
                    Label("AI DJ", systemImage: "sparkles")
                }
                .toggleStyle(.button)
                undoButtons
                if !model.upNext.isEmpty {
                    Button(editingQueue ? "Done" : "Edit") { editingQueue.toggle() }
                }
                queueMenu
            }
            .font(.subheadline)
            .padding(.horizontal)
            List {
                ForEach(Array(model.upNext.enumerated()), id: \.offset) { i, t in
                    Button { model.edit(.jump(to: i)) } label: {
                        HStack(spacing: 10) {
                            // Where it came from: a coloured edge, and its name under the title.
                            RoundedRectangle(cornerRadius: 2)
                                .fill(t.origin?.color ?? Color.secondary.opacity(0.25))
                                .frame(width: 4)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(t.title).lineLimit(1)
                                HStack(spacing: 6) {
                                    if let o = t.origin {
                                        Text(o.label).font(.caption2.weight(.semibold)).foregroundColor(o.color)
                                    }
                                    // Tap the artist for their page; the rest of the row plays the song.
                                    Text(t.artist).font(.caption).foregroundColor(.secondary).lineLimit(1)
                                        .highPriorityGesture(TapGesture().onEnded { model.goTo(artist: true, song: t.librarySong) })
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        Button { model.edit(.jump(to: i)) } label: { Label("Play now", systemImage: "play") }
                        Button { model.open(.addToPlaylist([t.librarySong])) } label: { Label("Add to playlist…", systemImage: "text.badge.plus") }
                        Button { model.goTo(artist: false, song: t.librarySong) } label: { Label("Go to album", systemImage: "square.stack") }
                        Button { model.goTo(artist: true, song: t.librarySong) } label: { Label("Go to artist", systemImage: "music.mic") }
                        Button(role: .destructive) { model.edit(.remove(at: i)) } label: { Label("Remove from Up next", systemImage: "minus.circle") }
                    }
                    .swipeActions(edge: .leading) {
                        Button { model.open(.addToPlaylist([t.librarySong])) } label: { Label("Add to playlist", systemImage: "text.badge.plus") }
                            .tint(.indigo)
                    }
                    // With swipe actions of its own, a row no longer gets the list's Delete.
                    .swipeActions(edge: .trailing) {
                        Button(role: .destructive) { model.edit(.remove(at: i)) } label: { Label("Remove", systemImage: "trash") }
                    }
                }
                .onDelete { idx in idx.sorted(by: >).forEach { model.edit(.remove(at: $0)) } }
                .onMove { from, to in
                    guard let f = from.first else { return }
                    // List gives the slot before which it lands; the queue wants the final index.
                    model.edit(.move(from: f, to: to > f ? to - 1 : to))
                }
                if model.now.upNextTotal > model.upNext.count {
                    Text("Showing the next \(model.upNext.count). \(model.now.upNextTotal - model.upNext.count) more follow.")
                        .font(.caption).foregroundColor(.secondary)
                }
            }
            .listStyle(.plain)
            .environment(\.editMode, .constant(editingQueue ? .active : .inactive))
        }
    }

    private var info: some View {
        let d = model.details
        let rows: [(String, String?)] = [
            ("Title", model.now.title),
            ("Artist", d?.artist ?? model.now.artist),
            ("Album", d?.album ?? model.now.album),
            ("Year", d?.year.map(String.init)),
            ("Genre", d?.genre),
            ("Track", d?.track.map(String.init)),
            ("Length", model.duration > 0 ? clock(model.duration) : nil),
            ("Format", d?.format),
            ("Plays", d?.playCount.map(String.init)),
            ("On this iPhone", model.player?.isStored(model.now.id ?? "") == true ? "Yes" : "No"),
        ]
        return List {
            ForEach(rows.filter { !($0.1 ?? "").isEmpty }, id: \.0) { row in
                let link = row.0 == "Artist" || row.0 == "Album"
                HStack(alignment: .top) {
                    Text(row.0).foregroundColor(.secondary)
                    Spacer()
                    Text(row.1 ?? "").multilineTextAlignment(.trailing)
                        .foregroundColor(link ? .accentColor : .primary)
                    if link { Image(systemName: "chevron.right").font(.caption).foregroundColor(.secondary) }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                    if row.0 == "Artist" { model.openArtist() } else if row.0 == "Album" { model.openAlbum() }
                }
                .textSelection(.enabled)
            }
            if d == nil { Text("More details appear when the server can be reached.").font(.caption).foregroundColor(.secondary) }
        }
        .listStyle(.plain)
    }

    private func clock(_ s: Double) -> String {
        guard s.isFinite else { return "0:00" }
        return String(format: "%d:%02d", Int(s) / 60, Int(s) % 60)
    }
}

/// Lyrics: synced ones follow the song (tap a line to jump there); plain ones scroll.
@available(iOS 15.0, *)
struct LyricsPane: View {
    @ObservedObject var model: NowModel

    var body: some View {
        switch model.lyricsState {
        case .loading, .none:
            VStack { Spacer(); ProgressView(); Spacer() }
        case .offline:
            message("Lyrics load when the server can be reached. Songs heard online keep theirs for offline.")
        case .missing:
            message("No lyrics found for this song.")
        case .loaded:
            if let l = model.lyrics {
                if l.instrumental && l.synced.isEmpty && l.plain == nil {
                    message("Instrumental")
                } else if !l.synced.isEmpty {
                    synced(l)
                } else {
                    ScrollView { Text(l.plain ?? "").font(.title3).padding().frame(maxWidth: .infinity, alignment: .leading) }
                }
            }
        }
    }

    private func synced(_ l: Lyrics) -> some View {
        let current = l.lineIndex(at: model.position)
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(Array(l.synced.enumerated()), id: \.offset) { i, line in
                        Text(line.text)
                            .font(.title3.weight(i == current ? .bold : .regular))
                            .foregroundColor(i == current ? .primary : .secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                            .onTapGesture { model.seek(line.time) }
                            .id(i)
                    }
                }
                .padding()
            }
            .onChange(of: current) { i in
                guard let i else { return }
                withAnimation(.easeInOut(duration: 0.3)) { proxy.scrollTo(i, anchor: .center) }
            }
            .onAppear { if let current { proxy.scrollTo(current, anchor: .center) } }
        }
    }

    private func message(_ text: String) -> some View {
        VStack { Spacer(); Text(text).foregroundColor(.secondary).multilineTextAlignment(.center).padding(); Spacer() }
    }
}

@available(iOS 15.0, *)
struct NowArt: View {
    let url: URL?
    var image: UIImage?
    let size: CGFloat
    /// A record instead of a square cover.
    var round = false
    @State private var loaded: UIImage?

    var body: some View {
        ZStack {
            if let image = loaded ?? image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Color.secondary.opacity(0.2)
                Image(systemName: "music.note").font(.system(size: size / 4)).foregroundColor(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: round ? size / 2 : size > 100 ? 14 : 6))
        .task(id: url) {
            loaded = url.flatMap { UIImage(contentsOfFile: $0.path) }
        }
    }
}

/// What just happened ("Added 5 songs like …"), over Now Playing and its panels. The
/// now-playing bar shows the same message on the other screens.
@available(iOS 15.0, *)
struct FlashBubble: View {
    @ObservedObject var model: NowModel

    var body: some View {
        if let msg = model.radioMessage {
            Text(msg).font(.footnote.weight(.medium)).multilineTextAlignment(.center).lineLimit(2)
                .padding(.horizontal, 14).padding(.vertical, 8)
                .background(Capsule().fill(.regularMaterial))
                .overlay(Capsule().stroke(Color.secondary.opacity(0.25), lineWidth: 0.5))
                .padding(.horizontal, 24).padding(.top, 18)
                .allowsHitTesting(false)
        }
    }
}

/// The touches on Now Playing's cover. UIKit's own recognizers: a tap counts as soon as the finger
/// lifts, and a swipe can be told to share its touch with the sheet's pull-down.
@available(iOS 15.0, *)
struct CoverTouches: UIViewRepresentable {
    let tap: () -> Void
    let hold: () -> Void
    /// True to the left, for the next song.
    let swipe: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let v = UIView(), c = context.coordinator
        v.addGestureRecognizer(UITapGestureRecognizer(target: c, action: #selector(Coordinator.tapped)))
        v.addGestureRecognizer(UILongPressGestureRecognizer(target: c, action: #selector(Coordinator.held(_:))))
        for side in [UISwipeGestureRecognizer.Direction.left, .right] {
            let s = UISwipeGestureRecognizer(target: c, action: #selector(Coordinator.swiped(_:)))
            s.direction = side
            s.delegate = c
            v.addGestureRecognizer(s)
        }
        return v
    }

    func updateUIView(_ uiView: UIView, context: Context) { context.coordinator.cover = self }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var cover: CoverTouches
        init(_ cover: CoverTouches) { self.cover = cover }

        @objc func tapped() { cover.tap() }
        @objc func held(_ g: UILongPressGestureRecognizer) { if g.state == .began { cover.hold() } }
        @objc func swiped(_ g: UISwipeGestureRecognizer) { cover.swipe(g.direction == .left) }

        /// A swipe also counts when the sheet has begun to follow the finger. Not together with
        /// a tap or a hold here: one touch does one thing.
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            other.view !== g.view
        }
    }
}

/// The system's AirPlay / Bluetooth output picker.
@available(iOS 15.0, *)
struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let v = AVRoutePickerView()
        v.prioritizesVideoDevices = false
        v.tintColor = .secondaryLabel
        v.activeTintColor = .tintColor
        return v
    }

    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}

extension View {
    /// Up next opens as a half sheet that pulls up to full (iOS 16+; a full sheet before).
    /// A short sheet that leaves the record above it in view and in use.
    @ViewBuilder func tunerSheet() -> some View {
        if #available(iOS 16.4, *) {
            presentationDetents([.height(300)]).presentationDragIndicator(.visible)
                .presentationBackgroundInteraction(.enabled)
                .presentationBackground(Color(UIColor.secondarySystemBackground)) // its numbers must read clearly
        } else if #available(iOS 16.0, *) {
            presentationDetents([.height(300)]).presentationDragIndicator(.visible)
        } else {
            self
        }
    }

    @ViewBuilder func halfSheet(_ half: Bool) -> some View {
        if #available(iOS 16.0, *), half {
            presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
        } else {
            self
        }
    }
}
