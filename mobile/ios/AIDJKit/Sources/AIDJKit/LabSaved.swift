import Foundation

/// A set as the server keeps it (src/lib/dj-lab/sets.ts), played in the web Lab or in this app: enough to play it again,
/// or one of its mixes.
public struct LabSavedSet: Decodable, Identifiable, Sendable {
    /// Where a mix sat on the bars of both songs. The server's list of all sets only has the first two.
    public struct Cues: Codable, Equatable, Sendable {
        var entryA: Int?, cueB: Int?
        var kind: LabPlan.Kind?, N: Int?, S: Int?, kill: Double?, bass: LabRecipe.Bass?, depth: LabRecipe.Depth?, endA: Int?, deB: Int?, hold: Int?, jump: LabPlan.Jump?
    }

    public struct Song: Decodable, Sendable {
        public let id, title, artist: String
        /// Seconds into the set.
        public let at: Double
        /// How it came in, and how long both played. Nil for the first one.
        public let kind: LabPlan.Kind?, bars: Int?
        /// What was wished for, and what came of it.
        let recipe: LabRecipe?, cues: Cues?
        /// Your word on how it came in, given in this app.
        public let thumb: Bool?

        private enum Keys: CodingKey { case id, title, artist, at, kind, bars, recipe, cues, thumb }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            // Years of sets, from more than one version of the Lab: what can't be read isn't there.
            func maybe<T: Decodable>(_ key: Keys) -> T? { try? c.decodeIfPresent(T.self, forKey: key) ?? nil }
            (id, title, artist) = (try c.decode(String.self, forKey: .id), maybe(.title) ?? "", maybe(.artist) ?? "")
            (at, kind, bars, recipe, cues) = (maybe(.at) ?? 0, maybe(.kind), maybe(.bars), maybe(.recipe), maybe(.cues))
            thumb = (maybe(.thumb) as String?).map { $0 == "up" }
        }

        init(id: String, title: String, artist: String) {
            (self.id, self.title, self.artist, at, kind, bars, recipe, cues, thumb) = (id, title, artist, 0, nil, nil, nil, nil, nil)
        }

