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
    public var year: Int?
    public var genre: String?
    public var playCount: Int?
    /// File type, e.g. "flac", "mp3".
    public var suffix: String?
    public var bitRate: Int?
    /// For "go to artist".
    public var artistId: String?
    /// The file's tempo tag, when it has one.
    public var bpm: Double?

    public init(id: String, title: String, artist: String = "", album: String? = nil, albumId: String? = nil,
                durationSec: Double? = nil, starred: Bool = false, track: Int? = nil, year: Int? = nil,
                genre: String? = nil, playCount: Int? = nil, suffix: String? = nil, bitRate: Int? = nil,
                artistId: String? = nil, bpm: Double? = nil) {
        self.artistId = artistId
        self.bpm = bpm
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumId = albumId
        self.durationSec = durationSec
        self.starred = starred
        self.track = track
        self.year = year
        self.genre = genre
        self.playCount = playCount
        self.suffix = suffix
        self.bitRate = bitRate
    }

    /// "Artist · Album · 2013", leaving out what's missing.
    public var subtitle: String {
        [artist, album ?? "", year.map(String.init) ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "FLAC · 1411 kbps", when known.
    public var format: String? {
        let parts = [suffix?.uppercased(), bitRate.map { "\($0) kbps" }].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public struct LibraryAlbum: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let artist: String
    public let songCount: Int?
    public let year: Int?
    /// For the album page's link to its artist.
    public var artistId: String? = nil
}

/// A genre, from getGenres.
public struct LibraryGenre: Equatable, Identifiable {
    public var id: String { name }
    public let name: String
    public let songCount: Int
    public let albumCount: Int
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

    public init(id: String, name: String, albumCount: Int? = nil) {
        self.id = id; self.name = name; self.albumCount = albumCount
    }
}

public struct SearchResults: Equatable {
    public var artists: [LibraryArtist] = []
    public var albums: [LibraryAlbum] = []
    public var songs: [LibrarySong] = []
    public var isEmpty: Bool { artists.isEmpty && albums.isEmpty && songs.isEmpty }
}

public enum SubsonicError: LocalizedError, Equatable, CustomStringConvertible {
    case notJSON
    case failed(String)

    public var description: String {
        switch self {
        case .notJSON: return "the server's answer wasn't JSON"
        case .failed(let m): return m
        }
    }

    /// So `localizedDescription` reads the same as `description` on screen.
    public var errorDescription: String? { description }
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
                           track: num(o["track"]).map { Int($0) }, year: num(o["year"]).map { Int($0) },
                           genre: o["genre"] as? String, playCount: num(o["playCount"]).map { Int($0) },
                           suffix: o["suffix"] as? String, bitRate: num(o["bitRate"]).map { Int($0) },
                           artistId: str(o["artistId"]), bpm: num(o["bpm"]).flatMap { $0 > 0 ? $0 : nil })
    }

    public static func songs(_ any: Any?) -> [LibrarySong] {
        (any as? [[String: Any]] ?? []).compactMap(song)
    }

    static func album(_ o: [String: Any]) -> LibraryAlbum? {
        guard let id = str(o["id"]) else { return nil }
        return LibraryAlbum(id: id, name: o["name"] as? String ?? o["title"] as? String ?? "Unknown album",
                            artist: o["artist"] as? String ?? "", songCount: num(o["songCount"]).map { Int($0) },
                            year: num(o["year"]).map { Int($0) }, artistId: str(o["artistId"]))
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

    /// getArtists: every artist, A to Z (the server's index, flattened).
    public static func artistsIndex(_ data: Data) throws -> [LibraryArtist] {
        let index = (try body(data)["artists"] as? [String: Any])?["index"] as? [[String: Any]] ?? []
        return index.flatMap { ($0["artist"] as? [[String: Any]] ?? []).compactMap(artist) }
    }

    /// getGenres, most songs first.
    public static func genres(_ data: Data) throws -> [LibraryGenre] {
        let list = (try body(data)["genres"] as? [String: Any])?["genre"] as? [[String: Any]] ?? []
        return list.compactMap { o -> LibraryGenre? in
            guard let name = o["value"] as? String, !name.isEmpty else { return nil }
            return LibraryGenre(name: name, songCount: num(o["songCount"]).map { Int($0) } ?? 0,
                                albumCount: num(o["albumCount"]).map { Int($0) } ?? 0)
        }.sorted { ($0.songCount, $1.name) > ($1.songCount, $0.name) }
    }

    /// getSongsByGenre.
    public static func songsByGenre(_ data: Data) throws -> [LibrarySong] {
        songs((try body(data)["songsByGenre"] as? [String: Any])?["song"])
    }

    /// getRandomSongs.
    public static func randomSongs(_ data: Data) throws -> [LibrarySong] {
        songs((try body(data)["randomSongs"] as? [String: Any])?["song"])
    }

    /// The server's answer to a write (createPlaylist, star, …): throws its error.
    public static func ok(_ data: Data) throws { _ = try body(data) }

    static func artist(_ o: [String: Any]) -> LibraryArtist? {
        guard let id = str(o["id"]), let name = o["name"] as? String else { return nil }
        return LibraryArtist(id: id, name: name, albumCount: num(o["albumCount"]).map { Int($0) })
    }

    /// getSong: one song with everything the server knows.
    public static func oneSong(_ data: Data) throws -> LibrarySong? {
        (try body(data)["song"] as? [String: Any]).flatMap(song)
    }

    /// search3.
    public static func search(_ data: Data) throws -> SearchResults {
        let r = try body(data)["searchResult3"] as? [String: Any] ?? [:]
        let artists = (r["artist"] as? [[String: Any]] ?? []).compactMap(artist)
        return SearchResults(artists: artists, albums: albums(r["album"]), songs: songs(r["song"]))
    }

    static func str(_ v: Any?) -> String? {
        if let s = v as? String, !s.isEmpty { return s }
        if let n = v as? NSNumber { return n.stringValue }
        return nil
    }

    static func num(_ v: Any?) -> Double? {
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s) }
        return nil
    }
}

