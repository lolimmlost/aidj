import XCTest
@testable import AIDJKit

@available(macOS 12.0, *)
@MainActor
final class AIDJSessionTests: XCTestCase {
    final class Secrets: SecretStore {
        var kept: Data?
        var locked = false { didSet { fails = locked ? errSecInteractionNotAllowed : nil } }
        var fails: OSStatus?
        func load() throws -> Data? { if let fails { throw AIDJSession.Keychain.Failure(status: fails) }; return kept }
        func save(_ secret: Data?) throws { if let fails { throw AIDJSession.Keychain.Failure(status: fails) }; kept = secret }
    }

    /// The web view's cookies, by name, as one server's page has them.
    final class Jar: WebCookieJar {
        var all: [HTTPCookie] = []
        var written = 0
        /// How long WebKit takes to remove one, in milliseconds.
        var slow: UInt64 = 0
        func cookies() async -> [HTTPCookie] { all }
        func set(_ c: HTTPCookie) async { written += 1; all.removeAll { $0.name == c.name && $0.domain == c.domain }; all.append(c) }
        func delete(_ c: HTTPCookie) async {
            try? await Task.sleep(nanoseconds: slow * 1_000_000)
            all.removeAll { $0.name == c.name && $0.domain == c.domain }
        }
    }

    private let cookieName = "__Secure-better-auth.session_token"
    private let secrets = Secrets(), jar = Jar()
    private var defaults: UserDefaults!
    private let suite = "AIDJSessionTests"
    private let now = Date(), day: TimeInterval = 24 * 3600

    override func setUp() async throws {
        FakeAuthServer.reset()
        defaults = UserDefaults(suiteName: suite)
        defaults.removePersistentDomain(forName: suite)
    }
    override func tearDown() async throws { defaults.removePersistentDomain(forName: suite) }

    private func session() -> AIDJSession {
        let s = AIDJSession(server: FakeAuthServer.url, secrets: secrets, defaults: defaults)
        s.client = FakeAuthServer.client()
        return s
    }
    /// A sign-in the server knows, `ago` seconds old.
    @discardableResult
    private func signIn(_ user: String, _ token: String, ago: TimeInterval = 0) -> SignInClient.Session {
        let began = Date(timeIntervalSince1970: (now.timeIntervalSince1970 - ago).rounded())
        let row = FakeAuthServer.Row(user: user, began: began, ends: began.addingTimeInterval(90 * day))
        FakeAuthServer.rows[token] = row
        return .init(account: account(user), token: token, began: row.began, ends: row.ends)
    }
    private func account(_ id: String) -> AIDJSession.Account { .init(id: id, name: id.capitalized, email: "\(id)@aidj.test") }
    /// What the server sets when somebody signs in on the page: good for a day.
    private func pageHas(_ token: String, for seconds: TimeInterval? = nil) {
        let line = "\(cookieName)=\(AIDJSession.escaped(token)); Max-Age=\(Int(seconds ?? day)); Path=/; HttpOnly; Secure; SameSite=None"
        jar.all = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": line], for: FakeAuthServer.url)
    }
    private var pageToken: String? { jar.all.first { $0.name == cookieName }?.value.removingPercentEncoding }

    // MARK: Kept

    func testStaysSignedInAndTellsNobody() async {
        let token = "abcDEF0123.c2ln+bmF0/dXJl="
        let s = session()
        XCTAssertEqual(s.state, .signedOut)
        XCTAssertNil(s.credential)
        await s.signedIn(signIn("ana", token), web: nil)
        XCTAssertEqual(session().state, .signedIn(account("ana")), "after a relaunch")
        XCTAssertEqual(session().credential, s.credential)

        XCTAssertFalse("\(defaults.dictionaryRepresentation())\(UserDefaults.standard.dictionaryRepresentation())".contains("abcDEF0123"))
        var dumped = ""
        dump(s.credential, to: &dumped)
        for text in ["\(String(describing: s.credential))", String(reflecting: s.credential!), dumped, "\(s)", "\(s.state)"] {
            XCTAssertFalse(text.contains("abcDEF0123"), text)
        }
    }

    /// Music starts from the lock screen, but not before the first unlock after a restart. That is not "signed out".
    func testBeforeTheFirstUnlock() async {
        let before = session()
        before.join("queue") { _ in }
        await before.signedIn(signIn("ana", "t.1"), web: nil)
        secrets.locked = true
        let s = session()
        s.join("queue") { XCTFail("\($0): it would be cleared") }
        let settled = await s.settle(web: jar)
        XCTAssertEqual(settled, .unreachable)
        secrets.locked = false
        s.load()
        XCTAssertEqual(s.state, .signedIn(account("ana")))
    }

