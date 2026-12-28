import Foundation

/// The AIDJ server, called from Swift with the user's session.
///
/// Requests are signed with the app's own sign-in (`credential`, from AIDJSession), or
/// until it has one with the web view's session cookie (`cookieHeader`). Everything goes
/// through the app's own API routes, never Navidrome directly.
@available(iOS 15.0, macOS 12.0, *)
public final class AIDJClient: @unchecked Sendable {
    public let origin: URL
    public var credential: AIDJSession.Credential?
    /// `Cookie:` header for every request, without a `credential`.
    public var cookieHeader: String?
    private let session: URLSession

    public init(origin: URL, cookieHeader: String? = nil, session: URLSession? = nil) {
        self.origin = origin
        self.cookieHeader = cookieHeader
        self.session = session ?? {
            let c = URLSessionConfiguration.default
            c.httpShouldSetCookies = false // the sign-in is sent by hand
            c.timeoutIntervalForRequest = 30
            return URLSession(configuration: c, delegate: AIDJSession.Redirects(), delegateQueue: nil)
        }()
    }

    // MARK: URLs

    public func url(_ path: String) -> URL { URL(string: path, relativeTo: origin)!.absoluteURL }

    /// The raw-file stream the native players use.
    public func streamURL(_ songId: String) -> URL {
        url("/api/navidrome/stream/\(AIDJClient.pathEscape(songId))")
    }

    public func coverArtURL(_ albumId: String, size: Int = 600) -> URL {
        url("/api/navidrome/rest/getCoverArt?id=\(AIDJClient.queryEscape(albumId))&size=\(size)")
    }

    public func request(_ path: String) -> URLRequest { request(url: url(path)) }

    public func request(url: URL) -> URLRequest {
        var r = URLRequest(url: url)
        if let credential { credential.sign(&r) } else if let c = cookieHeader { r.setValue(c, forHTTPHeaderField: "Cookie") }
        return r
    }

    // MARK: Library

    public func playlists() async throws -> [AIDJPlaylist] {
        AIDJClient.parsePlaylists(try await subsonic("getPlaylists"))
    }

    /// A playlist's songs, or the starred songs for `AIDJPlaylist.liked`.
    public func songs(of playlist: AIDJPlaylist) async throws -> [AIDJSong] {
        if playlist.isLiked { return AIDJClient.parseStarred(try await subsonic("getStarred2")) }
        return AIDJClient.parsePlaylist(try await subsonic("getPlaylist?id=\(AIDJClient.queryEscape(playlist.id))"))
    }

    /// The Lab's beat grid, or nil when the song has none (or on any error).
    public func beatGrid(_ songId: String) async -> BeatGrid? {
        guard let o = try? await json("/api/dj/grids?id=\(AIDJClient.queryEscape(songId))") else { return nil }
        return AIDJClient.parseGrid(o)
    }

    public func coverArt(_ albumId: String, size: Int = 300) async -> Data? {
        guard let (data, resp) = try? await session.data(for: request(url: coverArtURL(albumId, size: size))),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    /// Download a song's whole file to `dest`.
    public func download(_ songId: String, to dest: URL) async throws {
        var r = request(url: streamURL(songId))
        r.timeoutInterval = 120
        let (tmp, resp) = try await session.download(for: r)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw AIDJClientError.http(code, "stream") }
        try? FileManager.default.removeItem(at: dest)
        try FileManager.default.moveItem(at: tmp, to: dest)
    }

    // MARK: Transport

    public func json(_ path: String) async throws -> [String: Any] {
        let (data, resp) = try await session.data(for: request(path))
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw AIDJClientError.http(code, path) }
        guard let o = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AIDJClientError.badData(path)
        }
        return o
    }

    /// A Subsonic method through the app's proxy (it adds credentials and f=json).
    public func subsonic(_ method: String) async throws -> [String: Any] {
        try AIDJClient.subsonicBody(try await json("/api/navidrome/rest/\(method)"), method: method)
    }

    // MARK: Parsing (pure, tested)

    public static func subsonicBody(_ o: [String: Any], method: String) throws -> [String: Any] {
        guard let r = o["subsonic-response"] as? [String: Any] else { throw AIDJClientError.badData(method) }
        if (r["status"] as? String) == "failed" {
            throw AIDJClientError.server((r["error"] as? [String: Any])?["message"] as? String ?? "failed")
        }
        return r
    }

    public static func parsePlaylists(_ r: [String: Any]) -> [AIDJPlaylist] {
        let list = ((r["playlists"] as? [String: Any])?["playlist"] as? [[String: Any]]) ?? []
        return list.compactMap { p in
            guard let id = p["id"] as? String else { return nil }
            return AIDJPlaylist(id: id, name: p["name"] as? String ?? "Playlist", count: p["songCount"] as? Int ?? 0)
        }
    }

    public static func parsePlaylist(_ r: [String: Any]) -> [AIDJSong] {
        (((r["playlist"] as? [String: Any])?["entry"] as? [[String: Any]]) ?? []).compactMap(AIDJSong.init(subsonic:))
    }

    public static func parseStarred(_ r: [String: Any]) -> [AIDJSong] {
        (((r["starred2"] as? [String: Any])?["song"] as? [[String: Any]]) ?? []).compactMap(AIDJSong.init(subsonic:))
    }

    public static func parseGrid(_ o: [String: Any]) -> BeatGrid? {
        guard let d = o["data"] as? [String: Any], let a = d["analysis"] as? [String: Any] else { return nil }
        return BeatGrid(analysis: a)
    }

    static func queryEscape(_ s: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+?#")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    static func pathEscape(_ s: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }
}

public enum AIDJClientError: LocalizedError, Equatable {
    case http(Int, String), badData(String), server(String)

    public var errorDescription: String? {
        switch self {
        case let .http(c, p): return c == 401 ? "Signed out? (401 on \(p))" : "HTTP \(c) on \(p)"
        case let .badData(p): return "Unexpected reply from \(p)"
        case let .server(m): return m
        }
    }
}