/// A line of synced lyrics.
public struct LyricLine: Equatable, Codable {
    public let time: Double
    public let text: String
    public init(time: Double, text: String) { self.time = time; self.text = text }
}

/// A song's lyrics, from the app's /api/lyrics (Navidrome or LRCLIB, cached by the server).
public struct Lyrics: Equatable, Codable {
    public var synced: [LyricLine]
    public var plain: String?
    public var instrumental: Bool
    public var source: String?

    public var isEmpty: Bool { synced.isEmpty && (plain ?? "").isEmpty && !instrumental }

    public init(synced: [LyricLine] = [], plain: String? = nil, instrumental: Bool = false, source: String? = nil) {
        self.synced = synced
        self.plain = plain
        self.instrumental = instrumental
        self.source = source
    }

    public static func parse(_ data: Data) throws -> Lyrics {
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SubsonicError.notJSON }
        let lines = (o["syncedLyrics"] as? [[String: Any]] ?? []).compactMap { l -> LyricLine? in
            guard let t = (l["time"] as? NSNumber)?.doubleValue, let text = l["text"] as? String else { return nil }
            return LyricLine(time: t, text: text)
        }.sorted { $0.time < $1.time }
        let plain = (o["lyrics"] as? String).flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        return Lyrics(synced: lines, plain: plain, instrumental: o["instrumental"] as? Bool ?? false,
                      source: o["source"] as? String)
    }

    /// The synced line being sung at `position`, or nil before the first.
    public func lineIndex(at position: Double) -> Int? {
        guard let first = synced.first, position >= first.time else { return nil }
        var lo = 0, hi = synced.count - 1
        while lo < hi {
            let mid = (lo + hi + 1) / 2
            if synced[mid].time <= position { lo = mid } else { hi = mid - 1 }
        }
        return lo
    }
}

/// A play from AIDJ's listening history (/api/listening-history/full).
public struct HistoryEntry: Equatable, Identifiable {
    public let id: String
    public let songId: String
    public let title: String
    public let artist: String
    public let album: String?
    public let playedAt: Date
    public let skipped: Bool

    public var song: LibrarySong { LibrarySong(id: songId, title: title, artist: artist, album: album) }
}

