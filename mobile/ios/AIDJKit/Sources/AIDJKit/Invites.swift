import Foundation

/// Who may create an account while sign-up is by invitation: for an admin (src/routes/api/admin/invites.ts).
@available(iOS 15.0, macOS 12.0, *)
extension SignInClient {
    public struct Invite: Identifiable, Equatable, Sendable {
        /// Nil: from the server's settings, can't be taken back here.
        let key: String?
        public let email: String
        public let invited: Date?, joined: Date?
        public var id: String { email }
        public var canTakeBack: Bool { key != nil && joined == nil }
    }

    public struct Invites: Equatable, Sendable {
        /// False: anybody can create an account right now.
        public let inviteOnly: Bool
        public let all: [Invite]
    }

    /// What comes of an invite: the link for them, and whether it was mailed.
    public struct Invited: Equatable, Sendable {
        public let email: String, link: URL, emailed: Bool
    }

    public func invites(_ who: AIDJSession.Credential) async throws -> Invites {
        guard let d = try await ask(Self.path, token: who.token).json["data"] as? [String: Any], let list = d["invites"] as? [[String: Any]] else { throw Failure.odd }
        return Invites(inviteOnly: d["inviteOnly"] as? Bool ?? false, all: list.compactMap { i in
            (i["email"] as? String).map { Invite(key: i["id"] as? String, email: $0, invited: Self.date(i["invitedAt"]), joined: Self.date(i["joinedAt"])) }
        })
    }

    public func invite(_ who: AIDJSession.Credential, email: String) async throws -> Invited {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let a = try await post(Self.path, ["email": email], token: who.token)
        guard let d = a.json["data"] as? [String: Any], let link = (d["link"] as? String).flatMap(URL.init(string:)) else { throw Failure.odd }
        return Invited(email: email, link: link, emailed: d["emailed"] as? Bool ?? false)
    }

    public func takeBack(_ invite: Invite, _ who: AIDJSession.Credential) async throws {
        guard let key = invite.key else { return }
        _ = try await ask(Self.path, query: [.init(name: "id", value: key)], verb: "DELETE", token: who.token)
    }

    private static let path = "/api/admin/invites"
}
