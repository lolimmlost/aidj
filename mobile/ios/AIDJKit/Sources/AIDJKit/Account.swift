import Foundation

/// What somebody can do about their account: what the web has in Settings > Profile and Security, and before signing in,
/// a new account or a new password. `who` is the app's sign-in (AIDJSession).
@available(iOS 15.0, macOS 12.0, *)
extension SignInClient {
    public struct About: Equatable, Sendable {
        public let name: String, email: String
        /// Signing in takes a code as well.
        public let twoFactor: Bool
        /// Runs this server: may invite people.
        public var isAdmin = false
    }

    public func about(_ who: AIDJSession.Credential) async throws -> About {
        let a = try await ask("get-session", token: who.token)
        guard let account = a.account, let u = a.json["user"] as? [String: Any] else { throw a.isNull ? Failure("You aren't signed in any more.") : Failure.odd }
        return About(name: account.name, email: account.email ?? "", twoFactor: u["twoFactorEnabled"] as? Bool ?? false, isAdmin: u["role"] as? String == "admin")
    }

    public func rename(_ who: AIDJSession.Credential, to name: String) async throws {
        _ = try await post("update-user", ["name": name], token: who.token)
    }

    /// `endOthers`: every other device has to sign in again. This one then goes on with the session this gives.
    public func changePassword(_ who: AIDJSession.Credential, from old: String, to new: String, endOthers: Bool) async throws -> Session? {
        try await next(try await post("change-password", ["currentPassword": old, "newPassword": new, "revokeOtherSessions": endOthers], token: who.token))
    }

    /// Some of these end the session and begin another one: that has to be kept, or the app is signed out.
    private func next(_ a: Answer) async throws -> Session? {
        guard let token = a.http.value(forHTTPHeaderField: "Set-Auth-Token") else { return nil }
        return a.account == nil ? try await session(token) : try session(from: a)
    }

    // MARK: Devices

    public struct Device: Identifiable, Equatable, Sendable {
        /// Ends its session. Not for a log.
        let token: String
        public let id: String
        /// "Safari · iPhone", as the web names them.
        public let name: String
        public let used: Date?
        public let isThis: Bool
    }

    /// The devices that are signed in: this one first, then the last used.
    public func devices(_ who: AIDJSession.Credential) async throws -> [Device] {
        try await ask("list-sessions", token: who.token).list.compactMap { s -> Device? in
            guard let token = s["token"] as? String, let id = s["id"] as? String else { return nil }
            // The app's own is signed: the token, a dot, and the signature.
            return Device(token: token, id: id, name: Self.name(of: s["userAgent"] as? String ?? ""), used: Self.date(s["updatedAt"]), isThis: who.token.hasPrefix(token + ".") || who.token == token)
        }.sorted { ($0.isThis ? 0 : 1, $1.used ?? .distantPast) < ($1.isThis ? 0 : 1, $0.used ?? .distantPast) }
    }

    public func end(_ device: Device, _ who: AIDJSession.Credential) async throws {
        _ = try await post("revoke-session", ["token": device.token], token: who.token)
    }

    public func endOthers(_ who: AIDJSession.Credential) async throws {
        _ = try await post("revoke-other-sessions", [:], token: who.token)
    }

    /// As src/components/settings/SessionsSection.tsx has it.
    static func name(of agent: String) -> String {
        func first(_ of: [(String, String)], _ other: String) -> String { of.first { agent.range(of: $0.0, options: .regularExpression) != nil }?.1 ?? other }
        let system = first([("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Mac OS X|Macintosh", "Mac"), ("Windows", "Windows"), ("Linux|X11", "Linux")], "Unknown device")
        let app = first([("^AIDJ/", "AIDJ app"), ("Edg/", "Edge"), ("OPR/|Opera|OPT/", "Opera"), ("Firefox/|FxiOS", "Firefox"), ("CriOS|Chrome/", "Chrome"), ("Safari/", "Safari")], "Browser")
        return "\(app) · \(system)"
    }

    // MARK: Two-step verification

    /// What an authenticator app has to know, and the codes for the day it is lost. It isn't on yet.
    public struct Setup: Equatable, Sendable {
        /// Opens in an authenticator app.
        public let address: URL
        /// The same to type.
        public let key: String
        public let backupCodes: [String]
    }

    public func beginTwoFactor(_ who: AIDJSession.Credential, password: String) async throws -> Setup {
        let a = try await post("two-factor/enable", ["password": password, "method": "totp"], token: who.token)
        guard let text = a.json["totpURI"] as? String, let url = URL(string: text),
              let key = URLComponents(string: text)?.queryItems?.first(where: { $0.name == "secret" })?.value else { throw Failure.odd }
        return Setup(address: url, key: key, backupCodes: a.json["backupCodes"] as? [String] ?? [])
    }

    /// A code from the app shows that it has the key: now it is on.
    public func finishTwoFactor(_ who: AIDJSession.Credential, code: String) async throws -> Session? {
        try await next(try await post("two-factor/verify-totp", ["code": code], token: who.token, by: .authenticator))
    }

    public func endTwoFactor(_ who: AIDJSession.Credential, password: String) async throws -> Session? {
        try await next(try await post("two-factor/disable", ["password": password], token: who.token))
    }

    /// The old ones don't work any more then.
    public func newBackupCodes(_ who: AIDJSession.Credential, password: String) async throws -> [String] {
        try await post("two-factor/generate-backup-codes", ["password": password], token: who.token).json["backupCodes"] as? [String] ?? []
    }

    // MARK: Before signing in

    /// An email with a link to choose a new password. The server doesn't say whether there is such an account.
    public func forgotPassword(email: String) async throws {
        _ = try await post("request-password-reset", ["email": email.trimmingCharacters(in: .whitespacesAndNewlines), "redirectTo": "/reset-password"])
    }

    public func createAccount(name: String, email: String, password: String) async throws -> Session {
        try session(from: try await post("sign-up/email", ["name": name.trimmingCharacters(in: .whitespacesAndNewlines), "email": email.trimmingCharacters(in: .whitespacesAndNewlines), "password": password]))
    }
}

@available(iOS 15.0, macOS 12.0, *)
@MainActor
extension AIDJSession {
    /// Until when whoever is signed in needs no code on this iPhone.
    public var trustedUntil: Date? { account?.email.flatMap { trusts[$0.lowercased()] }.flatMap { $0.ends > Date() ? $0.ends : nil } }

    /// Ask for a code again on this iPhone.
    public func forgetTrust(web: WebCookieJar?) async {
        guard let who = account?.email?.lowercased() else { return }
        trusts[who] = nil
        for cookie in await web?.cookies() ?? [] where cookie.name.hasSuffix(".trust_device") && isFromHere(cookie) { await web?.delete(cookie) }
    }
}
