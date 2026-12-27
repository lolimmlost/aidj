import Foundation

/// The app's page is the web app. Without the server the app goes on with the songs on the phone, and
/// this says when to look for the server again, when to load the page again, and whether to show the
/// offline layout.
///
/// The system tells when there is a network, but not whether the server answers through it (the Wi-Fi of
/// a train, a server that is starting), so it is asked, less and less often. When the network changes or
/// somebody opens the app it is asked at once.
public struct Reconnect: Equatable {
    public enum Page { case loading, there, missing }

    public private(set) var page = Page.loading
    /// The server can't be reached, as far as is known.
    public private(set) var isAway = false
    private var awaySince = Date.distantPast
    /// Something got no answer, and it isn't known yet whether that was the server.
    private var isInDoubt = false
    private var networkUp = true
    /// Looks since something changed for the better, and when the last one was.
    private var looks = 0
    private var lookedAt = Date.distantPast
    /// How far the page has got, and since when.
    private var progress = -1.0
    private var progressAt: Date
    /// Pages given up since the last one that came through.
    private var givenUp = 0

    /// Between two looks.
    static let pauses: [TimeInterval] = [2, 3, 5, 10, 15, 30]

    public init(now: Date) { progressAt = now }

    // MARK: What happens

    /// The system's word, each time the network becomes another one.
    public mutating func network(up: Bool, now: Date) {
        networkUp = up
        if up { lookSoon() } else { away(now) }
    }

    /// The app comes from the background. What happened until then is old.
    public mutating func opened(now: Date) {
        lookSoon()
        progressAt = now
        if isAway { awaySince = now }
    }

    /// Not at the next turn but now, if there is something to look for.
    public mutating func lookSoon() { (looks, lookedAt) = (0, .distantPast) }

    /// A native screen got no answer to something it asked.
    public mutating func noAnswer() {
        guard page != .missing, !isAway, !isInDoubt else { return } // looking already
        isInDoubt = true
        lookSoon()
    }

    public mutating func pageStarted(now: Date) { (page, progress, progressAt) = (.loading, -1, now) }

    /// 0 to 1, as the web view says it. 1: all that comes has come, but the app in it doesn't run yet.
    public mutating func pageGot(to p: Double, now: Date) {
        if page == .loading, p != progress { (progress, progressAt) = (p, now) }
    }

    /// It is there, and the app in it runs.
    public mutating func pageLoaded() {
        (page, givenUp) = (.there, 0)
        lookSoon()
    }

    public mutating func pageFailed() { page = .missing }

    private mutating func away(_ now: Date) {
        if !isAway { (isAway, awaySince) = (true, now) }
    }

    // MARK: What to do

    /// There is something to watch: the server, or a page on its way.
    public var isWatching: Bool { isAway || isInDoubt || page != .there }

    public func isTimeToLook(now: Date) -> Bool {
        guard isAway || isInDoubt || page == .missing else { return false }
        if looks == 0, networkUp { return true }
        // Without a network the system says when it is back. Should it be wrong, now and then all the same.
        let pause = networkUp ? Self.pauses[min(looks, Self.pauses.count) - 1] : Self.pauses.last!
        return now.timeIntervalSince(lookedAt) >= pause
    }

    /// `load`: the page has to be loaded. `after`: the server was away for so long; nil: it wasn't.
    public mutating func looked(answered: Bool, now: Date) -> (load: Bool, after: TimeInterval?) {
        looks += 1 // also when it answers: should the page fail all the same, the next look takes longer
        (lookedAt, isInDoubt) = (now, false)
        guard answered else { away(now); return (false, nil) }
        defer { isAway = false }
        return (page == .missing, isAway ? now.timeIntervalSince(awaySince) : nil)
    }

    /// True once when the page won't come any more: stop it, and start again.
    ///
    /// While it loads that takes 90 s without a step forward, for a new start throws away what a slow
    /// connection has brought. Once all has come, its app runs at once, or never: a part got lost.
    /// Each time it takes twice as long, so that a page this is wrong about is hardly disturbed.
    public mutating func givesUpPage(now: Date) -> Bool {
        let patience = (progress >= 1 ? 10 : 90) * pow(2, Double(givenUp))
        guard page == .loading, now.timeIntervalSince(progressAt) > patience else { return false }
        (page, givenUp) = (.missing, givenUp + 1)
        return true
    }

    /// Our server's `GET /api/health`, and not a hotel's sign-in page or a proxy that says it is down.
    public static func isServer(status: Int, _ data: Data) -> Bool {
        status == 200 && ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["status"] as? String == "ok"
    }
}
