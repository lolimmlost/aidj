import Foundation

/// A song from the library (a Subsonic `child` entry).
public struct AIDJSong: Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let artist: String
    public let album: String?
    public let albumId: String?
    public let duration: Double
    /// File extension of the original (flac, mp3…): the stream is the raw file.
    public let suffix: String
    /// BPM tag from the file, when there is one.
    public let bpmTag: Double?
    public let starred: Bool

    public init(id: String, title: String, artist: String, album: String? = nil, albumId: String? = nil,
                duration: Double = 0, suffix: String = "mp3", bpmTag: Double? = nil, starred: Bool = false) {
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumId = albumId
        self.duration = duration
        self.suffix = suffix
        self.bpmTag = bpmTag
        self.starred = starred
    }

    /// From a Subsonic JSON song object.
    public init?(subsonic s: [String: Any]) {
        guard let id = s["id"] as? String, !id.isEmpty else { return nil }
        let bpm = AIDJSong.number(s["bpm"])
        self.init(id: id,
                  title: s["title"] as? String ?? "Unknown",
                  artist: s["artist"] as? String ?? "",
                  album: s["album"] as? String,
                  albumId: s["albumId"] as? String,
                  duration: AIDJSong.number(s["duration"]) ?? 0,
                  suffix: (s["suffix"] as? String)?.lowercased() ?? "mp3",
                  bpmTag: (bpm ?? 0) > 0 ? bpm : nil,
                  starred: s["starred"] != nil)
    }

    static func number(_ v: Any?) -> Double? {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        if let n = v as? NSNumber { return n.doubleValue }
        return nil
    }
}

public struct AIDJPlaylist: Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let count: Int

    public init(id: String, name: String, count: Int) {
        self.id = id
        self.name = name
        self.count = count
    }

    /// The user's starred songs, shown as a playlist.
    public static let liked = AIDJPlaylist(id: "__starred", name: "Liked songs", count: 0)
    public var isLiked: Bool { id == AIDJPlaylist.liked.id }
}

/// The Lab's beat grid for a song (GET /api/dj/grids?id=).
public struct BeatGrid: Hashable, Sendable {
    public let bpm: Double
    /// Time of bar 0's downbeat, seconds.
    public let bar0: Double
    public let barLen: Double
    public let nBars: Int
    public let first: Int?
    public let last: Int?
    public let drop: Int?
    /// Mean full-band level in dB, a rough energy figure.
    public let energy: Double?

    public init(bpm: Double, bar0: Double, barLen: Double, nBars: Int = 0, first: Int? = nil, last: Int? = nil,
                drop: Int? = nil, energy: Double? = nil) {
        self.bpm = bpm
        self.bar0 = bar0
        self.barLen = barLen
        self.nBars = nBars
        self.first = first
        self.last = last
        self.drop = drop
        self.energy = energy
    }

    /// From the grid file's `analysis` object; nil without a usable tempo.
    public init?(analysis a: [String: Any]) {
        guard let bpm = AIDJSong.number(a["bpm"]), let bar0 = AIDJSong.number(a["bar0"]),
              let barLen = AIDJSong.number(a["barLen"]), bpm > 0, barLen > 0 else { return nil }
        var energy: Double?
        if let ef = a["ef"] as? [Any] {
            let v = ef.compactMap(AIDJSong.number)
            if !v.isEmpty { energy = v.reduce(0, +) / Double(v.count) }
        }
        self.init(bpm: bpm, bar0: bar0, barLen: barLen, nBars: (a["nBars"] as? Int) ?? 0,
                  first: a["first"] as? Int, last: a["last"] as? Int, drop: a["drop"] as? Int, energy: energy)
    }

    public var beatLen: Double { barLen / 4 }
    public func barTime(_ n: Int) -> Double { bar0 + Double(n) * barLen }

    public struct Cue: Hashable, Sendable {
        public let label: String
        public let sec: Double
    }

    /// Suggested cues: first downbeat, the drop, and 16 bars before the last bar.
    public var autoCues: [Cue] {
        let firstBar = first ?? 0
        var out = [Cue(label: "Start", sec: barTime(firstBar))]
        if let d = drop, d > firstBar { out.append(Cue(label: "Drop", sec: barTime(d))) }
        let lastBar = last ?? (nBars - 1)
        let mixOut = max(firstBar + 8, lastBar - 16)
        if mixOut < lastBar { out.append(Cue(label: "Mix out", sec: barTime(mixOut))) }
        return out
    }

    public var mixOutCue: Double? { autoCues.first { $0.label == "Mix out" }?.sec }

    public func snapToBeat(_ t: Double) -> Double {
        guard beatLen > 0 else { return t }
        return max(0, bar0 + ((t - bar0) / beatLen).rounded() * beatLen)
    }

    /// The first bar start at or after `t`.
    public func nextBar(after t: Double) -> Double {
        guard barLen > 0 else { return t }
        return bar0 + ((t - bar0) / barLen).rounded(.up) * barLen
    }
}
