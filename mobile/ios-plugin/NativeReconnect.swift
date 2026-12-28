import Combine
import SwiftUI
import UIKit
import WebKit

/**
 * The way back online, for the page and for every native screen. When to look for the server and when to
 * load the page is decided in Reconnect (AIDJKit); here the server is asked, and the rest of the app told.
 *
 * Without the server the web view has a stand-in for its page (mobile/www/offline.html), and the app
 * shows the songs on the phone. Both used to stay until somebody loaded the page again by hand.
 */
@available(iOS 15.0, *)
@MainActor
final class Connection: ObservableObject {
    static let shared = Connection()

    /// The server can't be reached: the screens say "Offline".
    @Published private(set) var isAway = false
    /// "Try again" was tapped, and there is no answer yet.
    @Published private(set) var isTrying = false
    /// The server can be reached again. See whenServerIsBack.
    let returned = PassthroughSubject<Void, Never>()

    private var state = Reconnect(now: Date())
    private weak var web: WKWebView?
    private var server: URL?
    private var load: () -> Void = {}
    private var log: (String) -> Void = { _ in }
    private var watch: NSKeyValueObservation?
    private var loop: Task<Void, Never>?
    /// To be loaded as soon as the web view is done with what it loads now.
    private var loadNext = false
    /// The songs on the phone came up for this absence of the page: not again each time it fails.
    private var showedSongs = false

    /// `load`: what loads the page into `web`.
    func start(_ web: WKWebView, server: URL, load: @escaping () -> Void, log: @escaping (String) -> Void) {
        (self.web, self.server, self.load, self.log) = (web, server, load, log)
        watch = web.observe(\.isLoading) { [weak self] _, _ in Task { @MainActor in self?.pageMoved() } }
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.state.opened(now: Date()) }
        }
        // Also after Control Center, where flight mode is.
        center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.state.lookSoon(); self?.follow() }
        }
        run()
    }

    /// Another server from here on. Load its page next.
    func move(to server: URL) {
        self.server = server
        state = Reconnect(now: Date())
        showedSongs = false
        follow()
    }

    // MARK: What happens

    func network(up: Bool) {
        state.network(up: up, now: Date())
        follow()
    }

    /// A native screen asked the server for something and got no answer.
    func noAnswer() {
        state.noAnswer()
        run()
    }

    /// The button.
    func tryAgain() {
        isTrying = true
        state.lookSoon()
        follow()
    }

    /// Load the page again. Not over a load on its way: the web view takes the end of that for a failure
    /// and puts the stand-in up.
    func loadPage() {
        guard web?.isLoading != true else { return loadNext = true }
        state.pageStarted(now: Date())
        load()
        run()
    }

    /// The stand-in asks for the songs on the phone each time it comes up. Once is enough.
    func showSongsOnce() -> Bool {
        defer { showedSongs = true }
        return !showedSongs
    }

    // MARK: The page

    /// The web view started or ended a load.
    private func pageMoved() {
        guard let web else { return }
        if web.isLoading {
            if isOurs, state.page != .loading { state.pageStarted(now: Date()) }
            run()
        } else if loadNext {
            loadNext = false
            loadPage()
        } else {
            lookAtPage()
        }
    }

    private var isOurs: Bool {
        guard let page = web?.url, let server else { return false }
        return page.scheme == server.scheme && page.host == server.host && page.port == server.port
    }

    /// 2: the app runs in it. 1: it doesn't yet, or never will, for a part got lost on the way. 0: it comes
    /// from our address, but isn't ours: for example what a proxy says while the server is down.
    private static let whatItIs = """
        Object.keys(document).some((k) => k.startsWith('__react')) ? 2 : document.querySelector('script[type=module]') ? 1 : 0
        """

    private func lookAtPage() {
        guard let web, let url = web.url else { return } // the first load hasn't started
        let isDone = !web.isLoading // what was there before may answer until then
        // The stand-in is a file of the app. Another site is where a link led: that's fine too.
        guard isOurs else { return pageIs(url.scheme?.hasPrefix("http") == true ? 2 : 0, isDone) }
        web.evaluateJavaScript(Self.whatItIs) { [weak self] what, _ in
            Task { @MainActor in self?.pageIs(what as? Int ?? 1, isDone) }
        }
    }

    private func pageIs(_ what: Int, _ isDone: Bool) {
        if what == 2, state.page != .there { // also while a picture in it is still loading
            state.pageLoaded()
            showedSongs = false
            NativeShell.tabs?.pageIsThere()
        } else if what == 0, isDone, web?.isLoading == false {
            state.pageFailed()
        }
        follow()
    }

    // MARK: Watching

    private func follow() {
        if state.isAway != isAway {
            isAway = state.isAway
            if isAway { log("reconnect: the server can't be reached") }
        }
        if !state.isWatching { isTrying = false }
        run()
    }

    /// As long as there is something to watch and somebody to see it: in the background the player looks
    /// after itself, and iOS gives a page no time to load.
    private func run() {
        guard loop == nil, web != nil else { return }
        loop = Task { [weak self] in
            while let self, self.state.isWatching, UIApplication.shared.applicationState != .background {
                await self.turn()
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            self?.loop = nil
        }
    }

    private func turn() async {
        if let web, state.page == .loading {
            state.pageGot(to: web.estimatedProgress, now: Date())
            if state.givesUpPage(now: Date()) {
                log("reconnect: the page \(web.isLoading ? "gets no further" : "doesn't start"), giving it up")
                web.stopLoading() // the stand-in comes up then
            } else {
                lookAtPage()
            }
        }
        guard state.isTimeToLook(now: Date()) else { return }
        let answered = await serverAnswers()
        let found = state.looked(answered: answered, now: Date())
        isTrying = false
        follow()
        if found.load {
            log("reconnect: the server answers, loading the page")
            loadPage()
        }
        if let sec = found.after {
            log("reconnect: the server is back after \(Int(sec)) s")
            returned.send()
            NativeAudioPlugin.shared?.serverIsBack()
            NativeShell.tabs?.serverIsBack(after: sec)
        }
    }

    /// Over a connection of its own: one from before may be dead without iOS knowing.
    private func serverAnswers() async -> Bool {
        guard let server else { return false }
        let session = URLSession(configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        let ask = URLRequest(url: server.appendingPathComponent("api/health"), timeoutInterval: 10)
        guard let (data, answer) = try? await session.data(for: ask) else { return false }
        return Reconnect.isServer(status: (answer as? HTTPURLResponse)?.statusCode ?? 0, data)
    }
}

@available(iOS 15.0, *)
extension View {
    /// Done once the server can be reached again: for what couldn't be loaded without it.
    func whenServerIsBack(_ act: @escaping () async -> Void) -> some View {
        onReceive(Connection.shared.returned) { Task { await act() } }
    }
}

/// Sees a finger go down, and leaves it to everybody else.
final class Touch: UIGestureRecognizer {
    private(set) var at = Date.distantPast

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        at = Date()
        state = .failed
    }
}
