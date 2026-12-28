import Foundation

/// Two songs you have mixed, one after the other, and what you think of it: your book of known transitions
/// (GET /api/dj/known-transitions). The server fills it from your sets; your word on a pair is only ever yours.
public struct LabKnown: Decodable, Identifiable, Sendable {
    /// `lab`: mixed in a set, not judged yet.
    public enum Status: String, Codable, Sendable { case lab, proven, needsWork = "needs_work", idea }
    /// What it does to the night.
    public enum Role: String, Codable, CaseIterable, Sendable {
        case stable, build, plateau, breather, cooldown
        public var name: String { self == .build ? "Build up" : rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
    }

    /// One way to mix the two: how, how long, from which bar of the first song, and with which one the second begins.
    public struct Take: Decodable, Equatable, Sendable {
        public let kind: String, bars: Int, entryA: Int?, cueB: Int?
        /// The whole mix, when it was kept: with its cut and its filter.
        var exact: LabPlan?
        /// How often you played it this way.
        public var count: Int?
        public init(kind: String, bars: Int, entryA: Int?, cueB: Int?) { (self.kind, self.bars, self.entryA, self.cueB) = (kind, bars, entryA, cueB) }
        public init(_ p: LabPlan) {
            self.init(kind: p.kind.rawValue, bars: p.N, entryA: p.entryA, cueB: p.cueB)
            exact = p
        }
        private enum Keys: CodingKey { case kind, bars, entryA, cueB, exact, count }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            self.init(kind: try c.decode(String.self, forKey: .kind), bars: try c.decode(Int.self, forKey: .bars),
                      entryA: try c.decodeIfPresent(Int.self, forKey: .entryA), cueB: try c.decodeIfPresent(Int.self, forKey: .cueB))
            exact = (try? c.decodeIfPresent(LabSavedSet.Cues.self, forKey: .exact) ?? nil).flatMap { LabPlan($0, .dropchain) }
            count = try? c.decodeIfPresent(Int.self, forKey: .count) ?? nil
        }

        public var summary: String { "\(kind), \(bars) bars" }
        /// For the server: the four it knows, and the whole mix.
        public var json: [String: Any] {
            var o: [String: Any] = ["kind": kind, "bars": bars, "entryA": entryA ?? NSNull(), "cueB": cueB ?? NSNull()]
            if let p = exact {
                o["exact"] = ["kind": p.kind.rawValue, "entryA": p.entryA, "cueB": p.cueB, "N": p.N, "S": p.S, "kill": p.kill, "bass": p.bass.rawValue, "endA": p.endA, "deB": p.deB, "hold": 0, "depth": p.depth?.rawValue ?? NSNull()] as [String: Any]
            }
            return o
        }
        /// The same way to mix the two.
        public func isSame(as o: Take) -> Bool {
            guard kind == o.kind, bars == o.bars, entryA == o.entryA, cueB == o.cueB else { return false }
            guard let p = exact, let q = o.exact else { return true }
            return p.S == q.S && p.kill == q.kill && p.bass == q.bass && (p.depth ?? .sub) == (q.depth ?? .sub)
        }

        func isOf(_ p: LabPlan) -> Bool { kind == p.kind.rawValue && bars == p.N && (entryA ?? p.entryA) == p.entryA && (cueB ?? p.cueB) == p.cueB }

        /// The entry of B that puts its drop where it was then.
        private func entry(_ B: LabAnalysis) -> LabRecipe.Entry? {
            guard let cueB, LabPlan.target(B, nil) != cueB + bars else { return nil }
            return [.firstDrop, .mainDrop].first { LabPlan.target(B, $0) == cueB + bars }
        }

