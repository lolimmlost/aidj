import Foundation
import Security

/// Where the sign-in is kept: the Keychain in the app (AIDJSession.Keychain), a variable in tests.
public protocol SecretStore: AnyObject {
    /// Nil: there is none. Throws when that can't be told: after a restart the phone has to be unlocked once.
    func load() throws -> Data?
    /// Nil removes it.
    func save(_ secret: Data?) throws
}

/// The web view's cookies (WKHTTPCookieStore, see NativeSignIn.swift): this package doesn't know WebKit.
@available(iOS 15.0, macOS 12.0, *)
public protocol WebCookieJar: AnyObject {
    func cookies() async -> [HTTPCookie]
    func set(_ cookie: HTTPCookie) async
    func delete(_ cookie: HTTPCookie) async
}

/// Who is signed in on this iPhone, and the token that proves it to the server. One for the whole app,
/// there without a loaded web page: for the player, CarPlay, Siri and widgets.
///
/// The token is the value of the web view's session cookie, so app and page share one session on the
/// server (src/lib/auth/app-session.ts): signing out, or ending it from another device, ends both.
/// `settle` keeps the two the same.
///
/// `state`, `account`, `credential` and `cookie` can be read from anywhere; the rest is for the main queue.
public final class AIDJSession: @unchecked Sendable {
    public struct Account: Codable, Equatable, Sendable {
        public let id: String
        public let name: String
        public let email: String?
    }

    public enum State: Equatable {
        case signedOut
        case signedIn(Account)
        /// No connection. Nobody has to sign in for that: stored songs play, the rest waits.
        case offline(Account)
        /// The server doesn't take the token any more: ended from another device, or not used for 90 days.
        /// Still the same person: nothing of theirs is cleared, and stored songs play.
        case needsSignIn(Account)

        public var account: Account? {
            switch self {
            case .signedOut: return nil
            case let .signedIn(a), let .offline(a), let .needsSignIn(a): return a
            }
        }
    }

    /// The account and what proves it, in one: who sends something as this account uses the token that
    /// came with it, and can't end up with the next one's. It prints without the token.
    public struct Credential: Equatable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
        public let account: String
        let token: String
        let server: URL

        /// The sign-in for a request to `url`: nothing for any other address than our server's.
        public func headers(for url: URL?) -> [String: String] {
            guard let url, AIDJSession.same(url, server) else { return [:] }
            return ["Authorization": "Bearer \(token)", "X-AIDJ-Client": "ios"]
        }

        /// Sign a request. No cookies with it, and none kept from the answer: those are the web view's.
        public func sign(_ request: inout URLRequest) {
            request.httpShouldHandleCookies = false
            for (name, value) in headers(for: request.url) { request.setValue(value, forHTTPHeaderField: name) }
        }

