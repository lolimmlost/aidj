import Foundation

/// A 👍 or 👎 for one song after another.
public struct LabThumb: Codable, Equatable, Sendable {
    public struct Song: Codable, Equatable, Sendable {
        public let id, title, artist: String
        public init(id: String, title: String, artist: String) { (self.id, self.title, self.artist) = (id, title, artist) }
        public init(_ s: AIDJSong) { self.init(id: s.id, title: s.title, artist: s.artist) }

        /// The same song: by its id, or by artist and title, for a new tag can give the file a new id.
        public func isSame(as o: Song) -> Bool { id == o.id || key == o.key }

        private var key: String {
            func plain(_ s: String) -> String {
                s.lowercased().decomposedStringWithCompatibilityMapping.replacingOccurrences(of: "[^a-z0-9]+", with: " ", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
            }
            let split = artist.range(of: ",|&| x | feat\\.? | ft\\.? ", options: [.regularExpression, .caseInsensitive])
            return plain(split.map { String(artist[..<$0.lowerBound]) } ?? artist) + "|" + plain(title)
        }
    }

    public let from: Song, to: Song, up: Bool, at: Date
    public init(from: Song, to: Song, up: Bool, at: Date = Date()) { (self.from, self.to, self.up, self.at) = (from, to, up, at) }
}

/// The song to mix in next: which ones go with what plays, and in what order (src/lib/dj-lab/crate.ts and pick.ts).
public enum LabPick {
    /// More than that, and a stretched song sounds wrong.
    public static let maxStretch = 0.08
    /// Tempos this close (in %) are the same: then the rest of the score decides.
    private static let tempoStep = 2.0
    /// Songs that have to come in after a tempo jump before one that goes back.
    static let settle = 4

    public struct Song: Sendable {
        public let song: AIDJSong
        public let analysis: LabAnalysis
        public init(_ song: AIDJSong, _ analysis: LabAnalysis) { (self.song, self.analysis) = (song, analysis) }
    }

    /// How much slower and faster than the set a song may be, in %.
    public struct Window: Codable, Equatable, Sendable {
        public var down: Double, up: Double
        public init(down: Double = 4, up: Double = 4) { (self.down, self.up) = (down, up) }
        /// It aims at its middle.
        var aim: Double { (up - down) / 2 }
    }

    public struct Candidate: Sendable {
        public let song: AIDJSong
        /// Counted as it goes with the set.
        public let analysis: LabAnalysis
        /// How much faster it plays than it is, in %.
        public let stretch: Double
        public let score: Double
        public var reasons: [String], warnings: [String]
        /// What your thumbs say about it after the song that plays.
        public var thumb: Bool?
        /// It turns the tempo back that a jump has just changed.
        var turnsBack = false
    }

    /// The set's last tempo jump, and how many songs have come in since.
    public struct LastJump: Equatable, Sendable {
        let up: Bool, since: Int

        /// `jumps`: how each song of the set came in, the first one first.
        public init?(_ jumps: [LabPlan.Jump?]) {
            guard let i = jumps.lastIndex(where: { $0 != nil }), let j = jumps[i] else { return nil }
            (up, since) = (j.toBpm >= j.fromBpm, jumps.count - 1 - i)
        }
    }

    /// Songs that can be stretched to the set's tempo: the closest to where the window aims first, in steps of 2 %, then
    /// those that hit as hard, sit cleanly on their beat and are by somebody else.
    public static func rank(after now: Song, _ pool: [Song], setBpm: Double, played: Set<String>, mode: LabRecipe.Mode = .dropchain, window: Window? = nil) -> [Candidate] {
        let target = window?.aim ?? 0, bass = now.analysis.bassWeight
        var out: [(c: Candidate, step: Double)] = []
        for p in pool where p.song.id != now.song.id && !played.contains(p.song.id) {
            let a = p.analysis.fitted(to: setBpm), stretch = setBpm / a.bpm - 1
            guard abs(stretch) <= maxStretch else { continue }
            let faster = (a.bpm / setBpm - 1) * 100
            if let window, faster > window.up + 1e-9 || faster < -window.down - 1e-9 { continue }
            var reasons: [String] = [], warnings: [String] = []
            if p.song.starred { reasons.append("♥ liked") }
            if let meter = a.meterName { reasons.append("\(meter) · \(Int(LabMath.round(p.analysis.bpm))) BPM") }
            if mode == .dropchain, a.drop == nil { warnings.append("no clear drop") }
            let heavier = a.bassWeight - bass
            if heavier < -3 { warnings.append("lighter drop") }
            if a.gridConf < 0.2 { warnings.append("loose beat grid") }
            if abs(stretch) > 0.04 { warnings.append("big stretch (pitch shifts)") }
            let sameArtist = p.song.artist.lowercased() == now.song.artist.lowercased()
            if sameArtist { warnings.append("same artist") }
            // A liked song ranks as if it were 1 % closer.
            let away = abs(faster - target) - (p.song.starred ? 1 : 0)
            let close = 0.45 * max(0, 1 - away / (maxStretch * 100)), hits = 0.25 * min(1, max(0, (heavier + 3) / 6)), clean = 0.15 * min(1, a.gridConf / 0.5)
            let score = close + hits + clean + (sameArtist ? 0 : 0.15) - (mode == .dropchain && a.drop == nil ? 0.3 : 0) - (a.meter != nil ? 0.1 : 0)
            out.append((Candidate(song: p.song, analysis: a, stretch: stretch * 100, score: score, reasons: reasons, warnings: warnings), LabMath.round(away / tempoStep)))
        }
        return out.sorted { ($0.step, $1.c.score) < ($1.step, $0.c.score) }.map(\.c)
    }

