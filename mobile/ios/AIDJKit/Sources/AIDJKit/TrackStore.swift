import Foundation

/**
 * Songs kept on the device (#616): the bookkeeping, no networking and no UI.
 *
 * Files live in one folder as `<key>.<ext>`, with `index.json` next to them.
 * A key is the song id plus the version stored (`original`, or a transcode such
 * as `mp3-320`), so a FLAC and a smaller copy of the same song can coexist.
 *
 * Three kinds:
 *   - kept:     the user asked to keep it; never dropped automatically
 *   - auto:     played or downloaded ahead; dropped least recently used first,
 *               only when space runs low (or past an optional cap)
 *   - upcoming: not a stored kind, the caller passes the songs it is about to
 *               play as `protect` so they are never dropped
 *
 * A file becomes visible only through `commit`, after the download finished
 * and passed its checks; until then it is a `.part` file the store ignores.
 * Files that vanish (deleted by hand, or by iOS if the folder is purgeable)
 * are dropped from the index on the next `reconcile`.
 *
 * Not thread-safe: use it from one serial queue.
 */
public final class TrackStore {
    public enum Kind: String, Codable { case auto, kept }

    /// What the offline screen shows (saved with the download).
    public struct SongMeta: Codable, Equatable {
        public var title: String
        public var artist: String
        public var album: String?
        public var durationSec: Double?
        public var albumId: String?
        public init(title: String, artist: String, album: String? = nil, durationSec: Double? = nil, albumId: String? = nil) {
            self.title = title
            self.artist = artist
            self.album = album
            self.durationSec = durationSec
            self.albumId = albumId
        }
    }

    public struct Entry: Codable, Equatable {
        public let key: String
        public let songId: String
        /// "original", or "<format>-<kbps>" for a transcode.
        public let version: String
        public let fileName: String
        public var bytes: Int64
        public var kind: Kind
        public var addedAt: Date
        public var lastUsed: Date
        /// Song info and cover file (nil in indexes written before Phase 1.5).
        public var meta: SongMeta?
        public var artFile: String?
    }

    public struct Policy: Equatable {
        /// Keep at least this much free on the device (whichever is larger).
        public var minFreeBytes: Int64
        public var minFreeFraction: Double
        /// Optional ceiling for the whole store; nil = use the available storage.
        public var capBytes: Int64?

        public init(minFreeBytes: Int64 = 1_000_000_000, minFreeFraction: Double = 0, capBytes: Int64? = nil) {
            self.minFreeBytes = minFreeBytes
            self.minFreeFraction = minFreeFraction
            self.capBytes = capBytes
        }
    }

    public struct Totals: Equatable {
        public var count = 0
        public var bytes: Int64 = 0
        public var keptBytes: Int64 = 0
        public var autoBytes: Int64 = 0
    }

    public enum StoreError: Error, Equatable {
        case missingPart
        case sizeMismatch(expected: Int64, got: Int64)
        case empty
    }

    public let directory: URL
    private let fm: FileManager
    private let now: () -> Date
    private var entries: [String: Entry] = [:]
    private var indexURL: URL { directory.appendingPathComponent("index.json") }

    public init(directory: URL, fileManager: FileManager = .default, now: @escaping () -> Date = Date.init) {
        self.directory = directory
        self.fm = fileManager
        self.now = now
        try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        load()
        reconcile()
    }

    // MARK: Keys

    public static func key(songId: String, version: String) -> String {
        let safe = songId.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        let v = version.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        return "\(safe)~\(v)"
    }

    /// File extension for a response's Content-Type; nil when AVFoundation can't play it.
    public static func fileExtension(contentType: String?) -> String? {
        let t = (contentType ?? "").lowercased().split(separator: ";").first.map(String.init)?
            .trimmingCharacters(in: .whitespaces) ?? ""
        switch t {
        case "audio/mpeg", "audio/mp3", "audio/mpeg3": return "mp3"
        case "audio/flac", "audio/x-flac": return "flac"
        case "audio/mp4", "audio/x-m4a", "audio/m4a", "audio/aac-mp4": return "m4a"
        case "audio/aac", "audio/aacp", "audio/x-aac": return "aac"
        case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
        case "audio/aiff", "audio/x-aiff": return "aiff"
        case "audio/x-caf": return "caf"
        default: return nil
        }
    }

    // MARK: Lookup

    /// The stored file for a song (the original when there is one, else the newest copy).
    /// Marks it used, so it is the last to be dropped.
    @discardableResult
    public func file(for songId: String, touch: Bool = true) -> URL? {
        guard var e = best(for: songId) else { return nil }
        let url = directory.appendingPathComponent(e.fileName)
        guard fm.fileExists(atPath: url.path) else {
            entries[e.key] = nil
            save()
            return nil
        }
        if touch {
            e.lastUsed = now()
            entries[e.key] = e
            save()
        }
        return url
    }