    /// A build that isn't signed for the Keychain: nothing is kept, but the app is signed in all the same, with the
    /// page's session at each start. That isn't "not unlocked yet", and nobody's things are cleared for it.
    func testWithoutAKeychain() async {
        secrets.fails = errSecMissingEntitlement
        signIn("ana", "page.1")
        pageHas("page.1")
        var changes: [AIDJSession.Change] = []
        for start in 1...2 {
            let s = session()
            s.join("queue") { changes.append($0) }
            XCTAssertEqual(s.state, .signedOut, "start \(start)")
            await s.settle(web: jar)
            XCTAssertEqual(s.state, .signedIn(account("ana")), "start \(start)")
        }
        XCTAssertEqual(changes, [.init(from: nil, to: "ana")])
        signIn("bob", "page.2")
        pageHas("page.2")
        let s = session()
        s.join("queue") { changes.append($0) }
        await s.settle(web: jar)
        XCTAssertEqual(changes.last, .init(from: "ana", to: "bob"))
    }

    // MARK: Only our server

    func testTheSignInGoesToOurServerOnly() async throws {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: nil)
        let who = try XCTUnwrap(s.credential)
        for ours in ["https://aidj.test/api/x?y=1", "https://AIDJ.test:443/", "wss://aidj.test/ws/playback"] {
            XCTAssertEqual(who.headers(for: URL(string: ours)), ["Authorization": "Bearer t.1", "X-AIDJ-Client": "ios"], ours)
        }
        for other in ["http://aidj.test/", "https://aidj.test:8443/", "https://aidj.test.evil.test/", "https://aidj.test@evil.test/", "https://evil.test/?https://aidj.test/",
                      "https://sub.aidj.test/", "file:///aidj.test/song.mp3", "/api/x"] {
            XCTAssertEqual(who.headers(for: URL(string: other)), [:], other)
        }
        XCTAssertEqual(who.headers(for: nil), [:])