public enum History {
    /// One page of history, newest first, and the cursor for the next page.
    public static func parse(_ data: Data) throws -> (entries: [HistoryEntry], next: String?) {
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SubsonicError.notJSON }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        let entries = (o["history"] as? [[String: Any]] ?? []).compactMap { h -> HistoryEntry? in
            guard let songId = h["songId"] as? String, let title = h["title"] as? String,
                  let at = (h["playedAt"] as? String).flatMap({ f.date(from: $0) ?? plain.date(from: $0) }) else { return nil }
            let id = (h["id"] as? String) ?? (h["id"] as? NSNumber)?.stringValue ?? "\(songId)@\(at.timeIntervalSince1970)"
            return HistoryEntry(id: id, songId: songId, title: title, artist: h["artist"] as? String ?? "",
                                album: h["album"] as? String, playedAt: at, skipped: h["skipDetected"] as? Bool ?? false)
        }
        let more = o["hasMore"] as? Bool ?? false
        return (entries, more ? o["nextCursor"] as? String : nil)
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
        /// AIDJ's own listening history (stats, recommendations), next to the scrobble.
        case history(songId: String, title: String, artist: String, album: String?, durationSec: Double, playedSec: Double, at: Date)

        public var songId: String {
            switch self {
            case .scrobble(let id, _), .star(let id), .unstar(let id): return id
            case .history(let id, _, _, _, _, _, _): return id
            }
        }

        var isLike: Bool {
            switch self {
            case .star, .unstar: return true
            case .scrobble, .history: return false
            }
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

// MARK: - Radio and AI DJ

/// AIDJ's own song lists: /api/radio/seeded answers `{data: {songs: […]}}`,
/// /api/ai-dj/recommendations answers `{recommendations: […]}`. Songs use the web
/// app's shape (`name` or `title`, `duration` in seconds).
public enum Radio {
    public static func songs(_ data: Data) -> [LibrarySong] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        let list = (root["data"] as? [String: Any])?["songs"] as? [[String: Any]]
            ?? root["recommendations"] as? [[String: Any]] ?? []
        return list.compactMap { o in
            guard let id = o["id"] as? String, !id.isEmpty else { return nil }
            let title = (o["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (o["name"] as? String) ?? ""
            let dur = (o["duration"] as? NSNumber)?.doubleValue
            return LibrarySong(id: id, title: title, artist: o["artist"] as? String ?? "",
                               album: o["album"] as? String, albumId: o["albumId"] as? String,
                               durationSec: dur.flatMap { $0 > 0 ? $0 : nil },
                               genre: o["genre"] as? String, artistId: o["artistId"] as? String)
        }
    }

    /// Whether native should top up the queue itself: keep playing is on, the queue
    /// is down to its last song, and the web app can't do it (absent, or paused in
    /// the background).
    /// `at`: top up once this many songs or fewer are left (the AI DJ's queue threshold).
    public static func shouldRefill(enabled: Bool, upcoming: Int, at: Int = 1, online: Bool, webCanRefill: Bool,
                                    lastAskedAgo: Double?) -> Bool {
        guard enabled, online, !webCanRefill, upcoming <= max(0, at) else { return false }
        return (lastAskedAgo ?? .infinity) >= 15
    }

    /// The AI DJ's drip while the web app can't (a locked phone): one pick every `every`
    /// songs played, as the app does. `every` 0 turns it off.
    public static func shouldDrip(enabled: Bool, played: Int, every: Int, online: Bool, webCanRefill: Bool,
                                  lastAskedAgo: Double?) -> Bool {
        guard enabled, online, !webCanRefill, every > 0, played >= every else { return false }
        return (lastAskedAgo ?? .infinity) >= 15
    }

    /// Where a drip pick goes in Up next: after the songs you chose to play next (as the
    /// app's dripInsertIndex), before everything else.
    public static func dripIndex(sources: [String?]) -> Int {
        sources.firstIndex { $0 != "next" && $0 != "now" } ?? sources.count
    }
}

// MARK: - AIDJ playlists

/// A playlist as AIDJ keeps it (/api/playlists): AIDJ's own id, and the Navidrome
/// copy's id once it is mirrored. Edits go through AIDJ, which mirrors them.
public struct EditablePlaylist: Equatable, Identifiable {
    public let id: String
    public let name: String
    public let songCount: Int
    public let navidromeId: String?
    /// Liked songs and smart playlists are filled by AIDJ itself: not edited by hand.
    public let editable: Bool
}

public enum AIDJPlaylists {
    /// GET /api/playlists: `{data: {playlists: […]}}`.
    public static func list(_ data: Data) throws -> [EditablePlaylist] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SubsonicError.notJSON }
        let list = (root["data"] as? [String: Any])?["playlists"] as? [[String: Any]] ?? []
        return list.compactMap { o in
            guard let id = Subsonic.str(o["id"]) else { return nil }
            let smart = o["smartPlaylistCriteria"].map { !($0 is NSNull) } ?? false
            let liked = (o["isLikedSongs"] as? Bool) ?? ((o["isLikedSongs"] as? NSNumber)?.intValue ?? 0 != 0)
            let count = Subsonic.num(o["actualSongCount"]) ?? Subsonic.num(o["songCount"]) ?? 0
            return EditablePlaylist(id: id, name: o["name"] as? String ?? "Playlist", songCount: Int(count),
                                navidromeId: Subsonic.str(o["navidromeId"]), editable: !smart && !liked)
        }
    }

    /// GET /api/playlists/<id>: its songs in AIDJ's order. Titles come from the saved
    /// "Artist - Title" (split like the web app's parseArtistTitle, at the first " - ").
    public static func songs(_ data: Data) throws -> [LibrarySong] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SubsonicError.notJSON }
        let list = (root["data"] as? [String: Any])?["songs"] as? [[String: Any]] ?? []
        return list.compactMap { o in
            guard let id = Subsonic.str(o["songId"]) else { return nil }
            let (artist, title) = splitArtistTitle(o["songArtistTitle"] as? String ?? "")
            return LibrarySong(id: id, title: title.isEmpty ? "Unknown song" : title, artist: artist,
                               album: o["album"] as? String, albumId: Subsonic.str(o["albumId"]),
                               durationSec: Subsonic.num(o["duration"]).flatMap { $0 > 0 ? $0 : nil },
                               starred: (o["starred"] as? Bool) ?? false, artistId: Subsonic.str(o["artistId"]))
        }
    }

    public static func splitArtistTitle(_ s: String) -> (artist: String, title: String) {
        let raw = s.trimmingCharacters(in: .whitespaces)
        guard let r = raw.range(of: " - ") else { return ("", raw) }
        let artist = raw[..<r.lowerBound].trimmingCharacters(in: .whitespaces)
        let title = raw[r.upperBound...].trimmingCharacters(in: .whitespaces)
        if artist.lowercased() == "unknown" || artist.lowercased() == "unknown artist" { return ("", title) }
        return (artist, title)
    }
}