        public var description: String { "the sign-in of \(account)" }
        public var debugDescription: String { description }
        public var customMirror: Mirror { Mirror(self, children: []) }
    }

    /// `from` is nil when that owner had nobody's things yet, `to` when everybody signed out.
    public struct Change: Equatable { public let from: String?, to: String? }

    private struct Saved: Codable, Equatable {
        var account: Account
        /// Nil once the server refused it.
        var token: String?
        /// When the session began, by the server's clock.
        var began: Date
        /// When it ends if it isn't used.
        var ends: Date
    }

    public let server: URL
    /// For the app's log. Never gets the token.
    public var log: (String) -> Void = { _ in }

    private let secrets: SecretStore, trusted: SecretStore?, defaults: UserDefaults
    private let lock = NSLock()
    private var saved: Saved?
    private var connected = true
    /// The Keychain could be read. Until then "nobody" means nothing.
    private var known = false
    /// It never can: this build isn't signed for one. Then the page's session is taken at each start.
    private var noKeychain = false
    private var listeners: [(State) -> Void] = []
    private var told: (state: State, by: Credential?) = (.signedOut, nil)
    private var owners: [(name: String, run: (Change) -> Void)] = []
    /// Whose things each owner has: account ids, no secret.
    private static let ownersKey = "aidj.accountOf"
    private var settling: Task<Settled, Never>?
    /// Signing out: the page's cookie and the server's session are still on their way out.
    private var leaving: Task<Void, Never>?
    fileprivate var anyClient: Any? // a SignInClient, which wants iOS 15

    /// Set with the first of `trusts`, and gone when the app is deleted.
    private static let trustedKey = "aidj.trusted"

    /// `trusted`: where it keeps who needs no code on this phone for a while. `defaults`: for tests.
    public init(server: URL, secrets: SecretStore, trusted: SecretStore? = nil, defaults: UserDefaults = .standard) {
        (self.server, self.secrets, self.trusted, self.defaults) = (server, secrets, trusted, defaults)
        load()
    }

    /// Read the Keychain. Again when the phone is unlocked for the first time (UIKit's
    /// protectedDataDidBecomeAvailable), for an app that was started before that.
    public func load() {
        guard !known, !noKeychain else { return }
        do {
            let kept = try secrets.load().flatMap { try? JSONDecoder().decode(Saved.self, from: $0) }
            known = true
            become(kept)
        } catch let e as Keychain.Failure where e.status != errSecInteractionNotAllowed {
            noKeychain = true
            log("sign-in: not kept over a restart (\(e))")
        } catch { log("sign-in: can't be read yet (\(error))") }
    }

    // MARK: Who

    public var state: State {
        lock.withLock {
            guard let saved else { return .signedOut }
            if saved.token == nil { return .needsSignIn(saved.account) }
            return connected ? .signedIn(saved.account) : .offline(saved.account)
        }
    }

    public var account: Account? { lock.withLock { saved?.account } }

    /// Nil when nobody is signed in, and when the server wants a new sign-in.
    public var credential: Credential? {
        lock.withLock { saved.flatMap { s in s.token.map { Credential(account: s.account.id, token: $0, server: server) } } }
    }

    /// The session as the web view's cookie. Streams can use it too (AVURLAssetHTTPCookiesKey): AVURLAsset
    /// has no public way to take a header.
    public var cookie: HTTPCookie? {
        guard let s = lock.withLock({ saved }), let token = s.token else { return nil }
        return made("\(cookieName)=\(Self.escaped(token))", until: s.ends)
    }

    /// `what`: its name and value.
    private func made(_ what: String, until ends: Date) -> HTTPCookie? {
        let line = "\(what); Path=/; HttpOnly; Max-Age=\(max(0, Int(ends.timeIntervalSinceNow)))" + (secure ? "; Secure" : "")
        return HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": line], for: server).first
    }

    /// From the app's network monitor.
    public var online: Bool {
        get { lock.withLock { connected } }
        set { lock.withLock { connected = newValue }; tell() }
    }

    /// Called after each change of `state` or `credential`: send what waited, connect the socket again.
    public func onChange(_ run: @escaping (State) -> Void) { listeners.append(run) }

    // MARK: The account changed

    /// The one place that says so. Everything that keeps something for a person joins once at launch, under
    /// a name that stays the same:
    ///
    ///     session.join("queue") { if $0.from != nil { queue.clear() } }  // for one at a time
    ///     session.join("outbox") { outbox.account = $0.to }              // or kept apart
    ///
    /// It is called when it was last called for somebody else, also at launch: a change just before the app
    /// was killed isn't missed. Not when a sign-in runs out, that's the same person. While it runs nobody
    /// is signed in, so the last one's things can't be sent as the next one's.
    public func join(_ name: String, _ run: @escaping (Change) -> Void) {
        owners.append((name, run))
        become(saved)
    }

    private func become(_ new: Saved?) {
        for owner in known ? owners : [] {
            let now = new?.account.id
            var had = defaults.dictionary(forKey: Self.ownersKey) as? [String: String] ?? [:]
            guard had[owner.name] != now else { continue }
            lock.withLock { saved = nil }
            owner.run(Change(from: had[owner.name], to: now))
            had[owner.name] = now
            defaults.set(had, forKey: Self.ownersKey)
        }
        lock.withLock { saved = new }
        tell()
    }

    private func put(_ new: Saved?) {
        guard new != saved else { return }
        do { try secrets.save(new.map { try JSONEncoder().encode($0) }) } catch { log("sign-in: not kept (\(error))") }
        known = true
        become(new)
    }

    private func tell() {
        let now = (state: state, by: credential)
        guard now != told else { return }
        told = now
        listeners.forEach { $0(now.state) }
    }

    // MARK: Addresses

    private var secure: Bool { server.scheme?.lowercased() == "https" }
    /// Better Auth's name for it, with the prefix it uses on https.
    private var cookieName: String { (secure ? "__Secure-" : "") + "better-auth.session_token" }

    /// The same host, port and kind of connection (a socket counts as its web address).
    static func same(_ a: URL, _ b: URL) -> Bool {
        func place(_ u: URL) -> [String?] {
            let secure = ["https", "wss"].contains(u.scheme?.lowercased())
            return [u.host?.lowercased(), "\(u.port ?? (secure ? 443 : 80))", secure ? "secure" : ""]
        }
        return a.host != nil && place(a) == place(b)
    }

    /// In a cookie the token is percent-encoded, as encodeURIComponent does it.
    static func escaped(_ token: String) -> String {
        token.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.!~*'()"))) ?? token
    }
}

