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
 * Tabs: On this iPhone (stored songs, works offline) · AIDJ (the web app).
 * Library, Search and Now Playing join in N2–N3.
 *
 * Until the native queue lands (N3) the web app owns the queue: playing from a
 * native tab hands the list to the web app when it is running (see
 * NativeAudioPlugin.offlinePlay); with no web app (offline) native plays it.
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
    enum Tab: Int { case device = 0, web = 1 }

    let web: UIViewController
    let deviceModel: OfflineModel

    init(web: UIViewController) {
        self.web = web
        deviceModel = OfflineModel(load: { NativeAudioPlugin.shared?.storedSongs() ?? [] },
                                   totals: { NativeAudioPlugin.shared?.storedTotals() ?? TrackStore.Totals() })
        super.init(nibName: nil, bundle: nil)
        deviceModel.player = NativeAudioPlugin.shared
        deviceModel.onRetry = { [weak self] in
            self?.show(.web)
            NativeAudioPlugin.shared?.reloadWebApp()
        }
        let device = UIHostingController(rootView: OfflineView(model: deviceModel))
        device.tabBarItem = UITabBarItem(title: "On this iPhone", image: UIImage(systemName: "arrow.down.circle"), tag: 0)
        web.tabBarItem = UITabBarItem(title: "AIDJ", image: UIImage(systemName: "globe"), tag: 1)
        viewControllers = [device]
        delegate = self
        // Opaque, so tabs end above the bar: the web app's own bottom player stays visible.
        let appearance = UITabBarAppearance()
        appearance.configureWithOpaqueBackground()
        tabBar.standardAppearance = appearance
        tabBar.scrollEdgeAppearance = appearance
        tabBar.isTranslucent = false
    }

    @MainActor required dynamic init?(coder: NSCoder) { fatalError("not used") }

    /// Adds the web app as a tab, once it is no longer the window's root.
    func attachWeb() {
        guard let device = viewControllers?.first, !(viewControllers ?? []).contains(web) else { return }
        viewControllers = [device, web]
        selectedIndex = UserDefaults.standard.object(forKey: "aidj.tab") as? Int ?? Tab.web.rawValue
    }

    /// `remember`: open on this tab next launch (not for the automatic switch when offline).
    func show(_ tab: Tab, remember: Bool = true) {
        selectedIndex = tab.rawValue
        if remember { UserDefaults.standard.set(tab.rawValue, forKey: "aidj.tab") }
        if tab == .device { deviceModel.reload() }
    }
}

@available(iOS 15.0, *)
extension RootTabController: UITabBarControllerDelegate {
    func tabBarController(_ tabBarController: UITabBarController, didSelect viewController: UIViewController) {
        UserDefaults.standard.set(selectedIndex, forKey: "aidj.tab")
        if selectedIndex == Tab.device.rawValue { deviceModel.reload() }
    }
}

// MARK: - Now Playing (native sheet)

@available(iOS 15.0, *)
struct NowPlayingSheet: View {
    @ObservedObject var model: OfflineModel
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
