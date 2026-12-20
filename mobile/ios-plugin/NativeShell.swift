import UIKit
import SwiftUI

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

    var body: some View {
        VStack(spacing: 18) {
            Capsule().fill(Color.secondary.opacity(0.4)).frame(width: 40, height: 5).padding(.top, 8)
            NowArt(url: model.now.art, image: model.now.image, size: 280)
            VStack(spacing: 4) {
                Text(model.now.title).font(.title3.bold()).lineLimit(2).multilineTextAlignment(.center)
                Text([model.now.artist, model.now.album ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
                    .foregroundColor(.secondary).lineLimit(1)
            }
            .padding(.horizontal)
            VStack(spacing: 2) {
                Slider(value: Binding(get: { scrubbing ?? model.position },
                                      set: { scrubbing = $0 }),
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
            }
            .padding(.horizontal, 24)
            HStack(spacing: 48) {
                Button { model.player?.offlinePrevious() } label: { Image(systemName: "backward.fill").font(.title) }
                Button { model.player?.offlineToggle() } label: {
                    Image(systemName: model.playing ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 64))
                }
                Button { model.player?.offlineNext() } label: { Image(systemName: "forward.fill").font(.title) }
            }
            Button { model.toggleLike() } label: {
                Label(model.now.liked == true ? "Liked" : "Like",
                      systemImage: model.now.liked == true ? "heart.fill" : "heart")
                    .foregroundColor(model.now.liked == true ? .pink : .primary)
            }
            List {
                Section("Up next") {
                    if model.upNext.isEmpty { Text("Nothing queued").foregroundColor(.secondary) }
                    ForEach(Array(model.upNext.enumerated()), id: \.offset) { _, t in
                        VStack(alignment: .leading) {
                            Text(t.title).lineLimit(1)
                            Text(t.artist).font(.caption).foregroundColor(.secondary).lineLimit(1)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
        }
    }

    private func clock(_ s: Double) -> String {
        guard s.isFinite else { return "0:00" }
        return String(format: "%d:%02d", Int(s) / 60, Int(s) % 60)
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