        var r = URLRequest(url: URL(string: "https://lyrics.test/")!)
        who.sign(&r)
        XCTAssertNil(r.value(forHTTPHeaderField: "Authorization"))
        r.url = URL(string: "https://aidj.test/api/x")
        who.sign(&r)
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer t.1")
        XCTAssertFalse(r.httpShouldHandleCookies)
    }

    func testARedirectElsewhereGoesWithoutIt() async throws {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: nil)
        var first = URLRequest(url: URL(string: "https://aidj.test/api/x")!)
        s.credential?.sign(&first)
        let task = URLSession.shared.dataTask(with: first) // never started
        for (to, kept) in [("https://aidj.test/login", "Bearer t.1"), ("https://cdn.test/x", nil), ("http://aidj.test/x", nil)] as [(String, String?)] {
            var next = first
            next.url = URL(string: to)
            var got: URLRequest?
            AIDJSession.Redirects().urlSession(.shared, task: task, willPerformHTTPRedirection: HTTPURLResponse(), newRequest: next) { got = $0 }
            XCTAssertEqual(got?.url?.absoluteString, to)
            XCTAssertEqual(got?.value(forHTTPHeaderField: "Authorization"), kept, to)
        }
    }

    // MARK: App and web view

    /// Everyone who uses the app today: signed in on the page, the app has nothing yet.
    func testSignedInOnThePageIsSignedInHere() async {
        signIn("ana", "p+/.1=", ago: 3 * day)
        pageHas("p+/.1=")
        let s = session()
        let settled = await s.settle(web: jar)
        XCTAssertEqual(settled, .same, "the page needn't load again")
        XCTAssertEqual(s.state, .signedIn(account("ana")))
        XCTAssertEqual(s.credential?.token, "p+/.1=")
        // The page's cookie would end tomorrow, as the server doesn't renew it any more. It lasts as long as the session now.
        XCTAssertEqual(jar.all.first?.expiresDate?.timeIntervalSince(now) ?? 0, 87 * day, accuracy: 60)
        XCTAssertEqual(jar.written, 1)
        await s.settle(web: jar)
        XCTAssertEqual(jar.written, 1, "and is then left alone")
    }

    func testSignedInHereIsSignedInOnThePage() async throws {
        let s = session()
        await s.signedIn(signIn("ana", "t+/.1="), web: jar)
        let c = try XCTUnwrap(jar.all.first)
        XCTAssertEqual([c.name, c.value, c.domain, c.path], [cookieName, "t%2B%2F.1%3D", "aidj.test", "/"])
        XCTAssertTrue(c.isSecure && c.isHTTPOnly)
        XCTAssertEqual(c.expiresDate?.timeIntervalSince(now) ?? 0, 90 * day, accuracy: 60)

        jar.all = [] // the page's data was cleared
        let settled = await s.settle(web: jar)
        XCTAssertEqual(settled, .pageChanged)
        XCTAssertEqual(pageToken, "t+/.1=")
    }

    /// What the app keeps for a person goes to a page only when it is signed in as that one.
    func testWhetherThePageHasThisSession() async {
        let s = session()
        func shared() async -> Bool { await s.isShared(with: jar) }
        var same = await shared()
        XCTAssertFalse(same, "nobody here, nobody there: not the same one")
        await s.signedIn(signIn("ana", "t+/.1=", ago: 60), web: jar)
        same = await shared()
        XCTAssertTrue(same)
        signIn("bob", "page.1")
        pageHas("page.1")
        same = await shared()
        XCTAssertFalse(same)
        await s.settle(web: jar)
        same = await shared()
        XCTAssertTrue(same, "bob on both now")
        XCTAssertEqual(FakeAuthServer.paths(), ["get-session", "get-session"], "the server is only asked to settle")
    }

    /// Another AIDJ server's session in the same web view isn't shown to this one, or taken for its own.
    func testAnotherServersCookieIsLeftAlone() async {
        pageHas("t.other")
        jar.all = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": "\(cookieName)=t.other; Path=/; Secure"], for: URL(string: "https://home.test/")!)
        let s = session()
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .signedOut)
        XCTAssertEqual(FakeAuthServer.asked.count, 0)
        await s.signedIn(signIn("ana", "t.1"), web: jar)
        await s.signOut(web: jar)
        XCTAssertEqual(jar.all.map(\.domain), ["home.test"])
    }

    /// Whoever signed in last, wherever: (here, page, who it is then).
    func testTheLastSignInWins() async {
        let hour: TimeInterval = 3600
        for (here, page, winner) in [(2, 1, "bob"), (1, 2, "ana")] as [(Double, Double, String)] {
            FakeAuthServer.reset()
            let s = session()
            await s.signedIn(signIn("ana", "app.1", ago: here * hour), web: nil)
            signIn("bob", "page.1", ago: page * hour)
            pageHas("page.1")
            let settled = await s.settle(web: jar)
            XCTAssertEqual(s.state, .signedIn(account(winner)))
            XCTAssertEqual(pageToken, s.credential?.token)
            XCTAssertEqual(settled, winner == "ana" ? .pageChanged : .same)
        }
    }

    /// Two-factor switched on the security page: the server ends the session and starts another.
    func testThePageGotANewSession() async {
        let s = session()
        await s.signedIn(signIn("ana", "old.1", ago: 60), web: jar)
        var changes = 0, heard: [AIDJSession.State] = []
        s.join("queue") { _ in changes += 1 }
        s.onChange { heard.append($0) }
        changes = 0
        FakeAuthServer.rows["old.1"] = nil
        signIn("ana", "new.1")
        pageHas("new.1")
        let settled = await s.settle(web: jar)
        XCTAssertEqual(settled, .same)
        XCTAssertEqual(s.credential?.token, "new.1")
        XCTAssertEqual(heard, [.signedIn(account("ana"))], "told once, and never that a sign-in is needed")
        XCTAssertEqual(changes, 0)
    }

    func testTheServerDoesntKnowUsAnyMore() async {
        let s = session()
        var changes: [AIDJSession.Change] = []
        await s.signedIn(signIn("ana", "t.1"), web: jar)
        s.join("queue") { changes.append($0) }
        FakeAuthServer.rows = [:]
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .needsSignIn(account("ana")))
        XCTAssertNil(s.credential)
        XCTAssertEqual(session().state, .needsSignIn(account("ana")), "after a relaunch")
        XCTAssertFalse(String(decoding: secrets.kept ?? Data(), as: UTF8.self).contains("t.1"))
        XCTAssertEqual(changes, [.init(from: nil, to: "ana")], "still the same person's phone")

        signIn("ana", "t.2")
        pageHas("t.2") // signs in again, on the page this time
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .signedIn(account("ana")))
        XCTAssertEqual(changes.count, 1)
    }

    /// The app's own session was ended, and the page still has an older one that is good.
    func testAnOlderSessionIsBetterThanNone() async {
        let s = session()
        await s.signedIn(signIn("ana", "app.1"), web: nil)
        FakeAuthServer.rows = [:]
        signIn("ana", "page.1", ago: day)
        pageHas("page.1")
        await s.settle(web: jar)
        XCTAssertEqual(s.credential?.token, "page.1")
    }

    func testNothingChangesWithoutAnAnswer() async {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: nil)
        pageHas("page.1")
        for breakIt in [{ FakeAuthServer.reachable = false }, { FakeAuthServer.reachable = true; FakeAuthServer.replies["get-session"] = .init(status: 502, body: "null") },
                        { FakeAuthServer.replies["get-session"] = .init(body: "<html>Accept our terms</html>") }] {
            breakIt()
            let settled = await s.settle(web: jar)
            XCTAssertEqual(settled, .unreachable)
            XCTAssertEqual(s.state, .signedIn(account("ana")))
            XCTAssertEqual(pageToken, "page.1")
        }
    }

    func testOfflineIsStillSomebody() async {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: nil)
        var heard: [AIDJSession.State] = []
        s.onChange { heard.append($0) }
        s.online = false
        s.online = false
        XCTAssertEqual(s.account, account("ana"))
        s.online = true
        XCTAssertEqual(heard, [.offline(account("ana")), .signedIn(account("ana"))])
    }

    /// An answer about the old sign-in that comes after a new one doesn't count.
    func testSignedInWhileTheServerWasAsked() async {
        let s = session()
        await s.signedIn(signIn("ana", "old.1", ago: 60), web: jar)
        FakeAuthServer.rows = [:]
        let new = signIn("bob", "new.1")
        FakeAuthServer.before = {
            FakeAuthServer.before = {}
            DispatchQueue.main.sync { MainActor.assumeIsolated { _ = Task { await s.signedIn(new, web: self.jar) } } }
            Thread.sleep(forTimeInterval: 0.1)
        }
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .signedIn(account("bob")))
        XCTAssertEqual(pageToken, "new.1")
    }

    /// The page's sign-in form was sent while the server was still asked about the one before.
    func testSignedInOnThePageWhileTheServerWasAsked() async {
        let s = session()
        await s.signedIn(signIn("ana", "app.1", ago: 60), web: jar)
        signIn("bob", "page.1")
        FakeAuthServer.before = {
            FakeAuthServer.before = {}
            DispatchQueue.main.sync { MainActor.assumeIsolated { self.pageHas("page.1") } }
        }
        let settled = await s.settle(web: jar)
        XCTAssertEqual(pageToken, "page.1", "not put back to ana's")
        XCTAssertEqual(settled, .same)
        XCTAssertEqual(s.state, .signedIn(account("bob")))
    }

    /// The page's own Sign out: the server still knew the session when it was asked, the page's cookie is gone when it answers.
    func testSignedOutOnThePageWhileTheServerWasAsked() async {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: jar)
        FakeAuthServer.before = {
            FakeAuthServer.before = { FakeAuthServer.rows = [:] }
            DispatchQueue.main.sync { MainActor.assumeIsolated { self.jar.all = [] } }
        }
        let settled = await s.settle(web: jar)
        XCTAssertNil(pageToken, "not signed in again")
        XCTAssertEqual(settled, .same)
        XCTAssertEqual(s.state, .needsSignIn(account("ana")))
    }

    /// The server still knew the session when it was asked, a moment before it was ended, and the page still has it.
    func testSignedOutWhileTheServerWasAsked() async {
        let s = session()
        jar.slow = 150
        await s.signedIn(signIn("ana", "t.1"), web: jar)
        FakeAuthServer.before = {
            FakeAuthServer.before = { Thread.sleep(forTimeInterval: 0.1) } // and is slow to end it
            DispatchQueue.main.sync { MainActor.assumeIsolated { _ = Task { await s.signOut(web: self.jar) } } }
            Thread.sleep(forTimeInterval: 0.05)
        }
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .signedOut)
        XCTAssertNil(pageToken)
        await s.settle(web: jar)
        XCTAssertEqual(s.state, .signedOut)
    }

    func testAskedOnceForManyAtATime() async {
        let s = session()
        await s.signedIn(signIn("ana", "t.1"), web: jar)
        await withTaskGroup(of: Void.self) { g in // ten covers answered 401
            for _ in 0..<10 { g.addTask { await s.settle(web: self.jar) } }
        }
        XCTAssertEqual(FakeAuthServer.paths(), ["get-session"])
    }

    func testSigningOut() async {
        for connected in [true, false] {
            let s = session()
            await s.signedIn(signIn("ana", "t.1"), web: jar)
            FakeAuthServer.reachable = connected
            await s.signOut(web: jar)
            XCTAssertEqual(s.state, .signedOut)
            XCTAssertNil(secrets.kept)
            XCTAssertNil(pageToken)
            XCTAssertEqual(FakeAuthServer.rows.isEmpty, connected, "without a connection the server isn't told")
            FakeAuthServer.reset()
        }
    }

    // MARK: The account changed

    private let trusted = Secrets(), trustName = "__Secure-better-auth.trust_device"
    /// The app after a relaunch.
    private func phone() -> AIDJSession {
        let s = AIDJSession(server: FakeAuthServer.url, secrets: secrets, trusted: trusted, defaults: defaults)
        s.client = FakeAuthServer.client()
        return s
    }
    private func trust(_ cookie: String, _ user: String = "ana", days: Double = 30) -> SignInClient.Trust {
        .init(email: "\(user)@aidj.test", cookie: cookie, ends: Date().addingTimeInterval(days * day))
    }
    /// What goes along with the password after a relaunch.
    private func sent(_ email: String = "ana@aidj.test") async throws -> String? {
        _ = try await phone().signIn(email: email, password: "p")
        return FakeAuthServer.asked.last?.value(forHTTPHeaderField: "Cookie")
    }
    /// The server lets `user` in by the password, and may have a new trust for them.
    private func passwordIsEnough(_ user: String = "ana", trust: String? = nil) {
        var headers = ["set-auth-token": "t.1"]
        if let trust { headers["Set-Cookie"] = "\(trust); Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=None" }
        FakeAuthServer.replies["email"] = .init(headers: headers, body: #"{"user":\#(FakeAuthServer.user(user))}"#)
    }

    func testATrustedPhoneNeedsNoCode() async throws {
        passwordIsEnough()

        var first = signIn("ana", "t.1"), s = phone()
        first.trust = trust("t=1")
        await s.signedIn(first, web: nil)
        await s.signOut(web: nil)
        var cookie = try await sent(" Ana@aidj.test\n")
        XCTAssertEqual(cookie, "t=1", "signing out leaves it, as in a browser")
        cookie = try await sent("bob@aidj.test")
        XCTAssertNil(cookie, "somebody else")

        var second = signIn("ana", "t.2")
        second.trust = trust("t=2") // the server gives a new one each time
        s = phone()
        await s.signedIn(second, web: nil)
        await s.signedIn(signIn("ana", "t.3"), web: nil) // a sign-in without one leaves it
        cookie = try await sent()
        XCTAssertEqual(cookie, "t=2")

        FakeAuthServer.replies["email"] = .init(headers: ["Set-Cookie": "better-auth.two_factor=x.y; Path=/"], body: #"{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}"#)
        cookie = try await sent()
        XCTAssertEqual(cookie, "t=2")
        XCTAssertNil(trusted.kept, "the server asked all the same: it's no good any more")

        trusted.kept = try JSONEncoder().encode(["ana@aidj.test": trust("t=3", days: -1)])
        cookie = try await sent()
        XCTAssertNil(cookie, "the 30 days are over")
        trusted.fails = errSecMissingEntitlement
        cookie = try await sent()
        XCTAssertNil(cookie, "no Keychain: a code, but no error")
    }

    func testAppAndPageTrustThePhoneTogether() async throws {
        passwordIsEnough()
        var pageTrust: String? { jar.all.first { $0.name == trustName }.map { "\($0.name)=\($0.value)" } }
        var first = signIn("ana", "t.1")
        first.trust = trust("\(trustName)=mac!one.Zm9v%3D")
        await phone().signedIn(first, web: jar)
        XCTAssertEqual(pageTrust, "\(trustName)=mac!one.Zm9v%3D", "as it came")
        let ends = try XCTUnwrap(jar.all.first { $0.name == trustName }?.expiresDate)
        XCTAssertEqual(ends.timeIntervalSinceNow, 30 * day, accuracy: 5)

        // Out and in again on the page: that one is used up, and the page has the next.
        try await Task.sleep(nanoseconds: 1_100_000_000)
        signIn("ana", "t.2")
        pageHas("t.2")
        jar.all += HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": "\(trustName)=mac!two; Max-Age=2592000; Path=/; HttpOnly; Secure"], for: FakeAuthServer.url)
        await phone().settle(web: jar)
        var cookie = try await sent()
        XCTAssertEqual(cookie, "\(trustName)=mac!two")

        // Somebody else on the same phone, who wants a code every time: neither gets the other's.
        await phone().signedIn(signIn("bob", "t.3"), web: jar)
        cookie = try await sent("bob@aidj.test")
        XCTAssertNil(cookie)
        // And with one of their own: both keep theirs.
        var bob = signIn("bob", "t.4")
        bob.trust = trust("\(trustName)=mac!bob", "bob")
        await phone().signedIn(bob, web: jar)
        XCTAssertEqual(pageTrust, "\(trustName)=mac!bob")
        cookie = try await sent("bob@aidj.test")
        XCTAssertEqual(cookie, "\(trustName)=mac!bob")
        cookie = try await sent()
        XCTAssertEqual(cookie, "\(trustName)=mac!two")
    }

    func testTheNextTrustIsKeptWhateverComesOfTheSignIn() async throws {
        var first = signIn("ana", "t.1")
        first.trust = trust("\(trustName)=mac!one")
        await phone().signedIn(first, web: nil)
        // The server throws the old one away as it answers. Cancel is tapped before that.
        passwordIsEnough(trust: "\(trustName)=mac!two")
        let app = phone(), attempt = Task { _ = try await app.signIn(email: "ana@aidj.test", password: "p") }
        attempt.cancel()
        _ = await attempt.result
        passwordIsEnough()
        let cookie = try await sent()
        XCTAssertEqual(cookie, "\(trustName)=mac!two")
    }

    func testADeletedAppTrustsNobody() async throws {
        passwordIsEnough()
        var first = signIn("ana", "t.1")
        first.trust = trust("\(trustName)=mac!one")
        await phone().signedIn(first, web: nil)
        XCTAssertNotNil(trusted.kept)
        defaults.removePersistentDomain(forName: suite) // installed again: the Keychain is still there
        let cookie = try await sent()
        XCTAssertNil(cookie)
    }

    func testEachOwnerIsToldOnceAndNobodyIsSignedInMeanwhile() async {
        let s = session()
        var queue: [AIDJSession.Change] = [], outbox: String? = "?"
        s.join("queue") { queue.append($0); XCTAssertNil(s.credential); XCTAssertNil(s.account) }
        XCTAssertEqual(queue, [], "nobody then, nobody now")
        await s.signedIn(signIn("ana", "a.1"), web: nil)
        s.join("outbox") { outbox = $0.to }
        XCTAssertEqual(outbox, "ana", "joined later")
        XCTAssertEqual(s.credential?.account, "ana")
        await s.signedIn(signIn("ana", "a.2"), web: nil)
        await s.signedIn(signIn("bob", "b.1"), web: nil)
        await s.signOut(web: nil)
        await s.signedIn(signIn("ana", "a.3"), web: nil)
        XCTAssertEqual(queue, [.init(from: nil, to: "ana"), .init(from: "ana", to: "bob"), .init(from: "bob", to: nil), .init(from: nil, to: "ana")])
        XCTAssertEqual(outbox, "ana")
    }

    /// The app is killed between signing in and an owner that hadn't been told: it's told at the next launch.
    func testAChangeTheAppDidntSurvive() async {
        let first = session()
        first.join("queue") { _ in }
        first.join("likes") { _ in }
        await first.signedIn(signIn("ana", "a.1"), web: nil)
        await session().signedIn(signIn("bob", "b.1"), web: nil) // kept, but nobody had joined yet

        let next = session()
        var told: [String: AIDJSession.Change] = [:]
        next.join("queue") { told["queue"] = $0; XCTAssertNil(next.credential) }
        next.join("new in this version") { told["new"] = $0 }
        XCTAssertEqual(told, ["queue": .init(from: "ana", to: "bob"), "new": .init(from: nil, to: "bob")])
        told = [:]
        session().join("queue") { told["queue"] = $0 }
        XCTAssertEqual(told, [:], "once")
    }
}