// MARK: - App and web view

@available(iOS 15.0, macOS 12.0, *)
extension AIDJSession {
    /// To ask this server.
    public var client: SignInClient {
        get {
            let c = anyClient as? SignInClient ?? SignInClient(server: server)
            anyClient = c
            return c
        }
        set { anyClient = newValue }
    }
}

@available(iOS 15.0, macOS 12.0, *)
@MainActor
extension AIDJSession {
    /// The password step. Whoever said "don't ask again on this iPhone" is let in without a code; what it
    /// gives goes to `signedIn`.
    public func signIn(email: String, password: String) async throws -> SignInClient.Step {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines), who = email.lowercased(), client = client
        let ours = trusts[who].flatMap { $0.isGood(for: email) ? $0 : nil }
        // Once it is sent, the server throws it away and answers with a new one: that is kept at once, and the
        // answer waited for, also when somebody taps Cancel meanwhile.
        let step = try await Task { try await client.signIn(email: email, password: password, trust: ours) }.value
        switch step {
        case let .signedIn(session): if let new = session.trust { trusts[who] = new }
        case .needsCode: if ours != nil { trusts[who] = nil } // the server doesn't take it any more
        }
        return step
    }

    /// Who needs no code on this iPhone for a while, by email. Apart from the sign-in: signing out leaves it, as
    /// in a browser. The Keychain outlives the app being deleted, UserDefaults doesn't: then it doesn't count.
    private var trusts: [String: SignInClient.Trust] {
        get {
            guard defaults.bool(forKey: Self.trustedKey) else { return [:] }
            return (try? trusted?.load()).flatMap { try? JSONDecoder().decode([String: SignInClient.Trust].self, from: $0) } ?? [:]
        }
        set {
            let good = newValue.filter { $0.value.ends > Date() }
            do {
                try trusted?.save(good.isEmpty ? nil : try JSONEncoder().encode(good))
                defaults.set(true, forKey: Self.trustedKey)
            } catch { log("sign-in: a code will be asked for again (\(error))") }
        }
    }

    /// The page has the one of who is signed in, as its cookie: a sign-in there needs no code either, and one
    /// that was given there counts here. Of two, the one that ends later is the newer.
    private func shareTrust(_ web: WebCookieJar) async {
        guard let email = account?.email, case let who = email.lowercased() else { return }
        let page = await web.cookies().first { $0.name.hasSuffix(".trust_device") && isFromHere($0) }
        let there = page.map { "\($0.name)=\($0.value)" }, all = trusts, ours = all[who]
        if let there, let ends = page?.expiresDate, ends > ours?.ends ?? .distantPast, !all.values.contains(where: { $0.cookie == there }) {
            trusts[who] = SignInClient.Trust(email: email, cookie: there, ends: ends)
        } else if let ours, ours.cookie != there, ours.isGood(for: email), let cookie = made(ours.cookie, until: ours.ends) {
            await web.set(cookie)
        }
    }

    /// Someone signed in here (SignInClient). The page is signed in with it: load it again afterwards.
    public func signedIn(_ session: SignInClient.Session, web: WebCookieJar?) async {
        if let new = session.trust, let who = session.account.email?.lowercased() { trusts[who] = new }
        take(session)
        await give(web)
    }

    /// Sign out here and on the page (load it again afterwards). Works without a connection too: then the
    /// session stays in the server's list of devices until it's ended there, or 90 days.
    public func signOut(web: WebCookieJar?) async {
        let token = credential?.token
        put(nil)
        let task = Task {
            for cookie in await web?.cookies() ?? [] where isOurs(cookie) { await web?.delete(cookie) }
            if let token { try? await client.signOut(token) }
        }
        leaving = task
        await task.value
        leaving = nil
    }

    /// Make app and page agree, by asking the server. Call it at launch, when the app comes to the front or
    /// is online again, once the page has loaded, and when a request is answered 401. That covers someone
    /// who was signed in on the page before the app had a sign-in of its own.
    ///
    /// - Only one of the two is signed in: the other gets its session.
    /// - Both, differently: the session that began last wins, being the last sign-in. The page replaces its
    ///   session by itself when two-factor is switched or somebody else signs in there.
    /// - The server knows neither: needsSignIn, for the account that was here.
    /// - The server doesn't answer: nothing changes.
    @discardableResult
    public func settle(web: WebCookieJar?) async -> Settled {
        if let settling { return await settling.value }
        let task = Task { await settleNow(web) }
        settling = task
        defer { settling = nil }
        return await task.value
    }

    private func settleNow(_ web: WebCookieJar?) async -> Settled {
        load()
        guard known || noKeychain else { return .unreachable }
        await leaving?.value
        let ours = credential?.token, theirs = await pageToken(web)
        var found: SignInClient.Session?
        do {
            if let ours { found = try await client.session(ours) }
            if let theirs, theirs != ours, let page = try await client.session(theirs), page.began > found?.began ?? .distantPast { found = page }
        } catch { return .unreachable }
        // Signed in or out meanwhile, on the page or here: the answer is about the one before.
        let page = await pageToken(web)
        guard page == theirs, credential?.token == ours else { return await settleNow(web) }
        if let found {
            take(found)
        } else if ours != nil, var s = saved {
            log("sign-in: the server doesn't know it any more")
            s.token = nil
            put(s)
        }
        return await give(web) ? .pageChanged : .same
    }

    private func take(_ s: SignInClient.Session) {
        put(Saved(account: s.account, token: s.token, began: s.began, ends: s.ends))
    }

    /// Our session as the page's cookie, for as long as it lasts: the server only sets the cookie for a day
    /// and doesn't renew it for a session that has 90. True when the page had another one.
    @discardableResult
    private func give(_ web: WebCookieJar?) async -> Bool {
        guard let web, let cookie, let ends = cookie.expiresDate else { return false }
        let there = await web.cookies().first(where: isOurs)
        let same = there.map(Self.token) == Self.token(cookie)
        if !same || (there?.expiresDate ?? .distantPast) < ends.addingTimeInterval(-24 * 3600) { await web.set(cookie) }
        await shareTrust(web)
        return !same
    }

    /// The page is signed in with this very session: it is the same person, without asking the server.
    public func isShared(with web: WebCookieJar?) async -> Bool {
        let page = await pageToken(web)
        return page != nil && page == credential?.token
    }

    private func pageToken(_ web: WebCookieJar?) async -> String? {
        await web?.cookies().first(where: isOurs).map(Self.token)
    }

    /// The web view has other sites' cookies too, and may have another AIDJ server's.
    private func isOurs(_ cookie: HTTPCookie) -> Bool {
        cookie.name == cookieName && isFromHere(cookie)
    }

    private func isFromHere(_ cookie: HTTPCookie) -> Bool { cookie.domain.lowercased() == server.host?.lowercased() }

    private static func token(_ cookie: HTTPCookie) -> String { cookie.value.removingPercentEncoding ?? cookie.value }
}

