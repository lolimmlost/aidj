import Foundation

/// Signing in to the AIDJ server from Swift, by Better Auth's own routes (/api/auth). It keeps nothing:
/// what comes back goes to AIDJSession.
///
/// Email and password first. With two-factor on, that gives a `Challenge` instead of a session, good for
/// ten minutes, and a code from the authenticator, an email or the backup codes finishes it. With a
/// `Trust` from an earlier time it isn't asked for.
@available(iOS 15.0, macOS 12.0, *)
public final class SignInClient: Sendable {
    /// Someone signed in, as the server just said. It prints without the token.
    public struct Session: Equatable, Sendable, CustomStringConvertible, CustomReflectable {
        public let account: AIDJSession.Account
        let token: String
        /// By the server's clock.
        let began: Date, ends: Date
        var trust: Trust?

        public var description: String { "a session of \(account.id)" }
        public var customMirror: Mirror { Mirror(self, children: []) }
    }

    public enum Method: String, CaseIterable, Sendable {
        /// The raw value is the end of its route.
        case authenticator = "totp", email = "otp", backup = "backup-code"

        /// What people type around a code goes ("123 456"). Nil until it's complete.
        public func code(from text: String) -> String? {
            let wanted = self == .backup ? "^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$" : "^[0-9]{6}$"
            var code = text.filter { self == .backup ? !$0.isWhitespace : $0.isASCII && $0.isNumber }
            if self == .backup, code.count == 10, !code.contains("-") { code.insert("-", at: code.index(code.startIndex, offsetBy: 5)) }
            return code.range(of: wanted, options: .regularExpression) == nil ? nil : code
        }
    }

    /// The password was right, a code is needed too.
    public struct Challenge: Sendable {
        /// What this account can use, the one to ask for first at the front.
        public let methods: [Method]
        let cookie: String
    }

    /// "Don't ask again on this device for 30 days": with it the password alone is enough. The server has it
    /// as a cookie, and gives a new one each time it was used. It prints without it.
    public struct Trust: Codable, Equatable, Sendable, CustomStringConvertible, CustomReflectable {
        /// Whose it is: it's no good for anybody else.
        let email: String
        let cookie: String
        let ends: Date

        func isGood(for email: String) -> Bool { ends > Date() && email.lowercased() == self.email.lowercased() }
        public var description: String { "a trusted device" }
        public var customMirror: Mirror { Mirror(self, children: []) }
    }

    public enum Step: Sendable { case signedIn(Session), needsCode(Challenge) }

    /// Why it didn't work, in words for the person signing in.
    public struct Failure: LocalizedError, Equatable {
        public enum Then: Equatable, Sendable {
            case tryAgain
            /// The challenge is used up: back to the password.
            case startOver
        }
        public let words: String
        public let then: Then
        public var errorDescription: String? { words }
        init(_ words: String, _ then: Then = .tryAgain) { (self.words, self.then) = (words, then) }

        static let noAnswer = Failure("Can't reach the server. Check your connection and try again.")
        static let odd = Failure("The server gave an answer the app doesn't understand. Try again later.")
        static let noToken = Failure("This server can't sign the app in yet. Sign in on the AIDJ tab instead.")
    }

    private let server: URL, device: String, transport: URLSession

    /// `device`: how this phone shows up among your signed-in devices.
    public init(server: URL, device: String = SignInClient.thisDevice, transport: URLSession? = nil) {
        (self.server, self.device) = (server, device)
        self.transport = transport ?? {
            let c = URLSessionConfiguration.ephemeral // nothing kept: no cookies, no cache
            c.httpCookieStorage = nil
            c.timeoutIntervalForRequest = 20
            return URLSession(configuration: c, delegate: AIDJSession.Redirects(), delegateQueue: nil)
        }()
    }

