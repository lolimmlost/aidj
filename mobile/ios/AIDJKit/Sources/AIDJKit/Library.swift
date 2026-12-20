import Foundation

// The music library as the native screens see it: parsed from the Subsonic API
// (through the app's proxy, /api/navidrome/rest/<endpoint>?f=json).

public struct LibrarySong: Equatable, Identifiable, Codable {
    public let id: String
    public let title: String
    public let artist: String
    public let album: String?
    public let albumId: String?
    public let durationSec: Double?
    public var starred: Bool
    public let track: Int?

    public init(id: String, title: String, artist: String = "", album: String? = nil, albumId: String? = nil,
                durationSec: Double? = nil, starred: Bool = false, track: Int? = nil) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumId = albumId
        self.durationSec = durationSec
        self.starred = starred
        self.track = track
    }
}

public struct LibraryAlbum: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let artist: String
    public let songCount: Int?
    public let year: Int?
}

public struct LibraryPlaylist: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let songCount: Int?
    public let durationSec: Double?
}

public struct LibraryArtist: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let albumCount: Int?
}

public struct SearchResults: Equatable {
    public var artists: [LibraryArtist] = []
    public var albums: [LibraryAlbum] = []
    public var songs: [LibrarySong] = []
    public var isEmpty: Bool { artists.isEmpty && albums.isEmpty && songs.isEmpty }
}

public enum SubsonicError: Error, Equatable, CustomStringConvertible {
    case notJSON
    case failed(String)

    public var description: String {
        switch self {
        case .notJSON: return "the server's answer wasn't JSON"
        case .failed(let m): return m
        }
    }
}

public enum Subsonic {
    /// The `subsonic-response` object, or the server's error.
    public static func body(_ data: Data) throws -> [String: Any] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let r = root["subsonic-response"] as? [String: Any] else { throw SubsonicError.notJSON }
        if (r["status"] as? String) == "failed" {
            let e = r["error"] as? [String: Any]
            throw SubsonicError.failed(e?["message"] as? String ?? "request failed")
        }
        return r
    }

    public static func song(_ o: [String: Any]) -> LibrarySong? {
        guard let id = str(o["id"]), let title = o["title"] as? String else { return nil }
        return LibrarySong(id: id, title: title, artist: o["artist"] as? String ?? "",
                           album: o["album"] as? String, albumId: str(o["albumId"]),
                           durationSec: num(o["duration"]), starred: o["starred"] != nil,
                           track: num(o["track"]).map { Int($0) })
    }

    public static func songs(_ any: Any?) -> [LibrarySong] {
        (any as? [[String: Any]] ?? []).compactMap(song)
    }

    static func album(_ o: [String: Any]) -> LibraryAlbum? {
        guard let id = str(o["id"]) else { return nil }
        return LibraryAlbum(id: id, name: o["name"] as? String ?? o["title"] as? String ?? "Unknown album",
                            artist: o["artist"] as? String ?? "", songCount: num(o["songCount"]).map { Int($0) },
                            year: num(o["year"]).map { Int($0) })
    }

    static func albums(_ any: Any?) -> [LibraryAlbum] {
        (any as? [[String: Any]] ?? []).compactMap(album)
    }

    /// getStarred2: the liked songs.
    public static func starredSongs(_ data: Data) throws -> [LibrarySong] {
        let s = songs((try body(data)["starred2"] as? [String: Any])?["song"])
        return s.map { var x = $0; x.starred = true; return x }
    }

    /// getPlaylists.
    public static func playlists(_ data: Data) throws -> [LibraryPlaylist] {
        let list = (try body(data)["playlists"] as? [String: Any])?["playlist"] as? [[String: Any]] ?? []
        return list.compactMap { o in
            guard let id = str(o["id"]) else { return nil }
            return LibraryPlaylist(id: id, name: o["name"] as? String ?? "Playlist",
                                   songCount: num(o["songCount"]).map { Int($0) }, durationSec: num(o["duration"]))
        }
    }

    /// getPlaylist: its songs in order.
    public static func playlistSongs(_ data: Data) throws -> [LibrarySong] {
        songs((try body(data)["playlist"] as? [String: Any])?["entry"])
    }

    /// getAlbumList2.
    public static func albumList(_ data: Data) throws -> [LibraryAlbum] {
        albums((try body(data)["albumList2"] as? [String: Any])?["album"])
    }

    /// getAlbum: its songs, in disc/track order as the server gives them.
    public static func albumSongs(_ data: Data) throws -> [LibrarySong] {
        songs((try body(data)["album"] as? [String: Any])?["song"])
    }

    /// getArtist: the artist's albums.
    public static func artistAlbums(_ data: Data) throws -> [LibraryAlbum] {
        albums((try body(data)["artist"] as? [String: Any])?["album"])
    }

    /// search3.
    public static func search(_ data: Data) throws -> SearchResults {
        let r = try body(data)["searchResult3"] as? [String: Any] ?? [:]
        let artists = (r["artist"] as? [[String: Any]] ?? []).compactMap { o -> LibraryArtist? in
            guard let id = str(o["id"]), let name = o["name"] as? String else { return nil }
            return LibraryArtist(id: id, name: name, albumCount: num(o["albumCount"]).map { Int($0) })
        }
        return SearchResults(artists: artists, albums: albums(r["album"]), songs: songs(r["song"]))
    }

    private static func str(_ v: Any?) -> String? {
        if let s = v as? String, !s.isEmpty { return s }
        if let n = v as? NSNumber { return n.stringValue }
        return nil
    }

    private static func num(_ v: Any?) -> Double? {
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s) }
        return nil
    }
}