extension AIDJSession {
    public enum Settled: Equatable {
        /// The server couldn't be asked: everything is as it was.
        case unreachable
        case same
        /// The web view has another session now: load its page again.
        case pageChanged
    }

    /// For a URLSession task that is signed: a redirect to another address goes on without the sign-in.
    public final class Redirects: NSObject, URLSessionTaskDelegate {
        public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                               newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            var next = request
            if let from = task.originalRequest?.url, let to = request.url, !AIDJSession.same(from, to) {
                for name in ["Authorization", "X-AIDJ-Client", "Cookie"] { next.setValue(nil, forHTTPHeaderField: name) }
            }
            completionHandler(next)
        }
    }

    /// A secret in the iPhone's Keychain, one of each name per server.
    public final class Keychain: SecretStore {
        struct Failure: Error, CustomStringConvertible {
            let status: OSStatus
            var description: String { "Keychain error \(status)" }
        }
        private let item: [CFString: Any]

        public init(server: URL, name: String = "aidj.session") {
            item = [kSecClass: kSecClassGenericPassword, kSecAttrService: name, kSecAttrAccount: server.absoluteString]
        }

        public func load() throws -> Data? {
            var found: CFTypeRef?
            let status = SecItemCopyMatching(item.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
            if status == errSecItemNotFound { return nil }
            guard status == errSecSuccess, let data = found as? Data else { throw Failure(status: status) }
            return data
        }

        public func save(_ secret: Data?) throws {
            var status: OSStatus
            if let secret {
                // Readable while the phone is locked: music starts from the lock screen. Not in backups.
                let values: [CFString: Any] = [kSecValueData: secret, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
                status = SecItemUpdate(item as CFDictionary, values as CFDictionary)
                if status == errSecItemNotFound { status = SecItemAdd(item.merging(values) { $1 } as CFDictionary, nil) }
            } else {
                status = SecItemDelete(item as CFDictionary)
                if status == errSecItemNotFound { status = errSecSuccess }
            }
            guard status == errSecSuccess else { throw Failure(status: status) }
        }
    }
}