        /// What to ask the rules for, to get this one again (takeRecipe in src/lib/dj-lab/known-takes.ts).
        func recipe(into B: LabAnalysis) -> LabRecipe {
            var r = LabRecipe(bars: bars, outAt: entryA)
            switch kind {
            case "chain", "swap": (r.mode, r.kind, r.entry) = (.dropchain, kind == "chain" ? .chain : .swap, entry(B))
            case "playout": (r.exit, r.entry) = (.end, entry(B))
            case "intro": (r.mode, r.cue) = (.classic, "intro")
            case "droplands", "longoutro": r.mode = .classic
            default: break
            }
            return r
        }
    }

    public let id, fromSongId, toSongId: String
    public let from: LabThumb.Song, to: LabThumb.Song
    /// The ways you have mixed it in a set, the most played first.
    public let techniques: [Take]
    let setBpm: Double?
    /// How often you have played it.
    public let plays: Int
    /// The way you chose to mix it.
    public let preferred: Take?
    public let role: Role?, status: Status, note: String?

    private enum Keys: CodingKey { case id, fromSongId, toSongId, fromTitle, fromArtist, toTitle, toArtist, techniques, setBpm, plays, preferred, role, status, note }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        (id, fromSongId, toSongId) = (try c.decode(String.self, forKey: .id), try c.decode(String.self, forKey: .fromSongId), try c.decode(String.self, forKey: .toSongId))
        func text(_ key: Keys) -> String { (try? c.decode(String.self, forKey: key)) ?? "" }
        from = .init(id: fromSongId, title: text(.fromTitle), artist: text(.fromArtist))
        to = .init(id: toSongId, title: text(.toTitle), artist: text(.toArtist))
        techniques = (try? c.decode([Take].self, forKey: .techniques)) ?? []
        setBpm = try? c.decodeIfPresent(Double.self, forKey: .setBpm) ?? nil
        plays = (try? c.decode(Int.self, forKey: .plays)) ?? 0
        preferred = try? c.decodeIfPresent(Take.self, forKey: .preferred) ?? nil
        role = try? c.decodeIfPresent(Role.self, forKey: .role) ?? nil
        status = (try? c.decode(Status.self, forKey: .status)) ?? .lab
        note = try? c.decodeIfPresent(String.self, forKey: .note) ?? nil
    }

    /// The way to mix it. With "needs work" the rules decide again.
    var take: Take? { status == .needsWork ? nil : preferred }

    /// To hear it, mixed this way; nil: as the rules would.
    public func mix(_ take: Take?) -> LabSavedSet.Mix {
        func song(_ s: LabThumb.Song) -> LabSavedSet.Song { .init(id: s.id, title: s.title, artist: s.artist) }
        let id = "\(self.id) \(take.map { "\($0.summary) \($0.entryA ?? -1) \($0.cueB ?? -1) \($0.exact?.kill ?? -1)" } ?? "rules")"
        return .init(id: id, from: song(from), to: song(to), bpm: setBpm ?? 0, mode: .dropchain, chosen: take)
    }

    /// What there is to write down once you have said what is off. The server keeps 500 characters.
    public static func note(_ old: String?, add new: String) -> String {
        String([old, new].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n").suffix(500))
    }
}

/// The book, to look a pair up in.
public struct LabBook: Sendable {
    public private(set) var all: [LabKnown]
    private var place: [String: Int] = [:]
    public init(_ all: [LabKnown] = []) {
        self.all = all
        for (i, k) in all.enumerated() { place[k.fromSongId + ">" + k.toSongId] = i }
    }

    public subscript(_ from: String, _ to: String) -> LabKnown? { place[from + ">" + to].map { all[$0] } }

    /// After the server has taken your word.
    public mutating func put(_ k: LabKnown) {
        if let i = place[k.fromSongId + ">" + k.toSongId] { all[i] = k } else { place[k.fromSongId + ">" + k.toSongId] = all.count; all.append(k) }
    }

    /// The songs you have a proven transition into from this one, the most played first.
    func proven(from id: String) -> [LabKnown] {
        all.enumerated().filter { $1.fromSongId == id && $1.status == .proven }.sorted { ($1.element.plays, $0.offset) < ($0.element.plays, $1.offset) }.map(\.element)
    }
}