    public static var thisDevice: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        let app = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1"
        return "AIDJ/\(app) (iPhone; iOS \(v.majorVersion).\(v.minorVersion))"
    }

    // MARK: Signing in

    /// `trust`: what this person's last sign-in here gave, if anything.
    public func signIn(email: String, password: String, trust: Trust? = nil) async throws -> Step {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let a = try await post("sign-in/email", ["email": email, "password": password], cookie: trust?.cookie)
        guard a.json["twoFactorRedirect"] as? Bool == true else { return .signedIn(try session(from: a)) }
        // The challenge is a cookie the page can't read. Nothing of the kind, nothing to go on with.
        guard let cookie = a.cookies.first(where: { $0.name.hasSuffix(".two_factor") && !$0.value.isEmpty }) else { throw Failure.odd }
        let offered = (a.json["twoFactorMethods"] as? [String] ?? []).compactMap(Method.init(rawValue:))
        // Backup codes come with the authenticator. They aren't listed.
        return .needsCode(Challenge(methods: offered + (offered.contains(.authenticator) ? [.backup] : []), cookie: "\(cookie.name)=\(cookie.value)"))
    }

    /// Have a code emailed. It's good for three minutes; a new one replaces it.
    public func emailCode(for challenge: Challenge) async throws {
        _ = try await post("two-factor/send-otp", [:], cookie: challenge.cookie)
    }

    /// `code`: from `Method.code(from:)`. `trust`: don't ask for one on this device for 30 days.
    public func enter(_ code: String, by method: Method, for challenge: Challenge, trust: Bool = false) async throws -> Session {
        var body: [String: Any] = ["code": code]
        if trust { body["trustDevice"] = true }
        return try session(from: try await post("two-factor/verify-\(method.rawValue)", body, cookie: challenge.cookie, by: method))
    }

    /// A guest of the demo: a new account that nobody typed anything for (/api/demo/guest).
    public func guest() async throws -> Session {
        try session(from: try await post("/api/demo/guest", [:]))
    }

    // MARK: Signed in

    /// Whose session this is. Nil when the server knows nobody by it (any more).
    public func session(_ token: String) async throws -> Session? {
        let a = try await ask("get-session", token: token)
        if a.isNull { return nil } // only this: a hotel's login page or a broken proxy signs nobody out
        guard let account = a.account, let s = a.json["session"] as? [String: Any],
              let began = Self.date(s["createdAt"]), let ends = Self.date(s["expiresAt"]) else { throw Failure.odd }
        return Session(account: account, token: token, began: began, ends: ends)
    }

    public func signOut(_ token: String) async throws {
        _ = try await post("sign-out", [:], token: token)
    }

    // MARK: Requests

    struct Answer {
        let http: HTTPURLResponse
        let isNull: Bool
        let json: [String: Any]
        /// When it is a list.
        let list: [[String: Any]]
        /// Ours are marked Secure, also by a server at home on http, and Foundation drops those for an http address.
        var cookies: [HTTPCookie] {
            var from = URLComponents(url: http.url!, resolvingAgainstBaseURL: true)
            from?.scheme = "https"
            return HTTPCookie.cookies(withResponseHeaderFields: http.allHeaderFields as? [String: String] ?? [:], for: from?.url ?? http.url!)
        }
        var account: AIDJSession.Account? {
            guard let u = json["user"] as? [String: Any], let id = u["id"] as? String else { return nil }
            return .init(id: id, name: u["name"] as? String ?? "", email: u["email"] as? String)
        }
    }

    func session(from a: Answer) throws -> Session {
        guard let account = a.account else { throw Failure.odd }
        guard let token = a.http.value(forHTTPHeaderField: "Set-Auth-Token") else { throw Failure.noToken }
        // It has just begun; settle() asks for the exact times.
        let now = a.http.value(forHTTPHeaderField: "Date").flatMap(Self.httpDate.date(from:)) ?? Date()
        var trust: Trust?
        if let email = account.email, let c = a.cookies.first(where: { $0.name.hasSuffix(".trust_device") && !$0.value.isEmpty }), let ends = c.expiresDate {
            trust = Trust(email: email, cookie: "\(c.name)=\(c.value)", ends: ends)
        }
        return Session(account: account, token: token, began: now, ends: now.addingTimeInterval(24 * 3600), trust: trust)
    }

    func post(_ path: String, _ body: [String: Any], cookie: String? = nil, token: String? = nil,
                      by method: Method? = nil) async throws -> Answer {
        try await ask(path, body: body, cookie: cookie, token: token, by: method)
    }

    /// `path`: one of Better Auth's, or from the server's root when it begins with a slash.
    func ask(_ path: String, query: [URLQueryItem] = [], verb: String? = nil, body: [String: Any]? = nil, cookie: String? = nil, token: String? = nil,
                     by method: Method? = nil) async throws -> Answer {
        var url = server.appendingPathComponent(path.hasPrefix("/") ? String(path.dropFirst()) : "api/auth/" + path)
        if !query.isEmpty, var c = URLComponents(url: url, resolvingAgainstBaseURL: true) { c.queryItems = query; url = c.url ?? url }
        var r = URLRequest(url: url)
        if let verb { r.httpMethod = verb }
        if let token { AIDJSession.Credential(account: "", token: token, server: server).sign(&r) }
        r.httpShouldHandleCookies = false
        r.setValue("ios", forHTTPHeaderField: "X-AIDJ-Client") // without it the answer has no token (app-session.ts)
        r.setValue(device, forHTTPHeaderField: "User-Agent")
        if let cookie {
            r.setValue(cookie, forHTTPHeaderField: "Cookie")
            // With a cookie Better Auth wants to know what page a request is from. Not Origin: that makes it a browser's.
            r.setValue(server.absoluteString, forHTTPHeaderField: "Referer")
        }
        if let body {
            r.httpMethod = "POST"
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data, http: HTTPURLResponse
        do {
            let (d, response) = try await transport.data(for: r)
            guard let h = response as? HTTPURLResponse else { throw Failure.odd }
            (data, http) = (d, h)
        } catch let e as URLError where e.code == .cancelled { throw CancellationError() } catch is URLError { throw Failure.noAnswer }
        let json = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
        let fields = json as? [String: Any] ?? [:]
        guard http.statusCode == 200 else { throw Self.failure(http.statusCode, code: fields["code"] as? String, says: fields["message"] as? String, by: method) }
        guard json != nil else { throw Failure.odd }
        return Answer(http: http, isNull: json is NSNull, json: fields, list: json as? [[String: Any]] ?? [])
    }

    /// The server's codes in plain words, much like the web page's (src/lib/auth/two-factor.ts).
    static func failure(_ status: Int, code: String?, says: String? = nil, by method: Method? = nil) -> Failure {
        switch code {
        case "INVALID_EMAIL_OR_PASSWORD": return Failure("Wrong email or password.")
        case "INVALID_PASSWORD": return Failure("That isn't your password.") // of somebody who is signed in
        case "PASSWORD_TOO_SHORT": return Failure("A password needs at least 8 characters.")
        case "PASSWORD_TOO_LONG": return Failure("That password is too long.")
        case "USER_ALREADY_EXISTS", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL": return Failure("There is an account with this email already. Sign in with it.")
        case "INVALID_EMAIL": return Failure("That isn't an email address.")
        case "INVALID_CODE":
            return Failure(method == .email ? "That code isn't right. Use the one in the newest email."
                                            : "That code isn't right. Use the one your authenticator app shows now.")
        case "INVALID_BACKUP_CODE": return Failure("That backup code isn't right, or it was used before. Each works once.")
        case "OTP_HAS_EXPIRED": return Failure("That code has expired. Send a new one.")
        case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
            return method == .email ? Failure("Too many wrong codes. Send a new one.")
                                    : Failure("Too many wrong codes. Enter your password again.", .startOver)
        case "ACCOUNT_TEMPORARILY_LOCKED": return Failure("Too many wrong codes. Wait 15 minutes, then sign in again.", .startOver)
        case "INVALID_TWO_FACTOR_COOKIE": return Failure("That took too long. Enter your password again.", .startOver)
        case "OTP_NOT_CONFIGURED": return Failure("This server can't send codes by email. Use your authenticator app or a backup code.")
        case "BANNED_USER": return Failure("This account is blocked. Ask whoever runs this server.")
        case "DEMO_LIMIT": return Failure("Too many people on your network tried the demo. Try again in an hour.")
        case "DEMO_FULL": return Failure("The demo is full for today. Come back tomorrow.")
        case "EMAIL_NOT_VERIFIED": return Failure("Confirm your email address first, with the link you were sent.")
        default: break
        }
        switch status {
        case 429: return Failure("Too many tries. Wait a few seconds, then try again.")
        case 500...: return Failure("The server has a problem (\(status)). Try again later.")
        default:
            // Its own words, for what only this server knows (that it is by invitation).
            if let says, !says.isEmpty, says.count < 200 { return Failure(says) }
            return Failure("The server refused this (\(code ?? "\(status)")).")
        }
    }

    private static let httpDate: DateFormatter = {
        let f = DateFormatter()
        (f.locale, f.timeZone, f.dateFormat) = (Locale(identifier: "en_US_POSIX"), TimeZone(identifier: "GMT"), "EEE, dd MMM yyyy HH:mm:ss 'GMT'")
        return f
    }()

    static func date(_ json: Any?) -> Date? {
        guard let text = json as? String else { return nil }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: text)
    }
}
