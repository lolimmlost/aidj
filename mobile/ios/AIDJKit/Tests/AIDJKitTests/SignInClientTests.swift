import XCTest
@testable import AIDJKit

/// Better Auth as the app sees it: sessions by token, and answers copied from the real one
/// (src/lib/auth/__tests__/app-sign-in.test.ts runs that).
final class FakeAuthServer: URLProtocol {
    struct Row { var user: String, began: Date, ends = Date().addingTimeInterval(90 * 24 * 3600) }
    struct Reply { var status = 200, headers: [String: String] = [:], body = "null" }

    static let url = URL(string: "https://aidj.test/")!
    static var rows: [String: Row] = [:]
    static var reachable = true
    /// Runs before each answer, on another thread.
    static var before: () -> Void = {}
    /// Answers by the end of the path, instead of the ones below.
    static var replies: [String: Reply] = [:]
    static var asked: [URLRequest] = []
    static func paths() -> [String] { asked.map { $0.url!.lastPathComponent } }

    static func reset() { (rows, reachable, before, replies, asked) = ([:], true, {}, [:], []) }

    @available(macOS 12.0, *)
    static func client() -> SignInClient {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [FakeAuthServer.self]
        return SignInClient(server: url, device: "AIDJ/1 (iPhone; iOS 18.1)", transport: URLSession(configuration: c))
    }

