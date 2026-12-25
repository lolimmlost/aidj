import Foundation

/**
 * The play queue and the place in the song on the phone's disk, so the app goes on where it was
 * after iOS closed it, offline too.
 *
 * When to save is up to the caller. It writes the whole file each time: save when something
 * changed, when the music pauses and when the app leaves the screen, not every second.
 *
 * A file that is damaged, or written by a newer version of the app, reads as an empty queue.
 */
public struct PlayQueueStore {
    /// How far a song was, and when that was.
    public struct Position: Codable, Equatable {
        /// The entry it belongs to: it says nothing about any other song.
        public var entry: PlayQueue.Entry.ID
        public var seconds: Double
        /// When the song was at `seconds`; not when that was saved, read or sent on. Stamped
        /// with a new time, an old place would win from where another device is now.
        public var takenAt: Date
        /// It was playing then. The music stopped with the app, so go on from `seconds`.
        public var wasPlaying: Bool

        public init(entry: PlayQueue.Entry.ID, seconds: Double, takenAt: Date, wasPlaying: Bool) {
            self.entry = entry
            self.seconds = seconds.isFinite ? max(0, seconds) : 0 // a player that has just loaded doesn't know
            self.takenAt = takenAt
            self.wasPlaying = wasPlaying
        }
    }

    public struct Saved: Codable, Equatable {
        public var queue: PlayQueue
        public var position: Position?
        /// When the queue last changed here, also by going to another song.
        public var changedAt: Date?
        /// When the list itself did: tells whether this one or the server's is newer.
        public var listAt: Date?
        /// Whose it is: an account's id.
        public var owner: String?
        /// Songs that come after these, which the app never got.
        public var more: Int?

        public init(queue: PlayQueue = PlayQueue(), position: Position? = nil, changedAt: Date? = nil,
                    listAt: Date? = nil, owner: String? = nil, more: Int? = nil) {
            self.queue = queue
            self.position = position
            self.changedAt = changedAt
            self.listAt = listAt
            self.owner = owner
            self.more = more
        }
    }

    /// Goes up when an older app can't read the file any more. A new optional field needs no new version.
    static let version = 1

    public let file: URL
    /// Told why a file couldn't be written or read.
    public var log: (String) -> Void

    public init(file: URL, log: @escaping (String) -> Void = { _ in }) {
        self.file = file
        self.log = log
    }

    private struct Header: Codable { var version: Int }
    private struct Contents: Codable {
        var version: Int
        var saved: Saved
    }

    /// The file is replaced in one go: when that fails, or the app is closed meanwhile, the one
    /// before is still there. Call it from one queue at a time, so the last one wins.
    @discardableResult
    public func save(_ saved: Saved) -> Bool {
        do {
            let encoder = JSONEncoder()
            encoder.nonConformingFloatEncodingStrategy = .convertToString(positiveInfinity: "inf", negativeInfinity: "-inf", nan: "nan")
            let data = try encoder.encode(Contents(version: Self.version, saved: saved))
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: file, options: .atomic)
            return true
        } catch {
            log("queue not saved: \(error.localizedDescription)")
            return false
        }
    }

    /// What was saved last; an empty queue when there is nothing, or nothing it can read. A phone
    /// that has restarted can't read it before the first unlock: load again then, before saving.
    public func load() -> Saved {
        guard FileManager.default.fileExists(atPath: file.path) else { return Saved() }
        let data: Data
        do { data = try Data(contentsOf: file) } catch {
            log("queue file can't be read now, starting empty: \(error.localizedDescription)")
            return Saved()
        }
        do {
            let decoder = JSONDecoder()
            decoder.nonConformingFloatDecodingStrategy = .convertFromString(positiveInfinity: "inf", negativeInfinity: "-inf", nan: "nan")
            // The version first: the rest of a newer file may look different.
            let version = try decoder.decode(Header.self, from: data).version
            guard version <= Self.version else {
                log("queue file is version \(version), this app reads \(Self.version): starting empty")
                return Saved()
            }
            var saved = try decoder.decode(Contents.self, from: data).saved
            if saved.position?.entry != saved.queue.current?.id { saved.position = nil }
            return saved
        } catch {
            log("queue file is damaged, starting empty: \(error)")
            return Saved()
        }
    }
}