        /// For a thumb on it.
        public var name: LabThumb.Song { .init(id: id, title: title, artist: artist) }
        /// What to ask for when there are no exact cues: as the web Lab does it (replayRecipe).
        var wishes: LabRecipe? { recipe ?? (kind == .chain || kind == .swap ? LabRecipe(kind: kind == .chain ? .chain : .swap, bars: bars) : nil) }
    }

    public let id: String
    public let began: Date?
    /// Its tempo when it began.
    public let setBpm: Double
    let mode: LabRecipe.Mode
    /// The set this one played again.
    let replayOf: String?
    public let tracks: [Song]

    private enum Keys: CodingKey { case id, startedAt, setBpm, mode, replayOf, tracks }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        began = (try? c.decodeIfPresent(String.self, forKey: .startedAt) ?? nil).flatMap(Self.date)
        setBpm = (try? c.decode(Double.self, forKey: .setBpm)) ?? 126
        mode = (try? c.decode(LabRecipe.Mode.self, forKey: .mode)) ?? .dropchain
        replayOf = try? c.decodeIfPresent(String.self, forKey: .replayOf) ?? nil
        tracks = try c.decode([Song].self, forKey: .tracks)
    }

    private static func date(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        if let d = f.date(from: s) { return d }
        f.formatOptions.insert(.withFractionalSeconds)
        return f.date(from: s)
    }

    /// The set's tempo while this song came in: a tempo jump before it has changed it.
    func bpm(into i: Int) -> Double { tracks[..<max(0, min(i, tracks.count))].reduce(setBpm) { $1.cues?.jump.map { LabMath.round($0.toBpm * 10) / 10 } ?? $0 } }

    /// Where its last replay stopped: which song played, and the bar it had come in at. Nil when there was none, or it got
    /// to the end. As the web Lab finds it (continuation).
    public func stopped(in sets: [LabSavedSet]) -> (at: Int, fromBar: Int?)? {
        let later = sets.filter { $0.id != id && !$0.tracks.isEmpty && ($0.began ?? .distantPast) > (began ?? .distantPast) }
        for r in later.sorted(by: { $0.began! > $1.began! }) {
            // One from before a set said what it replays: it opens with the same song, and plays only this one's, in order.
            if let of = r.replayOf { if of != id { continue } } else if r.tracks[0].id != tracks.first?.id { continue }
            var at = -1, inOrder = true
            for t in r.tracks { if let j = tracks.indices.first(where: { $0 > at && tracks[$0].id == t.id }) { at = j } else { inOrder = false } }
            if r.replayOf == nil, !inOrder || r.tracks.count < 2 { continue }
            if at < 0 { continue }
            // The newest one decides.
            guard at < tracks.count - 1 else { return nil }
            let last = r.tracks[r.tracks.count - 1]
            return (at, last.id == tracks[at].id ? last.cues?.cueB : nil)
        }
        return nil
    }

    /// One of its mixes: the song at `into`, and the one before it.
    public struct Mix: Identifiable, Sendable {
        public let id: String, from: Song, to: Song
        /// The set's tempo then.
        public let bpm: Double
        let mode: LabRecipe.Mode
        /// One of the book's, not of a set: the way you chose, or one you have played.
        var chosen: LabKnown.Take?
        public var summary: String { plan?.summary ?? chosen.map { "\($0.kind), \($0.bars) bars" } ?? "\(to.kind?.rawValue ?? "mix"), \(to.bars ?? 0) bars" }
        /// Exactly how it was. Nil when only the kind and the length were kept.
        var plan: LabPlan? { chosen?.exact ?? LabPlan(to, mode) }
        func wishes(into B: LabAnalysis) -> LabRecipe? { chosen?.recipe(into: B) ?? to.wishes }

        init(id: String, from: Song, to: Song, bpm: Double, mode: LabRecipe.Mode, chosen: LabKnown.Take? = nil) {
            (self.id, self.from, self.to, self.bpm, self.mode, self.chosen) = (id, from, to, bpm, mode, chosen)
        }
    }

    /// All of them, in the order they were played.
    public var mixes: [Mix] {
        tracks.indices.dropFirst().compactMap { i in
            let a = tracks[i - 1], b = tracks[i]
            return b.kind == nil || b.bars == nil || a.id == b.id ? nil : Mix(id: "\(id) \(i)", from: a, to: b, bpm: bpm(into: i), mode: mode)
        }
    }
}

extension LabPlan {
    /// The same mix once more, to the bar.
    init?(_ s: LabSavedSet.Song, _ mode: LabRecipe.Mode) {
        guard var c = s.cues else { return nil }
        (c.kind, c.depth) = (c.kind ?? s.kind, c.depth ?? s.recipe?.depth)
        self.init(c, mode)
    }

    init?(_ c: LabSavedSet.Cues, _ mode: LabRecipe.Mode) {
        guard let kind = c.kind, let N = c.N, N > 0, let S = c.S, let entryA = c.entryA, let cueB = c.cueB, let bass = c.bass, (c.jump != nil) == (kind == .jump) else { return nil }
        self.init(mode: mode, kind: kind, N: N, S: S, entryA: entryA, cueB: cueB, bass: bass, kill: c.kill ?? 0, depth: c.depth, hold: c.hold ?? 0,
                  endA: c.endA ?? entryA + N + 1, deB: c.deB ?? cueB + S, lift: nil, breakdown: nil, how: "as in the set", jump: c.jump)
    }

    /// Whether both songs have the bars for it. One of them may be another file by now.
    func fits(_ A: LabAnalysis, _ B: LabAnalysis) -> Bool { entryA >= 0 && entryA + N <= A.nBars && cueB >= 0 && cueB + S < B.nBars }
}

/// A list from the server, `{"data": [...]}`. What can't be read is left out, and the rest still counts.
public struct LabList<T: Decodable>: Decodable {
    public let data: [T]
    private struct Maybe: Decodable { let it: T?; init(from decoder: Decoder) throws { it = try? T(from: decoder) } }
    private enum Keys: CodingKey { case data }
    public init(from decoder: Decoder) throws { data = try decoder.container(keyedBy: Keys.self).decode([Maybe].self, forKey: .data).compactMap(\.it) }
}
/// One thing from the server, `{"data": ...}`.
public struct LabOne<T: Decodable>: Decodable { public let data: T }
