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

    /// Navidrome's own list of songs (/api/song), a plain array. Its likes are the shared admin account's: left out.
    public static func nativeSongs(_ data: Data) throws -> [LibrarySong] {
        guard let list = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { throw SubsonicError.notJSON }
        return list.compactMap(song).map { var s = $0; s.starred = false; return s }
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

/// Plays and likes on their way to the server. Each is kept on disk until the server has it, so none
/// is lost while the phone is offline or signed out, or when the app is killed.
///
/// Every item belongs to an account and is only sent as that account. What the server is asked and
/// what its answer means is decided here; the caller only carries the requests:
///
///     box.startSending()
///     while let r = box.next() { box.answered(r, Outbox.answer(status: …, data: …)) }
///
/// Main thread only.
public final class Outbox {
    public enum Action: Codable, Equatable {
        case scrobble(songId: String, at: Date)
        case star(songId: String)
        case unstar(songId: String)
        /// A play for AIDJ's own listening history (stats, recommendations). When it `counts`
        /// (see Details) the server passes it on to Navidrome too: no scrobble of its own is needed.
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

    /// What else is known about a play in the history.
    public struct Details: Codable, Equatable {
        /// Heard enough to count as a play (PlayRule).
        public var counts: Bool
        /// Left with Next.
        public var skipped: Bool
        public var genre: String?
        /// Who picked it, in the history's words: ai_dj, autoplay, radio or manual.
        public var source: String?

        public init(counts: Bool = false, skipped: Bool = false, genre: String? = nil, source: String? = nil) {
            self.counts = counts; self.skipped = skipped; self.genre = genre; self.source = source
        }
    }

    // The file is an array of these, as it always was. New fields are optional: files from before
    // them load, and an app from before them can read a newer file.
    public struct Item: Codable, Equatable {
        public let seq: Int
        public let action: Action
        public var attempts: Int
        /// Whose it is. nil: made before any account was known.
        public var account: String?
        public var details: Details?
    }

    public private(set) var items: [Item] = []
    public let cap: Int
    private let file: URL?
    private var nextSeq = 1
    /// Items from a newer app that this one can't read: kept as they are, for that app.
    private var unread: [Any] = []
    /// The account last signed in here: it outlives the session.
    private var owner: String?
    /// Writes a file. The app does that off its main thread, one after the other: a busy disk can take seconds.
    public var write: (Data, URL) -> Void = { data, file in try? data.write(to: file, options: .atomic) }

    /// `file` nil keeps it in memory only (tests).
    public init(file: URL?, cap: Int = 1000) {
        self.file = file
        self.cap = cap
        load()
    }

    // MARK: Whose

    /// Who is signed in, said from outside; nil while nobody is or it isn't known yet. Nothing is
    /// sent then, and what is added belongs to the one signed in last: a session ends by itself
    /// after a day, and it is still the same person listening.
    public var account: String? {
        didSet {
            if account?.isEmpty == true { account = nil }
            guard let account else { return }
            if owner != account { owner = account; saveState() }
            claimUnowned(for: account)
        }
    }

    /// Items no account is known for go to the first one that is: files from before items had an
    /// account, and anything added before the first sign-in. The app that wrote those files sent them
    /// as whoever was signed in, at every start, song and change of network, so what is left was made
    /// since that account was last online, and signing in as someone else needs a connection.
    private func claimUnowned(for account: String) {
        guard items.contains(where: { $0.account == nil }) else { return }
        for i in items.indices where items[i].account == nil { items[i].account = account }
        // It may have liked the same song again since: only the last tap counts.
        var last: [String: Int] = [:]
        for i in items where i.account == account && i.action.isLike { last[i.action.songId] = max(i.seq, last[i.action.songId] ?? 0) }
        items.removeAll { $0.account == account && $0.action.isLike && $0.seq != last[$0.action.songId] }
        save()
    }

    // MARK: Adding

    /// A like replaces an earlier, unsent like of the same song: only the last state is sent.
    /// Returns its number, to `remove` it by, or to leave it out of a round.
    @discardableResult
    public func add(_ action: Action) -> Int {
        append(action, nil, for: account ?? owner)
        save()
        return nextSeq - 1
    }

    /// What a like of this song that is still to be sent will make it: liked, or not. nil: none is waiting.
    public func waitingLike(_ songId: String) -> Bool? {
        items.last { $0.action.isLike && $0.action.songId == songId && $0.account == account ?? owner }.map { $0.action == .star(songId: songId) }
    }

    private func append(_ action: Action, _ details: Details?, for whose: String?) {
        // Not somebody else's like: theirs is still to be sent, as them.
        if action.isLike { items.removeAll { $0.action.isLike && $0.action.songId == action.songId && $0.account == whose } }
        items.append(Item(seq: nextSeq, action: action, attempts: 0, account: whose, details: details))
        nextSeq += 1
        if items.count > cap { items.removeFirst(items.count - cap) }
    }

    // MARK: Plays

    /// A song as it is being heard, or was.
    public struct Listen: Equatable {
        public var songId: String, title: String, artist: String, album: String?
        public var positionSec: Double, durationSec: Double
        /// Heard enough to count as a play (PlayRule).
        public var counts: Bool
        /// Left with Next.
        public var skipped: Bool
        public var genre: String?
        /// Where the queue had it from: next, queue, drip, ai, autoplay, radio; nil = the list played.
        public var source: String?

        public init(songId: String, title: String, artist: String, album: String? = nil, positionSec: Double, durationSec: Double,
                    counts: Bool, skipped: Bool = false, genre: String? = nil, source: String? = nil) {
            self.songId = songId; self.title = title; self.artist = artist; self.album = album
            self.positionSec = positionSec; self.durationSec = durationSec
            self.counts = counts; self.skipped = skipped; self.genre = genre; self.source = source
        }
    }

    /// The song heard last that counted as a play. Heard again from before the point where a song
    /// counts, it is a new play. Past that point it is still this one: it goes on where it was when
    /// the app was killed, or it has just ended and the next song isn't here yet.
    private struct Play: Codable, Equatable {
        enum State: String, Codable { case goingOn, left, over }
        let songId: String
        /// When it began, in whole milliseconds, as it is sent. Worked out once: after a pause
        /// `now - position` is another time, and the server knows a play by its start.
        let at: Date
        var state: State

        init(_ s: Listen, _ state: State, now: Date) {
            songId = s.songId
            at = Date(timeIntervalSince1970: ((now.timeIntervalSince1970 - Outbox.finite(s.positionSec)) * 1000).rounded() / 1000)
            self.state = state
        }

        func isIn(_ item: Item) -> Bool {
            if case .history(songId, _, _, _, _, _, at) = item.action { return true }
            return false
        }
    }
    private var play: Play?

    /// Call it every second while a song plays. From the moment the song counts as a play it is kept
    /// on disk, so it isn't lost when the app is killed or another song is picked; it is sent once
    /// it's over.
    public func playing(_ s: Listen, now: Date = Date()) {
        switch play?.songId == s.songId ? play?.state : nil {
        case .goingOn?: // also after going back to before it counted
            keep(s) // on disk when it ends: not every second
            return
        case .left? where s.counts:
            play?.state = .goingOn
        case .over? where s.counts:
            return
        default:
            if play?.songId == s.songId { play = nil } // from its start again
            guard s.counts else { return }
            play = Play(s, .goingOn, now: now)
        }
        keep(s)
        save()
        saveState()
    }

    /// The song is over, this far in.
    public func played(_ s: Listen, now: Date = Date()) {
        if play?.songId == s.songId, play?.state != .over { play?.state = .over } else { play = Play(s, .over, now: now) }
        keep(s)
        save()
        saveState()
    }

    /// Something else was started: the song that was playing is over, as far as it was heard.
    public func playOver() {
        guard play?.state == .goingOn else { return }
        play?.state = .left
        save()
        saveState()
    }

    /// The song playing goes on on another device, which counts it: forget it here.
    public func playMoved() {
        guard let play, play.state == .goingOn else { return }
        items.removeAll(where: play.isIn)
        self.play = nil
        save()
        saveState()
    }

    /// Put `play` in `items`, or bring it up to date there.
    private func keep(_ s: Listen) {
        guard let play else { return }
        let action = Action.history(songId: s.songId, title: s.title, artist: s.artist, album: s.album,
                                    durationSec: Self.finite(s.durationSec), playedSec: Self.finite(s.positionSec), at: play.at)
        if let i = items.firstIndex(where: play.isIn) {
            // Once it counted it counts, also when you go back to its start and leave it there.
            items[i] = Item(seq: items[i].seq, action: action, attempts: items[i].attempts, account: items[i].account,
                            details: details(s, counted: s.counts || items[i].details?.counts == true))
        } else {
            append(action, details(s, counted: s.counts), for: account ?? owner)
        }
    }

    private func details(_ s: Listen, counted: Bool) -> Details {
        let source: String
        switch s.source {
        case "ai", "drip": source = "ai_dj"
        case "autoplay", "radio": source = s.source!
        default: source = "manual"
        }
        return Details(counts: counted, skipped: s.skipped, genre: s.genre, source: source)
    }

    /// JSON can't hold the others: one such number, and nothing would be saved any more.
    private static func finite(_ x: Double) -> Double { x.isFinite ? max(0, x) : 0 }

    private func index(of seq: Int) -> Int? { items.firstIndex { $0.seq == seq } }

    // MARK: Sending

    /// One item as the app's server takes it.
    public struct Request {
        public let seq: Int
        public let songId: String
        /// The app's route, e.g. api/navidrome/rest/star.
        public let path: String
        public var query: [String: String] = [:]
        /// JSON to POST; nil: a GET.
        public var body: [String: Any]?

        init(_ item: Item) {
            seq = item.seq
            songId = item.action.songId
            let ms = { (d: Date) in Int64((d.timeIntervalSince1970 * 1000).rounded()) }
            switch item.action {
            case .scrobble(let id, let at):
                path = "api/navidrome/rest/scrobble"
                query = ["id": id, "f": "json", "time": String(ms(at)), "submission": "true"]
            case .star(let id):
                path = "api/navidrome/rest/star"
                query = ["id": id, "f": "json"]
            case .unstar(let id):
                path = "api/navidrome/rest/unstar"
                query = ["id": id, "f": "json"]
            case let .history(id, title, artist, album, duration, played, at):
                path = "api/listening-history/record"
                // The server wants a title and an artist; a song without a tag has none ("Unknown", as the web app says).
                var b: [String: Any] = ["songId": id, "title": title.isEmpty ? "Unknown" : title,
                                        "artist": artist.isEmpty ? "Unknown" : artist, "duration": duration,
                                        "playDuration": played, "playedAt": ms(at), "source": item.details?.source ?? "native-offline"]
                if let album { b["album"] = album }
                if let d = item.details {
                    if let g = d.genre { b["genre"] = g }
                    b["userInitiatedSkip"] = d.skipped
                    b["scrobble"] = d.counts
                }
                body = b
            }
        }

        /// Not signed yet: the credential of the account signed in does that, the same one for the whole round.
        public func urlRequest(origin: URL) -> URLRequest {
            var c = URLComponents(url: origin.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
            if !query.isEmpty { c.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
            var r = URLRequest(url: c.url!, timeoutInterval: 20)
            if let body {
                r.httpMethod = "POST"
                r.setValue("application/json", forHTTPHeaderField: "Content-Type")
                r.httpBody = try? JSONSerialization.data(withJSONObject: body)
            }
            r.httpShouldHandleCookies = false // the page's cookie can be somebody else's by now
            return r
        }
    }

    /// What became of a request.
    public enum Answer: Equatable {
        /// `scrobbled`: Navidrome has the play too.
        case saved(scrobbled: Bool)
        case signedOut
        /// It never left the phone.
        case noSignal
        /// It left, and no answer came back: the server may have it.
        case lost
        /// The server can't just now, or something else answered (the login page of a Wi-Fi, a proxy).
        case trouble(String)
        /// The server won't have this item.
        case refused(String)
    }

    public static func answer(status: Int, data: Data) -> Answer {
        if status == 401 { return .signedOut }
        // Every route used here answers a JSON object. Anything else didn't come from AIDJ.
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .trouble("HTTP \(status), not from AIDJ") }
        let why = o["error"] as? String ?? o["message"] as? String ?? "HTTP \(status)"
        if status >= 500 || status == 408 || status == 429 { return .trouble(why) }
        guard (200..<300).contains(status) else { return .refused(why) }
        if let s = o["subsonic-response"] as? [String: Any] {
            if s["status"] as? String == "ok" { return .saved(scrobbled: true) }
            return .refused((s["error"] as? [String: Any])?["message"] as? String ?? "failed")
        }
        return o["success"] as? Bool == true ? .saved(scrobbled: o["scrobbled"] as? Bool ?? false) : .trouble("unexpected answer")
    }

    public static func answer(error: Error) -> Answer {
        switch (error as? URLError)?.code {
        case .notConnectedToInternet?, .cannotFindHost?, .cannotConnectToHost?, .dnsLookupFailed?, .dataNotAllowed?,
             .internationalRoamingOff?, .callIsActive?, .secureConnectionFailed?, .serverCertificateUntrusted?,
             .serverCertificateHasBadDate?, .serverCertificateHasUnknownRoot?, .serverCertificateNotYetValid?:
            return .noSignal
        default:
            return .lost
        }
    }

    /// Tried in this round: each item once.
    private var tried: Set<Int> = []
    /// Kinds (routes) that wait for the next round, and those the server took one of in this one.
    private var resting: Set<String> = [], took: Set<String> = []
    private var stopped = false
    /// Who this round sends as. Its requests are signed as that one: it ends when somebody else signs in.
    private var sendingAs: String?

    /// Start a round. Everything waiting is tried once in it, except `leaving`: the likes the web
    /// page is saving.
    public func startSending(leaving: Set<Int> = []) {
        tried = leaving; resting = []; took = []; stopped = false
        sendingAs = account
    }

    /// The next one to send, oldest first: only those of the account signed in, and not the play
    /// still going on. nil: the round is over.
    public func next() -> Request? {
        guard !stopped, let account, account == sendingAs else { return nil }
        for item in items where item.account == account && !tried.contains(item.seq) {
            if let play, play.state == .goingOn, play.isIn(item) { continue }
            let r = Request(item)
            if resting.contains(r.path) { continue }
            tried.insert(item.seq)
            return r
        }
        return nil
    }

    /// What came back for `r`. Returns a line for the log when it wasn't simply saved.
    @discardableResult
    public func answered(_ r: Request, _ answer: Answer) -> String? {
        let name = "\(r.path.split(separator: "/").last ?? "") \(r.songId)"
        switch answer {
        case .noSignal, .lost: stopped = true
        case .signedOut: resting.insert(r.path)
        case .saved: took.insert(r.path)
        case .trouble, .refused: break
        }
        guard let i = index(of: r.seq) else { return nil } // replaced by a newer like on its way
        switch answer {
        case .saved(let scrobbled):
            let item = items.remove(at: i)
            defer { save() }
            // Navidrome was down, or the server is from before it passed plays on.
            guard case let .history(id, _, _, _, _, _, at) = item.action, item.details?.counts == true, !scrobbled else { return nil }
            append(.scrobble(songId: id, at: at), nil, for: item.account)
            return "\(name) saved, still to be counted in Navidrome"
        case .signedOut:
            return "\(name): not signed in, kept" // says nothing about the item
        case .noSignal:
            return "\(name): no connection, kept"
        case .lost:
            // Sent again in a later round: the server knows a play by its start, and a like is the same
            // twice. Not a bare scrobble (one without a history record): Navidrome counts every one it gets.
            guard case .scrobble = items[i].action else { return "\(name): no answer, kept" }
            items.remove(at: i)
            save()
            return "\(name): no answer, not sent again: it would count twice if the first one got there"
        case .trouble(let why):
            // To the back of the line, so an item the server chokes on doesn't hold up the others. It
            // only counts against the item when the server did take another of its kind.
            resting.insert(r.path)
            items.append(items.remove(at: i))
            guard took.contains(r.path) else { save(); return "\(name): \(why), kept" }
            return failedOnce(items.count - 1, name, why)
        case .refused(let why):
            return failedOnce(i, name, why)
        }
    }

    private func failedOnce(_ i: Int, _ name: String, _ why: String) -> String {
        let seq = items[i].seq
        failed(seqs: [seq])
        return index(of: seq) == nil ? "\(name): \(why), given up" : "\(name): \(why), kept (\(items[i].attempts))"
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

    // MARK: On disk

    /// What isn't an item, in a file of its own: the items' file stays as older apps know it.
    private struct State: Codable { var owner: String?; var play: Play? }
    private var stateFile: URL? { file?.appendingPathExtension("state") }

    private func saveState() {
        guard let stateFile, let data = try? JSONEncoder().encode(State(owner: owner, play: play)) else { return }
        write(data, stateFile)
    }

    private func load() {
        if let stateFile, let data = try? Data(contentsOf: stateFile), let state = try? JSONDecoder().decode(State.self, from: data) {
            owner = state.owner
            play = state.play
            if play?.state == .goingOn { play?.state = .left } // the app was killed
        }
        guard let file, let data = try? Data(contentsOf: file) else { return }
        guard let raw = try? JSONSerialization.jsonObject(with: data) as? [Any] else {
            // Damaged, or a newer app keeps it differently: put aside, not written over.
            let aside = file.appendingPathExtension("unreadable")
            try? FileManager.default.removeItem(at: aside)
            try? FileManager.default.moveItem(at: file, to: aside)
            return
        }
        for o in raw {
            if o is [String: Any], let d = try? JSONSerialization.data(withJSONObject: o),
               let item = try? JSONDecoder().decode(Item.self, from: d) { items.append(item) } else { unread.append(o) }
        }
        nextSeq = (raw.compactMap { ($0 as? [String: Any])?["seq"] as? Int }.max() ?? 0) + 1
    }

    private func save() {
        guard let file, var data = try? JSONEncoder().encode(items) else { return }
        if !unread.isEmpty, let mine = try? JSONSerialization.jsonObject(with: data) as? [Any],
           let all = try? JSONSerialization.data(withJSONObject: mine + unread) { data = all }
        write(data, file)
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