    static func user(_ id: String) -> String { #"{"id":"\#(id)","name":"\#(id.capitalized)","email":"\#(id)@aidj.test","twoFactorEnabled":false}"# }

    private func reply() -> Reply {
        let path = request.url!.lastPathComponent
        if let r = Self.replies[path] { return r }
        let token = request.value(forHTTPHeaderField: "Authorization")?.replacingOccurrences(of: "Bearer ", with: "") ?? ""
        switch path {
        case "get-session":
            guard let row = Self.rows[token] else { return Reply() }
            let f = ISO8601DateFormatter()
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let session = #"{"id":"s","token":"not signed","createdAt":"\#(f.string(from: row.began))","expiresAt":"\#(f.string(from: row.ends))"}"#
            return Reply(body: #"{"session":\#(session),"user":\#(Self.user(row.user))}"#)
        case "sign-out":
            Self.rows[token] = nil
            return Reply(body: #"{"success":true}"#)
        default: return Reply(status: 404, body: "")
        }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        var r = request
        if let s = request.httpBodyStream { // where URLSession puts the body for a URLProtocol
            s.open()
            var bytes = [UInt8](repeating: 0, count: 4096)
            let n = s.read(&bytes, maxLength: bytes.count)
            r.httpBody = Data(bytes.prefix(max(0, n)))
        }
        Self.asked.append(r)
        Self.before()
        guard Self.reachable else { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)); return }
        let a = reply()
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: a.status, httpVersion: nil, headerFields: a.headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(a.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@available(macOS 12.0, *)
final class SignInClientTests: XCTestCase {
    private let client = FakeAuthServer.client()
    private let token = "abcDEF0123.c2ln+bmF0/dXJl="

    override func setUp() { FakeAuthServer.reset() }

    func testAGuestOfTheDemo() async throws {
        FakeAuthServer.replies["guest"] = .init(headers: ["Set-Auth-Token": token], body: #"{"ok":true,"user":\#(FakeAuthServer.user("g1"))}"#)
        let s = try await client.guest()
        XCTAssertEqual([s.account.id, s.token], ["g1", token])
        XCTAssertEqual(FakeAuthServer.asked.map { $0.url!.path }, ["/api/demo/guest"])
        XCTAssertEqual(FakeAuthServer.asked[0].httpMethod, "POST")
        FakeAuthServer.replies["guest"] = .init(status: 503, body: #"{"code":"DEMO_FULL","error":"x"}"#)
        do { _ = try await client.guest(); XCTFail("no guest") } catch { XCTAssertEqual((error as? SignInClient.Failure)?.words, "The demo is full for today. Come back tomorrow.") }
    }

    private func failure(_ run: () async throws -> Void) async -> SignInClient.Failure? {
        do { try await run(); return nil } catch { return error as? SignInClient.Failure }
    }

    private var signedIn: FakeAuthServer.Reply {
        .init(headers: ["set-auth-token": token, "Date": "Tue, 22 Dec 2026 12:00:00 GMT"], body: #"{"redirect":false,"token":"abcDEF0123","user":\#(FakeAuthServer.user("ana"))}"#)
    }

    func testAPassword() async throws {
        FakeAuthServer.replies["email"] = signedIn
        guard case let .signedIn(s) = try await client.signIn(email: " ana@aidj.test\n", password: " pass word ") else { return XCTFail("a code was asked for") }
        XCTAssertEqual(s.account, .init(id: "ana", name: "Ana", email: "ana@aidj.test"))
        XCTAssertEqual(s.token, token)
        XCTAssertEqual(s.began, Date(timeIntervalSince1970: 1_797_940_800), "the server's clock")

        let r = try XCTUnwrap(FakeAuthServer.asked.first)
        XCTAssertEqual(r.url?.absoluteString, "https://aidj.test/api/auth/sign-in/email")
        XCTAssertEqual(try JSONSerialization.jsonObject(with: r.httpBody ?? Data()) as? [String: String], ["email": "ana@aidj.test", "password": " pass word "])
        XCTAssertEqual(r.value(forHTTPHeaderField: "X-AIDJ-Client"), "ios")
        XCTAssertEqual(r.value(forHTTPHeaderField: "User-Agent"), "AIDJ/1 (iPhone; iOS 18.1)")
        for absent in ["Origin", "Cookie", "Authorization"] { XCTAssertNil(r.value(forHTTPHeaderField: absent), absent) }
    }

    func testThenACode() async throws {
        let cookies = "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None, "
            + "__Secure-better-auth.two_factor=2fa-Xy.Zm9v%2BYg%3D%3D; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=None"
        FakeAuthServer.replies["email"] = .init(headers: ["Set-Cookie": cookies], body: #"{"twoFactorRedirect":true,"twoFactorMethods":["totp","otp"]}"#)
        guard case let .needsCode(challenge) = try await client.signIn(email: "a", password: "b") else { return XCTFail("signed in without a code") }
        XCTAssertEqual(challenge.methods, [.authenticator, .email, .backup])

        FakeAuthServer.replies["send-otp"] = .init(body: #"{"status":true}"#)
        try await client.emailCode(for: challenge)
        for (method, path) in [(SignInClient.Method.authenticator, "verify-totp"), (.email, "verify-otp"), (.backup, "verify-backup-code")] {
            FakeAuthServer.replies[path] = signedIn
            let s = try await client.enter("123456", by: method, for: challenge)
            XCTAssertEqual(s.token, token)
            XCTAssertEqual(try JSONSerialization.jsonObject(with: FakeAuthServer.asked.last?.httpBody ?? Data()) as? [String: String], ["code": "123456"])
        }
        XCTAssertEqual(FakeAuthServer.paths(), ["email", "send-otp", "verify-totp", "verify-otp", "verify-backup-code"])
        for r in FakeAuthServer.asked.dropFirst() {
            XCTAssertEqual(r.value(forHTTPHeaderField: "Cookie"), "__Secure-better-auth.two_factor=2fa-Xy.Zm9v%2BYg%3D%3D", "as it came")
            XCTAssertEqual(r.value(forHTTPHeaderField: "Referer"), "https://aidj.test/")
            XCTAssertNil(r.value(forHTTPHeaderField: "Origin"))
        }
    }

    func testDontAskAgainOnThisDevice() async throws {
        FakeAuthServer.replies["email"] = .init(headers: ["Set-Cookie": "better-auth.two_factor=x.y; Path=/"], body: #"{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}"#)
        guard case let .needsCode(challenge) = try await client.signIn(email: "ana@aidj.test", password: "b") else { return XCTFail("signed in") }
        var reply = signedIn
        reply.headers["Set-Cookie"] = "__Secure-better-auth.trust_device=mac!id.Zm9v%3D; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=None"
        FakeAuthServer.replies["verify-totp"] = reply
        let s = try await client.enter("123456", by: .authenticator, for: challenge, trust: true)
        let body = try JSONSerialization.jsonObject(with: FakeAuthServer.asked.last?.httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(body?["trustDevice"] as? Bool, true)
        let trust = try XCTUnwrap(s.trust)
        XCTAssertEqual(trust.ends.timeIntervalSinceNow, 30 * 24 * 3600, accuracy: 5)
        XCTAssertTrue(trust.isGood(for: "Ana@AIDJ.test"))
        XCTAssertFalse(trust.isGood(for: "bob@aidj.test"))

        FakeAuthServer.replies["email"] = signedIn
        guard case let .signedIn(next) = try await client.signIn(email: "ana@aidj.test", password: "b", trust: trust) else { return XCTFail("a code was asked for") }
        XCTAssertNil(next.trust, "this server gave no new one")
        let r = try XCTUnwrap(FakeAuthServer.asked.last)
        XCTAssertEqual(r.value(forHTTPHeaderField: "Cookie"), "__Secure-better-auth.trust_device=mac!id.Zm9v%3D", "as it came")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Referer"), "https://aidj.test/")

        var dumped = ""
        dump(s, to: &dumped)
        for text in ["\(trust)", String(reflecting: trust), dumped] { XCTAssertFalse(text.contains("mac!id"), text) }
    }

    func testAnAccountWithEmailCodesOnlyHasNoBackupCodes() async throws {
        FakeAuthServer.replies["email"] = .init(headers: ["Set-Cookie": "better-auth.two_factor=x.y; Path=/"], body: #"{"twoFactorRedirect":true,"twoFactorMethods":["otp"]}"#)
        guard case let .needsCode(c) = try await client.signIn(email: "a", password: "b") else { return XCTFail("signed in") }
        XCTAssertEqual(c.methods, [.email])
    }

    func testWhatPeopleTypeAsACode() {
        XCTAssertEqual(SignInClient.Method.authenticator.code(from: " 123 456"), "123456")
        XCTAssertEqual(SignInClient.Method.email.code(from: "123-456"), "123456")
        XCTAssertEqual(SignInClient.Method.backup.code(from: "aB3de-FGh1j\n"), "aB3de-FGh1j")
        XCTAssertEqual(SignInClient.Method.backup.code(from: "aB3deFGh1j"), "aB3de-FGh1j")
        for short in ["", "12345", "1234567"] { XCTAssertNil(SignInClient.Method.email.code(from: short), short) }
        XCTAssertNil(SignInClient.Method.backup.code(from: "123456"))
    }

    func testWhyItDidntWork() async {
        let cases: [(Int, String?, SignInClient.Method?, String, SignInClient.Failure.Then)] = [
            (401, "INVALID_EMAIL_OR_PASSWORD", nil, "Wrong email or password", .tryAgain),
            (400, "INVALID_EMAIL", nil, "email address", .tryAgain),
            (401, "INVALID_CODE", .authenticator, "authenticator", .tryAgain),
            (401, "INVALID_CODE", .email, "newest email", .tryAgain),
            (401, "INVALID_BACKUP_CODE", .backup, "backup code", .tryAgain),
            (400, "OTP_HAS_EXPIRED", .email, "expired", .tryAgain),
            (400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", .email, "Send a new one", .tryAgain),
            (400, "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", .authenticator, "password again", .startOver),
            (429, "ACCOUNT_TEMPORARILY_LOCKED", .email, "15 minutes", .startOver),
            (401, "INVALID_TWO_FACTOR_COOKIE", .email, "password again", .startOver),
            (403, "BANNED_USER", nil, "blocked", .tryAgain),
            (429, nil, nil, "few seconds", .tryAgain),
            (502, nil, nil, "502", .tryAgain),
            (403, "SOMETHING_NEW", nil, "SOMETHING_NEW", .tryAgain),
        ]
        for (status, code, method, words, then) in cases {
            let f = SignInClient.failure(status, code: code, by: method)
            XCTAssertTrue(f.words.contains(words) && f.words.hasSuffix("."), "\(code ?? "\(status)"): \(f.words)")
            XCTAssertEqual(f.then, then, code ?? "")
            XCTAssertEqual(f.localizedDescription, f.words)
        }
        // as it comes: with the server's JSON, without a connection, and from a hotel's login page
        FakeAuthServer.replies["email"] = .init(status: 401, body: #"{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}"#)
        let wrong = await failure { _ = try await client.signIn(email: "a", password: "b") }
        XCTAssertEqual(wrong?.words, "Wrong email or password.")
        FakeAuthServer.replies["email"] = .init(body: "<html>Welcome to the hotel</html>")
        let hotel = await failure { _ = try await client.signIn(email: "a", password: "b") }
        XCTAssertEqual(hotel, .odd)
        FakeAuthServer.reachable = false
        let offline = await failure { _ = try await client.signIn(email: "a", password: "b") }
        XCTAssertEqual(offline, .noAnswer)
    }

    func testAServerWithoutTheTokenSaysSo() async {
        var old = signedIn
        old.headers = [:]
        FakeAuthServer.replies["email"] = old
        let f = await failure { _ = try await client.signIn(email: "a", password: "b") }
        XCTAssertEqual(f, .noToken)
    }

    /// Nil only when the server says so: anything else would sign people out for a broken connection.
    func testWhoseSession() async throws {
        let none = try await client.session(token)
        XCTAssertNil(none)
        FakeAuthServer.rows[token] = .init(user: "ana", began: Date(timeIntervalSince1970: 1000), ends: Date(timeIntervalSince1970: 2000.5))
        let one = try await client.session(token)
        XCTAssertEqual(one, .init(account: .init(id: "ana", name: "Ana", email: "ana@aidj.test"), token: token,
                                  began: Date(timeIntervalSince1970: 1000), ends: Date(timeIntervalSince1970: 2000.5)))
        XCTAssertEqual(FakeAuthServer.asked.last?.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        for reply in [FakeAuthServer.Reply(body: "<html>"), .init(body: ""), .init(body: "{}"), .init(status: 502, body: "null"), .init(status: 401, body: "null")] {
            FakeAuthServer.replies["get-session"] = reply
            let f = await failure { _ = try await client.session(token) }
            XCTAssertNotNil(f, "\(reply)")
        }
    }

    func testPrintsWithoutTheToken() {
        let s = SignInClient.Session(account: .init(id: "ana", name: "Ana", email: nil), token: token, began: Date(), ends: Date())
        var dumped = ""
        dump(SignInClient.Step.signedIn(s), to: &dumped)
        for text in ["\(s)", String(reflecting: s), dumped] { XCTAssertFalse(text.contains("abcDEF0123"), text) }
    }
}