    /// Songs too far away to stretch, for a tempo jump: the closest first, and until some songs have followed the last
    /// jump, those that go back the other way after all the others.
    public static func rankJumps(after now: Song, _ pool: [Song], setBpm: Double, played: Set<String>, mode: LabRecipe.Mode = .dropchain, last: LastJump? = nil) -> [Candidate] {
        let held = last.flatMap { $0.since < settle ? $0.up : nil }
        return pool.compactMap { p -> Candidate? in
            guard p.song.id != now.song.id, !played.contains(p.song.id), abs(setBpm / p.analysis.fitted(to: setBpm).bpm - 1) > maxStretch else { return nil }
            let pct = (p.analysis.bpm / setBpm - 1) * 100, back = held.map { $0 != (pct > 0) } ?? false
            var warnings = back ? ["turns the tempo back"] : []
            if mode == .dropchain, p.analysis.drop == nil { warnings.append("no clear drop") }
            if p.song.artist.lowercased() == now.song.artist.lowercased() { warnings.append("same artist") }
            return Candidate(song: p.song, analysis: p.analysis, stretch: 0, score: -abs(pct), reasons: ["jump \(pct > 0 ? "+" : "")\(Int(LabMath.round(pct))) %"],
                             warnings: warnings, turnsBack: back)
        }.sorted { ($0.turnsBack ? 1 : 0, $1.score) < ($1.turnsBack ? 1 : 0, $0.score) }
    }

    /// Those you liked after this song, the most liked first, and the others; one you didn't like says so. A 👍 and a 👎
    /// cancel out.
    public static func split(_ ranked: [Candidate], after now: AIDJSong, _ thumbs: [LabThumb]) -> (liked: [Candidate], rest: [Candidate]) {
        let here = LabThumb.Song(now), mine = thumbs.filter { $0.from.isSame(as: here) }
        let scored = ranked.map { c -> (c: Candidate, net: Int) in
            let song = LabThumb.Song(c.song), net = mine.reduce(0) { $0 + ($1.to.isSame(as: song) ? ($1.up ? 1 : -1) : 0) }
            var c = c
            if net > 0 { c.thumb = true; c.reasons.insert("👍 after \(now.title)", at: 0) }
            if net < 0 { c.thumb = false; c.warnings.insert("👎 after \(now.title)", at: 0) }
            return (c, net)
        }
        return (scored.filter { $0.net > 0 }.sorted { $0.net > $1.net }.map(\.c), scored.filter { $0.net <= 0 }.map(\.c))
    }

    public enum Why: String, Codable, Sendable { case proven = "proven transition", liked = "liked transition", window = "tempo window", stretch, jump = "tempo jump" }

    /// The next song by itself: a transition you called proven, in the order given; one you liked after this one; the best in
    /// the tempo window; anything that can be stretched; and rather a tempo jump than silence. Never one you didn't like
    /// after this song.
    public static func auto(after now: Song, _ pool: [Song], setBpm: Double, played: Set<String>, mode: LabRecipe.Mode = .dropchain, window: Window = Window(),
                            last: LastJump? = nil, thumbs: [LabThumb] = [], proven: [String] = []) -> (song: AIDJSong, why: Why)? {
        func first(_ why: Why, _ list: [Candidate]) -> (song: AIDJSong, why: Why)? { list.first { $0.thumb != false }.map { ($0.song, why) } }
        let all = split(rank(after: now, pool, setBpm: setBpm, played: played, mode: mode), after: now.song, thumbs)
        let near = all.liked + all.rest
        if let p = first(.proven, proven.compactMap { id in near.first { $0.song.id == id } }) { return p }
        if let p = first(.liked, all.liked) { return p }
        if let p = first(.window, split(rank(after: now, pool, setBpm: setBpm, played: played, mode: mode, window: window), after: now.song, thumbs).rest) { return p }
        if let p = first(.stretch, all.rest) { return p }
        let jumps = split(rankJumps(after: now, pool, setBpm: setBpm, played: played, mode: mode, last: last), after: now.song, thumbs)
        return first(.jump, jumps.liked + jumps.rest)
    }
}
