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
        deviceModel.onRetry = { [weak self] in
            self?.show(.web)
            NativeAudioPlugin.shared?.reloadWebApp()
        }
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

    /// `remember`: open on this tab next launch (not for the automatic switch when offline).
    func show(_ tab: Tab, remember: Bool = true) {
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
        applyBarStyle()
        if selectedIndex == Tab.device.rawValue { deviceModel.reload() }
    }
}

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
    @State private var scrubbing: Double?
    @State private var pane: Pane = .upNext
    enum Pane: String, CaseIterable { case upNext = "Up next", lyrics = "Lyrics", info = "Info" }

    var body: some View {
        VStack(spacing: 14) {
            Capsule().fill(Color.secondary.opacity(0.4)).frame(width: 40, height: 5).padding(.top, 8)
            if let from = model.now.playingFrom {
                Text("Playing from \(from)").font(.caption).foregroundColor(.secondary).lineLimit(1)
                    .padding(.horizontal)
            }
            // Lyrics and Info want the room: the cover shrinks beside the title.
            if pane == .upNext {
                NowArt(url: model.now.art, image: model.now.image, size: 240)
                titleBlock(center: true)
            } else {
                HStack(spacing: 12) {
                    NowArt(url: model.now.art, image: model.now.image, size: 64)
                    titleBlock(center: false)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal)
            }
            scrubber
            HStack(spacing: 40) {
                Button { model.toggleLike() } label: {
                    Image(systemName: model.now.liked == true ? "heart.fill" : "heart").font(.title2)
                        .foregroundColor(model.now.liked == true ? .pink : .primary)
                }
                Button { model.player?.offlinePrevious() } label: { Image(systemName: "backward.fill").font(.title) }
                Button { model.player?.offlineToggle() } label: {
                    Image(systemName: model.playing ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 60))
                }
                Button { model.player?.offlineNext() } label: { Image(systemName: "forward.fill").font(.title) }
                moreMenu
            }
            HStack(spacing: 34) {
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
                RoutePicker().frame(width: 28, height: 28)
            }
            .font(.title3)
            if let sleep = model.now.sleep {
                Text(sleep.label(now: Date())).font(.caption).foregroundColor(.secondary)
            }
            Picker("", selection: $pane) {
                ForEach(Pane.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            switch pane {
            case .upNext: upNext
            case .lyrics: LyricsPane(model: model)
            case .info: info
            }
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
                Button { model.download([song]) } label: { Label("Download", systemImage: "arrow.down.circle") }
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

    private var scrubber: some View {
        VStack(spacing: 2) {
            Slider(value: Binding(get: { scrubbing ?? model.position }, set: { scrubbing = $0 }),
                   in: 0...max(1, model.duration),
                   onEditingChanged: { editing in
                       if !editing, let s = scrubbing {
                           model.player?.offlineSeek(s)
                           scrubbing = nil
                       }
                   })
            HStack {
                Text(clock(scrubbing ?? model.position))
                Spacer()
                Text("-" + clock(max(0, model.duration - (scrubbing ?? model.position))))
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

    /// Tap a song to play it now, swipe left to remove, Edit to drag into a new order.
    private var upNext: some View {
        VStack(spacing: 0) {
            HStack {
                Text(model.upNext.isEmpty ? "Nothing queued" : "\(model.upNext.count) songs")
                    .font(.caption).foregroundColor(.secondary)
                Spacer()
                Toggle(isOn: Binding(get: { model.keepPlaying }, set: { model.keepPlaying = $0 })) {
                    Label("AI DJ", systemImage: "sparkles")
                }
                .toggleStyle(.button)
                if !model.upNext.isEmpty {
                    Button("Clear", role: .destructive) { model.edit(.clear) }.padding(.leading, 12)
                    Button(editingQueue ? "Done" : "Edit") { editingQueue.toggle() }.padding(.leading, 12)
                }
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
                        Button { model.goTo(artist: false, song: t.librarySong) } label: { Label("Go to album", systemImage: "square.stack") }
                        Button { model.goTo(artist: true, song: t.librarySong) } label: { Label("Go to artist", systemImage: "music.mic") }
                        Button(role: .destructive) { model.edit(.remove(at: i)) } label: { Label("Remove from Up next", systemImage: "minus.circle") }
                    }
                }
                .onDelete { idx in idx.sorted(by: >).forEach { model.edit(.remove(at: $0)) } }
                .onMove { from, to in
                    guard let f = from.first else { return }
                    // List gives the slot before which it lands; the queue wants the final index.
                    model.edit(.move(from: f, to: to > f ? to - 1 : to))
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
                            .onTapGesture { model.player?.offlineSeek(line.time) }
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
        .clipShape(RoundedRectangle(cornerRadius: size > 100 ? 14 : 6))
        .task(id: url) {
            loaded = url.flatMap { UIImage(contentsOfFile: $0.path) }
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