/// When a listen counts as a play (scrobble): the same rule as the web player.
public enum PlayRule {
    /// `thresholdPercent` of the song heard, or 4 minutes, whichever comes first.
    public static func counts(positionSec: Double, durationSec: Double, thresholdPercent: Double = 50) -> Bool {
        guard positionSec.isFinite, positionSec > 0 else { return false }
        if positionSec >= 240 { return true }
        guard durationSec.isFinite, durationSec > 0 else { return false }
        return positionSec / durationSec * 100 >= thresholdPercent
    }
}

/// Plays and likes made while the web app isn't there (offline, or before it loads),
/// kept on disk and sent to the server when it can be reached.
public final class Outbox {
    public enum Action: Codable, Equatable {
        case scrobble(songId: String, at: Date)
        case star(songId: String)
        case unstar(songId: String)

        public var songId: String {
            switch self {
            case .scrobble(let id, _), .star(let id), .unstar(let id): return id
            }
        }

        var isLike: Bool {
            if case .scrobble = self { return false }
            return true
        }
    }

    public struct Item: Codable, Equatable {
        public let seq: Int
        public let action: Action
        public var attempts: Int
    }

    public private(set) var items: [Item] = []
    public let cap: Int
    private let file: URL?
    private var nextSeq = 1

    /// `file` nil keeps it in memory only (tests).
    public init(file: URL?, cap: Int = 1000) {
        self.file = file
        self.cap = cap
        if let file, let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode([Item].self, from: data) {
            items = saved
            nextSeq = (saved.map(\.seq).max() ?? 0) + 1
        }
    }

    /// A like replaces an earlier, unsent like of the same song: only the last state is sent.
    public func add(_ action: Action) {
        if action.isLike { items.removeAll { $0.action.isLike && $0.action.songId == action.songId } }
        items.append(Item(seq: nextSeq, action: action, attempts: 0))
        nextSeq += 1
        if items.count > cap { items.removeFirst(items.count - cap) }
        save()
    }

    public func remove(seqs: Set<Int>) {
        guard !seqs.isEmpty else { return }
        items.removeAll { seqs.contains($0.seq) }
        save()
    }

    /// Count a failed send; drop items that failed `maxAttempts` times.
    public func failed(seqs: Set<Int>, maxAttempts: Int = 10) {
        guard !seqs.isEmpty else { return }
        for i in items.indices where seqs.contains(items[i].seq) { items[i].attempts += 1 }
        items.removeAll { $0.attempts >= maxAttempts }
        save()
    }

    private func save() {
        guard let file else { return }
        try? JSONEncoder().encode(items).write(to: file, options: .atomic)
    }
}