// MARK: - Shuffle

public enum QueueOrder {
    /// Turning shuffle off: what is still to come goes back in the order it had
    /// (`original`, ids), songs added since keep their place at the end.
    public static func unshuffle<T>(_ items: [T], id: (T) -> String, original: [String]) -> [T] {
        var rank: [String: Int] = [:]
        for (i, o) in original.enumerated() where rank[o] == nil { rank[o] = i }
        return items.enumerated().sorted { a, b in
            let ra = rank[id(a.element)] ?? Int.max, rb = rank[id(b.element)] ?? Int.max
            return ra != rb ? ra < rb : a.offset < b.offset
        }.map(\.element)
    }
}

// MARK: - Sleep timer

public enum SleepTimer: Equatable {
    /// Pause at this time.
    case at(Date)
    /// Pause when this song ends.
    case endOfSong(String)

    /// Whether it is time to pause, `now`, playing `songId`.
    public func due(now: Date) -> Bool {
        if case .at(let d) = self { return now >= d }
        return false
    }

    /// "Stops in 14 min" / "Stops after this song".
    public func label(now: Date) -> String {
        switch self {
        case .at(let d):
            let m = Int((d.timeIntervalSince(now) / 60).rounded(.up))
            return m <= 1 ? "Stops in 1 min" : "Stops in \(m) min"
        case .endOfSong: return "Stops after this song"
        }
    }
}