    public func contains(_ songId: String) -> Bool { best(for: songId) != nil }

    public func entry(for songId: String) -> Entry? { best(for: songId) }

    public var allEntries: [Entry] { entries.values.sorted { $0.lastUsed > $1.lastUsed } }

    public var totals: Totals {
        var t = Totals()
        for e in entries.values {
            t.count += 1
            t.bytes += e.bytes
            if e.kind == .kept { t.keptBytes += e.bytes } else { t.autoBytes += e.bytes }
        }
        return t
    }

    private func best(for songId: String) -> Entry? {
        let mine = entries.values.filter { $0.songId == songId }
        return mine.first { $0.version == "original" } ?? mine.max { $0.addedAt < $1.addedAt }
    }

    // MARK: Writing

    /// Where to write a download in progress. Never seen as stored until `commit`.
    public func partURL(songId: String, version: String) -> URL {
        directory.appendingPathComponent(TrackStore.key(songId: songId, version: version) + ".part")
    }

    /// Move a finished download into the store. `expectedBytes` (the response's
    /// Content-Length) is checked when known; a transcode has none.
    @discardableResult
    public func commit(songId: String, version: String, ext: String, from part: URL,
                       expectedBytes: Int64?, kind: Kind = .auto, meta: SongMeta? = nil) throws -> Entry {
        guard fm.fileExists(atPath: part.path) else { throw StoreError.missingPart }
        let size = (try? fm.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.int64Value ?? 0
        guard size > 0 else {
            try? fm.removeItem(at: part)
            throw StoreError.empty
        }
        if let expectedBytes, expectedBytes > 0, expectedBytes != size {
            try? fm.removeItem(at: part)
            throw StoreError.sizeMismatch(expected: expectedBytes, got: size)
        }
        let key = TrackStore.key(songId: songId, version: version)
        let name = "\(key).\(ext)"
        let dest = directory.appendingPathComponent(name)
        try? fm.removeItem(at: dest)
        try fm.moveItem(at: part, to: dest)
        let t = now()
        let previous = entries[key]
        // Replacing an older copy: drop its file if the extension changed.
        if let previous, previous.fileName != name {
            try? fm.removeItem(at: directory.appendingPathComponent(previous.fileName))
        }
        var e = Entry(key: key, songId: songId, version: version, fileName: name, bytes: size,
                      kind: previous?.kind == .kept ? .kept : kind, addedAt: t, lastUsed: t)
        e.meta = meta ?? previous?.meta ?? entries.values.first { $0.songId == songId && $0.meta != nil }?.meta
        e.artFile = previous?.artFile ?? entries.values.first { $0.songId == songId && $0.artFile != nil }?.artFile
        entries[key] = e
        save()
        return e
    }

    /// Fill in song info for a stored song (songs stored before info was saved).
    public func setMeta(_ meta: SongMeta, songId: String) {
        var changed = false
        for (k, var e) in entries where e.songId == songId && e.meta != meta {
            e.meta = meta
            entries[k] = e
            changed = true
        }
        if changed { save() }
    }

    /// Where a song's cover goes; record it with `setArt` once written.
    public func artURL(songId: String) -> URL {
        directory.appendingPathComponent(TrackStore.key(songId: songId, version: "art") + ".img")
    }

    public func setArt(songId: String) {
        let name = artURL(songId: songId).lastPathComponent
        guard fm.fileExists(atPath: directory.appendingPathComponent(name).path) else { return }
        for (k, var e) in entries where e.songId == songId {
            e.artFile = name
            entries[k] = e
        }
        save()
    }

    public func setKind(_ kind: Kind, songId: String) {
        for (k, var e) in entries where e.songId == songId {
            e.kind = kind
            entries[k] = e
        }
        save()
    }

    /// Delete every stored copy of these songs. Returns the bytes freed.
    @discardableResult
    public func remove(songIds: Set<String>) -> Int64 {
        var freed: Int64 = 0
        for (k, e) in entries where songIds.contains(e.songId) {
            try? fm.removeItem(at: directory.appendingPathComponent(e.fileName))
            if let art = e.artFile { try? fm.removeItem(at: directory.appendingPathComponent(art)) }
            freed += e.bytes
            entries[k] = nil
        }
        save()
        return freed
    }

    /// Delete everything of a kind (nil = everything), including stray `.part` files.
    @discardableResult
    public func removeAll(kind: Kind? = nil) -> Int64 {
        let ids = Set(entries.values.filter { kind == nil || $0.kind == kind }.map(\.songId))
        let freed = remove(songIds: ids)
        if kind == nil { removeParts() }
        return freed
    }

    public func removeParts() {
        let files = (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        for f in files where f.pathExtension == "part" { try? fm.removeItem(at: f) }
    }

    // MARK: Space

    /// Bytes that must be freed: below the free-space floor, or over the cap.
    public func bytesToFree(freeBytes: Int64, volumeBytes: Int64, policy: Policy) -> Int64 {
        let floor = max(policy.minFreeBytes, Int64(Double(volumeBytes) * policy.minFreeFraction))
        var need = max(0, floor - freeBytes)
        if let cap = policy.capBytes { need = max(need, totals.bytes - cap) }
        return need
    }

    /// Whether a download of `bytes` fits without dropping protected or kept songs.
    public func canFit(bytes: Int64, freeBytes: Int64, volumeBytes: Int64, policy: Policy, protect: Set<String>) -> Bool {
        let floor = max(policy.minFreeBytes, Int64(Double(volumeBytes) * policy.minFreeFraction))
        let droppable = entries.values.filter { $0.kind == .auto && !protect.contains($0.songId) }.reduce(Int64(0)) { $0 + $1.bytes }
        if let cap = policy.capBytes, totals.bytes - droppable + bytes > cap { return false }
        return freeBytes + droppable - bytes >= floor
    }

    /// The auto songs to drop to free `bytes`, least recently used first.
    /// Never kept songs, never `protect`ed ones (the current and upcoming songs).
    public func evictionCandidates(toFree bytes: Int64, protect: Set<String>) -> [Entry] {
        guard bytes > 0 else { return [] }
        var out: [Entry] = []
        var freed: Int64 = 0
        let lru = entries.values
            .filter { $0.kind == .auto && !protect.contains($0.songId) }
            .sorted { $0.lastUsed < $1.lastUsed }
        for e in lru {
            if freed >= bytes { break }
            out.append(e)
            freed += e.bytes
        }
        return out
    }

    /// Drop what `evictionCandidates` picks. Returns the entries dropped.
    @discardableResult
    public func evict(toFree bytes: Int64, protect: Set<String>) -> [Entry] {
        let drop = evictionCandidates(toFree: bytes, protect: protect)
        for e in drop {
            try? fm.removeItem(at: directory.appendingPathComponent(e.fileName))
            if let art = e.artFile, !entries.values.contains(where: { $0.songId == e.songId && $0.key != e.key }) {
                try? fm.removeItem(at: directory.appendingPathComponent(art))
            }
            entries[e.key] = nil
        }
        if !drop.isEmpty { save() }
        return drop
    }

    // MARK: Index

    /// Forget entries whose file is gone; drop stray `.part` files older than a day.
    public func reconcile() {
        var changed = false
        for (k, e) in entries where !fm.fileExists(atPath: directory.appendingPathComponent(e.fileName).path) {
            entries[k] = nil
            changed = true
        }
        let files = (try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for f in files where f.pathExtension == "part" {
            let m = (try? f.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if now().timeIntervalSince(m) > 86_400 { try? fm.removeItem(at: f) }
        }
        if changed { save() }
    }

    private func load() {
        guard let data = try? Data(contentsOf: indexURL) else { return }
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .secondsSince1970
        guard let list = try? dec.decode([Entry].self, from: data) else { return }
        entries = Dictionary(list.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
    }

    private func save() {
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .secondsSince1970
        guard let data = try? enc.encode(Array(entries.values)) else { return }
        try? data.write(to: indexURL, options: .atomic)
    }
}

/// What to download, in what order, and in which version (#616). Pure rules.
public enum DownloadPlan {
    public enum Network: String { case wifi, cellular, constrained, offline }

    public struct Conditions: Equatable {
        public var network: Network
        public var lowPower: Bool
        public init(network: Network, lowPower: Bool) {
            self.network = network
            self.lowPower = lowPower
        }
    }

    /// The version to download on this network: the original on Wi-Fi, MP3 320
    /// (constant bitrate, so its length and seeking are exact) on mobile data.
    public static func version(for c: Conditions) -> (version: String, query: [String: String]) {
        switch c.network {
        case .wifi, .offline: return ("original", [:])
        case .cellular, .constrained: return ("mp3-320", ["format": "mp3", "maxBitRate": "320"])
        }
    }

    /// How many songs to fetch, counting the current one: current + 3 ahead normally,
    /// current + 1 in Low Power Mode, only the current one in Low Data Mode, none offline.
    public static func depth(for c: Conditions) -> Int {
        switch c.network {
        case .offline: return 0
        case .constrained: return 1
        case .wifi, .cellular: return c.lowPower ? 2 : 4
        }
    }

    /// Song ids to fetch, in order: the current song first, then the queue.
    /// Skips songs already stored and repeats.
    public static func order(current: String?, upcoming: [String], stored: (String) -> Bool, c: Conditions) -> [String] {
        var out: [String] = []
        var seen = Set<String>()
        for id in ([current].compactMap { $0 } + upcoming).prefix(depth(for: c)) where seen.insert(id).inserted {
            if !stored(id) { out.append(id) }
        }
        return out
    }
}
