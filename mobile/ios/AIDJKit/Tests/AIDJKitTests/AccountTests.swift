import XCTest
@testable import AIDJKit

/// The account page's questions, and what the app makes of the answers. The answers are the real server's:
/// src/lib/auth/__tests__/app-sign-in.test.ts asks it the same.
@available(macOS 12.0, *)
@MainActor
final class AccountTests: XCTestCase {
    private let client = FakeAuthServer.client()
    private let token = "abcDEF0123.c2ln+bmF0/dXJl="
    private lazy var who = AIDJSession.Credential(account: "ana", token: token, server: FakeAuthServer.url)

    override func setUp() async throws { FakeAuthServer.reset() }

    private func failure(_ run: () async throws -> Void) async -> String? {
        do { try await run(); return nil } catch { return (error as? SignInClient.Failure)?.words ?? "\(error)" }
    }
    private var body: [String: Any] { (FakeAuthServer.asked.last?.httpBody).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:] }

    func testAboutAndName() async throws {
        FakeAuthServer.rows[token] = .init(user: "ana", began: Date())
        let about = try await client.about(who)
        XCTAssertEqual(about, .init(name: "Ana", email: "ana@aidj.test", twoFactor: false))
        FakeAuthServer.replies["update-user"] = .init(body: #"{"status":true}"#)
        try await client.rename(who, to: "Ana B")
        XCTAssertEqual(body["name"] as? String, "Ana B")
        XCTAssertEqual(FakeAuthServer.asked.last?.value(forHTTPHeaderField: "Authorization"), "Bearer \(token)")
        FakeAuthServer.rows = [:]
        let words = await failure { _ = try await self.client.about(self.who) }
        XCTAssertEqual(words, "You aren't signed in any more.")
    }

    func testANewPassword() async throws {
        FakeAuthServer.replies["change-password"] = .init(status: 400, body: #"{"code":"INVALID_PASSWORD","message":"Invalid password"}"#)
        let words = await failure { _ = try await self.client.changePassword(self.who, from: "a", to: "another horse", endOthers: true) }
        XCTAssertEqual(words, "That isn't your password.")
        FakeAuthServer.replies["change-password"] = .init(body: #"{"token":null,"user":\#(FakeAuthServer.user("ana"))}"#)
        var next = try await client.changePassword(who, from: "a", to: "another horse", endOthers: false)
        XCTAssertNil(next, "the same session goes on")
        XCTAssertEqual(body["revokeOtherSessions"] as? Bool, false)
        FakeAuthServer.replies["change-password"] = .init(headers: ["Set-Auth-Token": "new.1"], body: #"{"token":"new","user":\#(FakeAuthServer.user("ana"))}"#)
        next = try await client.changePassword(who, from: "a", to: "another horse", endOthers: true)
        XCTAssertEqual(next?.token, "new.1")
    }

    func testDevices() async throws {
        func row(_ id: String, _ token: String, _ agent: String, _ used: String) -> String { #"{"id":"\#(id)","token":"\#(token)","userAgent":"\#(agent)","updatedAt":"\#(used)"}"# }
        FakeAuthServer.replies["list-sessions"] = .init(body: "[" + [
            row("1", "old", "Mozilla/5.0 (Windows NT 10.0) Firefox/145.0", "2026-12-01T10:00:00.000Z"),
            row("2", "abcDEF0123", "AIDJ/1.0 (iPhone; iOS 18.1)", "2026-12-20T10:00:00.000Z"),
            row("3", "mac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18 Safari/605", "2026-12-26T10:00:00.000Z"),
        ].joined(separator: ",") + "]")
        let all = try await client.devices(who)
        XCTAssertEqual(all.map(\.name), ["AIDJ app · iPhone", "Safari · Mac", "Firefox · Windows"])
        XCTAssertEqual(all.map(\.isThis), [true, false, false])
        FakeAuthServer.replies["revoke-session"] = .init(body: #"{"status":true}"#)
        try await client.end(all[1], who)
        XCTAssertEqual(body["token"] as? String, "mac")
    }

    func testTwoStepVerification() async throws {
        FakeAuthServer.replies["enable"] = .init(body: #"{"method":"totp","totpURI":"otpauth://totp/AIDJ:ana%40aidj.test?secret=ABC234&issuer=AIDJ&digits=6&period=30","backupCodes":["aaaaa-bbbbb","ccccc-ddddd"]}"#)
        let setup = try await client.beginTwoFactor(who, password: "p")
        XCTAssertEqual(setup.key, "ABC234")
        XCTAssertEqual(setup.address.scheme, "otpauth")
        XCTAssertEqual(setup.backupCodes.count, 2)
        XCTAssertEqual(body["method"] as? String, "totp")
        FakeAuthServer.replies["verify-totp"] = .init(headers: ["Set-Auth-Token": "on.1"], body: #"{"token":"on","user":\#(FakeAuthServer.user("ana"))}"#)
        let on = try await client.finishTwoFactor(who, code: "123456")
        XCTAssertEqual(on?.token, "on.1")
        // Turned off, the answer has no name in it: the new session is asked for.
        FakeAuthServer.rows["off.1"] = .init(user: "ana", began: Date())
        FakeAuthServer.replies["disable"] = .init(headers: ["Set-Auth-Token": "off.1"], body: #"{"status":true}"#)
        let off = try await client.endTwoFactor(who, password: "p")
        XCTAssertEqual(off?.token, "off.1")
        XCTAssertEqual(off?.account.id, "ana")
        FakeAuthServer.replies["generate-backup-codes"] = .init(body: #"{"status":true,"backupCodes":["x"]}"#)
        let codes = try await client.newBackupCodes(who, password: "p")
        XCTAssertEqual(codes, ["x"])
    }

    func testBeforeSigningIn() async throws {
        FakeAuthServer.replies["request-password-reset"] = .init(body: #"{"status":true}"#)
        try await client.forgotPassword(email: " ana@aidj.test ")
        XCTAssertEqual(body["email"] as? String, "ana@aidj.test")
        FakeAuthServer.replies["email"] = .init(headers: ["Set-Auth-Token": "b.1"], body: #"{"token":"b","user":\#(FakeAuthServer.user("bob"))}"#)
        let made = try await client.createAccount(name: "Bob ", email: "bob@aidj.test", password: "correct horse")
        XCTAssertEqual(made.account.id, "bob")
        XCTAssertEqual(body["name"] as? String, "Bob")
        FakeAuthServer.replies["email"] = .init(status: 403, body: #"{"code":"X","message":"This server is invite-only."}"#)
        let words = await failure { _ = try await self.client.createAccount(name: "Cleo", email: "cleo@aidj.test", password: "correct horse") }
        XCTAssertEqual(words, "This server is invite-only.", "its own words")
    }

    func testInvites() async throws {
        FakeAuthServer.replies["get-session"] = .init(body: #"{"session":{},"user":{"id":"ana","name":"Ana","email":"ana@aidj.test","role":"admin"}}"#)
        let about = try await client.about(who)
        XCTAssertTrue(about.isAdmin)
        FakeAuthServer.replies["invites"] = .init(body: #"{"data":{"inviteOnly":true,"invites":[{"id":"i1","email":"bob@aidj.test","invitedAt":"2026-12-28T18:00:00.000Z","joinedAt":null},{"id":"i2","email":"cleo@aidj.test","invitedAt":"2026-12-01T18:00:00.000Z","joinedAt":"2026-12-02T18:00:00.000Z"},{"id":null,"email":"fixed@aidj.test","invitedAt":null,"joinedAt":null}]}}"#)
        let all = try await client.invites(who)
        XCTAssertTrue(all.inviteOnly)
        XCTAssertEqual(all.all.map(\.canTakeBack), [true, false, false])
        XCTAssertNotNil(all.all[1].joined)
        try await client.takeBack(all.all[0], who)
        let asked = try XCTUnwrap(FakeAuthServer.asked.last)
        XCTAssertEqual([asked.httpMethod, asked.url?.absoluteString], ["DELETE", "https://aidj.test/api/admin/invites?id=i1"])
        FakeAuthServer.replies["invites"] = .init(body: #"{"data":{"emailed":false,"link":"https://aidj.test/signup?email=bob%40aidj.test"}}"#)
        let made = try await client.invite(who, email: " bob@aidj.test ")
        XCTAssertEqual(made, .init(email: "bob@aidj.test", link: URL(string: "https://aidj.test/signup?email=bob%40aidj.test")!, emailed: false))
        XCTAssertEqual(body["email"] as? String, "bob@aidj.test")
        FakeAuthServer.replies["invites"] = .init(status: 409, body: #"{"message":"There is an account with this email already."}"#)
        let words = await failure { _ = try await self.client.invite(self.who, email: "ana@aidj.test") }
        XCTAssertEqual(words, "There is an account with this email already.")
    }

    func testAskForACodeAgain() async throws {
        final class Kept: SecretStore { var data: Data?; func load() throws -> Data? { data }; func save(_ d: Data?) throws { data = d } }
        let suite = "AccountTests", defaults = UserDefaults(suiteName: suite)!, jar = AIDJSessionTests.Jar(), trusted = Kept()
        defaults.removePersistentDomain(forName: suite)
        let session = AIDJSession(server: FakeAuthServer.url, secrets: Kept(), trusted: trusted, defaults: defaults)
        session.client = client
        let ends = Date().addingTimeInterval(30 * 24 * 3600)
        var signedIn = SignInClient.Session(account: .init(id: "ana", name: "Ana", email: "ana@aidj.test"), token: token, began: Date(), ends: ends)
        signedIn.trust = .init(email: "ana@aidj.test", cookie: "__Secure-better-auth.trust_device=a!b", ends: ends)
        await session.signedIn(signedIn, web: jar)
        XCTAssertEqual(session.trustedUntil, ends)
        XCTAssertEqual(jar.all.count, 2)
        await session.forgetTrust(web: jar)
        XCTAssertNil(session.trustedUntil)
        XCTAssertEqual(jar.all.map(\.name), ["__Secure-better-auth.session_token"])
        XCTAssertNotNil(session.credential, "still signed in")
        defaults.removePersistentDomain(forName: suite)
    }
}
