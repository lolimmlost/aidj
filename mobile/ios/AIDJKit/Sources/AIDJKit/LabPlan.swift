import Foundation

/// How to mix one song into another. Anything left out goes by the rules.
public struct LabRecipe: Codable, Equatable, Sendable {
    public enum Mode: String, Codable, Sendable { case dropchain, classic }
    public enum Bass: String, Codable, Sendable { case swap, sweep }
    /// What goes away before the drop: the lows (`sub`), everything under 300 Hz of both songs, or more and more of it.
    public enum Depth: String, Codable, Sendable { case sub, full, rise }
    /// Where the playing song goes out: after this drop, into its next one, or at its end.
    public enum Exit: String, Codable, Sendable { case section, nextDrop = "next-drop", end }
    /// Where the next song comes in: on its first drop, its main one, or from the top.
    public enum Entry: String, Codable, Sendable { case firstDrop = "first-drop", mainDrop = "main-drop", intro }
    public enum Kind: String, Codable, Sendable { case chain, swap }

    public var mode: Mode?, kind: Kind?, bass: Bass?
    /// How long the two play together, in bars, and for how long before the drop the bass is gone.
    public var bars: Int?, kill: Double?
    public var depth: Depth?
    /// "intro": from the top, though its drop is near the beginning (classic).
    public var cue: String?
    public var exit: Exit?, entry: Entry?
    /// The earliest bar to begin at.
    public var outAt: Int?

    public init(mode: Mode? = nil, kind: Kind? = nil, bass: Bass? = nil, bars: Int? = nil, kill: Double? = nil, depth: Depth? = nil,
                cue: String? = nil, exit: Exit? = nil, entry: Entry? = nil, outAt: Int? = nil) {
        (self.mode, self.kind, self.bass, self.bars, self.kill, self.depth) = (mode, kind, bass, bars, kill, depth)
        (self.cue, self.exit, self.entry, self.outAt) = (cue, exit, entry, outAt)
    }

    /// These wishes, and where there are none, those.
    func over(_ o: LabRecipe?) -> LabRecipe {
        guard let o else { return self }
        return LabRecipe(mode: mode ?? o.mode, kind: kind ?? o.kind, bass: bass ?? o.bass, bars: bars ?? o.bars, kill: kill ?? o.kill, depth: depth ?? o.depth,
                         cue: cue ?? o.cue, exit: exit ?? o.exit, entry: entry ?? o.entry, outAt: outAt ?? o.outAt)
    }
}

/// How far each of a song's three bands is open, 0...1.
struct LabGains: Equatable {
    var lo, mid, hi: Double
    static let open = LabGains(lo: 1, mid: 1, hi: 1), shut = LabGains(lo: 0, mid: 0, hi: 0)
}

/// One transition, worked out: song A goes out, song B comes in (src/lib/dj-lab/plan.ts).
///
/// - Drop to drop, the usual way: B's drop takes the place of A's next one (`swap`) when that is no bigger and A's
///   break before it is short, or lands as A's drop ends (`chain`). The bass is gone for some bars before, and
///   comes back as B's.
/// - Classic: B's beginning over A's end.
public struct LabPlan: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case chain, swap, droplands, longoutro, intro, cut, playout, jump }

    public var mode: LabRecipe.Mode
    public var kind: Kind
    /// How many bars both play, and in which of them the bass changes over: on B's drop.
    public var N: Int, S: Int
    /// A's bar at which B begins, and the bar B begins with.
    public var entryA: Int, cueB: Int
    public var bass: LabRecipe.Bass
    /// Bars without bass before S.
    public var kill: Double
    public var depth: LabRecipe.Depth?
    /// B's mids and highs only come this many bars before S: two beats that aren't sure to lock don't meet.
    public var hold: Int
    /// A's bar at which it is gone.
    public var endA: Int
    /// B's entry drop: it goes out after that at the earliest.
    public var deB: Int
    public var lift: Double?, breakdown: Int?
    public var how: String
    /// A wish that couldn't be met, and what was done instead.
    public var unmet: String?
    /// The tempo is too far off to stretch: B plays at its own, which is the set's from then on. N is in A's bars,
    /// S and `fadeB` in B's.
    public struct Jump: Codable, Equatable, Sendable { public var fromBpm: Double, toBpm: Double, fadeB: Double }
    public var jump: Jump?

    public struct Options: Codable, Equatable, Sendable {
        public var mode: LabRecipe.Mode
        /// A's earliest bar to begin at, from where it plays now.
        public var fromBar: Int
        /// A's entry drop, 0 for the first song of a set.
        public var floorBar: Int
        public var setBpm: Double
        public var recipe: LabRecipe?
        /// Short builds and a short break before the drop: it keeps its energy.
        public var hard: Bool?

        public init(mode: LabRecipe.Mode = .dropchain, fromBar: Int, floorBar: Int, setBpm: Double, recipe: LabRecipe? = nil, hard: Bool? = nil) {
            (self.mode, self.fromBar, self.floorBar, self.setBpm, self.recipe, self.hard) = (mode, fromBar, floorBar, setBpm, recipe, hard)
        }

        var usualKill: Double { hard == true ? (setBpm > 150 ? 4 : 2) : setBpm > 150 ? 8 : 4 }
    }

    /// "chain, 8 bars", "tempo jump 126 → 150".
    public var summary: String {
        if let jump { return "tempo jump \(LabPlan.short(jump.fromBpm)) → \(LabPlan.short(jump.toBpm))" }
        return "\(kind.rawValue), \(N) bars"
    }

    /// 126, 126.5.
    static func short(_ x: Double) -> String {
        let r = LabMath.round(x * 10) / 10
        return r == r.rounded() ? "\(Int(r))" : "\(r)"
    }
}

// MARK: - The rules

extension LabPlan {
    private static func floor4(_ n: Int) -> Int { Int((Double(n) / 4).rounded(.down)) * 4 }
    private static func ceil4(_ x: Double) -> Int { Int((x / 4).rounded(.up)) * 4 }

    /// The way from A into B; nil when A has no bar left for it.
    public static func make(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        if let out = o.recipe?.outAt, out > o.fromBar {
            var later = o
            later.fromBar = out
            if let p = by(A, B, later) { return p }
        }
        return by(A, B, o)
    }

    private static func by(_ A: LabAnalysis, _ B: LabAnalysis, _ opts: Options) -> LabPlan? {
        let r = opts.recipe ?? LabRecipe()
        var o = opts, notes: [String] = []
        o.mode = r.mode ?? opts.mode
        if r.exit == .end {
            if let p = playOut(A, B, o) { return p }
            notes.append("Play out isn't possible: A's last beat bar is too close or behind the playhead")
        }
        if r.entry == .firstDrop || r.entry == .mainDrop, !B.hasDrops {
            notes.append("B has no drop to come in on: \(r.entry == .firstDrop ? "first" : "main") drop ignored")
        }
        func noted(_ p: LabPlan?) -> LabPlan? {
            guard var p else { return nil }
            if let depth = r.depth { p.depth = depth }
            let all = notes + (p.unmet.map { [$0] } ?? [])
            if !all.isEmpty { p.unmet = all.joined(separator: "; ") }
            return p
        }
        if o.mode == .dropchain, A.hasDrops, B.hasDrops || r.entry == .intro, let p = dropchain(A, B, o) { return noted(p) }
        return noted(classic(A, B, o) ?? cut(A, B, o))
    }

    /// B's drop to land on; nil: from the top.
    static func target(_ B: LabAnalysis, _ entry: LabRecipe.Entry?) -> Int? {
        if entry == .intro { return nil }
        let drops = B.drops + (B.drop.map { [$0] } ?? [])
        if entry == .firstDrop, let first = drops.min() { return first }
        if entry == .mainDrop, let main = B.drop { return main }
        return B.de
    }

    /// How loud A's lows are in its louder parts.
    private static func high(_ A: LabAnalysis) -> Double { LabMath.percentile(LabMath.slice(A.el, A.first, A.last + 1), 60) }

    /// Where a drop's section ends: the first four bars, from the 16th on, with the lows 6 dB down.
    private static func sectionEnd(_ A: LabAnalysis, _ d: Int, _ high: Double) -> Int {
        var end = d + 32
        for b in stride(from: d + 16, to: d + 33, by: 4) where LabMath.mean(A.el, b, b + 4) < high - 6 { end = b; break }
        return min(end, d + floor4(A.last - 1 - d))
    }

    private static func dropchain(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        let r = o.recipe ?? LabRecipe()
        let forced = r.kind ?? (r.exit == .section ? .chain : r.exit == .nextDrop ? .swap : nil)
        let to = target(B, r.entry), high = high(A)
        func energy(_ b: Int) -> Double { LabMath.mean(A.kw, b, b + 8) }
        let base = o.floorBar > 0 ? o.floorBar : A.de, sections = Set([base] + A.drops.filter { $0 > base }).sorted()
        let kill = r.kill ?? o.usualKill
        for d in sections {
            let next = A.drops.first { d + 32 <= $0 && $0 <= d + 96 && $0 <= A.last - 1 }
            let end = sectionEnd(A, d, high)
            let lift = next.map { LabMath.round((energy($0) - energy(d)) * 10) / 10 }
            var quiet = 0
            if let next, end < next {
                var run = 0
                for b in end..<next {
                    run = b >= 0 && b < A.el.count && A.el[b] < high - 6 ? run + 1 : 0
                    quiet = max(quiet, run)
                }
            }
            let rule = lift.map { $0 <= 1 && quiet <= 24 } ?? false
            let swap = forced.map { $0 == .swap && next != nil } ?? rule
            let kind: Kind = swap ? .swap : .chain, at = swap ? next! : end
            let most = r.bars ?? (swap && o.hard != true ? 16 : 8)
            // The first song has no entry to protect: its first exit may reach back to its beginning.
            let floor = o.floorBar == 0 && d == sections[0] ? 0 : d
            let N = max(4, min(most, to.map { floor4($0 - B.first) } ?? most, at - floor)), entryA = at - N
            if entryA < o.fromBar || at > A.nBars - 1 { continue }
            let into = to == nil ? "B's intro" : to == B.de ? "B's drop" : "B's \(to == target(B, .firstDrop) ? "first" : "main") drop"
            var p = LabPlan(mode: .dropchain, kind: kind, N: N, S: N, entryA: entryA, cueB: to.map { max(0, $0 - N) } ?? B.first, bass: r.bass ?? .swap,
                            kill: min(kill, Double(N)), hold: 0, endA: entryA + N + 1, deB: to ?? B.de, lift: lift, breakdown: next == nil ? nil : quiet,
                            how: "\(kind.rawValue): \(into) on A bar \(at - A.first) (\(at - d) bars after A's drop), \(N)-bar \(to == nil ? "blend" : "build")")
            if forced == .swap, kind != .swap {
                p.unmet = "Into A's next drop isn't possible here (no next drop in range): chained instead"
            } else if forced == .swap, !rule {
                p.unmet = "Heads-up: \(quiet) bars of A's breakdown before that drop\((lift ?? 0) > 1 ? ", and that drop is \(short(lift ?? 0)) dB bigger than this one" : "") (rule 3)"
            }
            return p
        }
        return nil
    }

    private static func classic(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        let r = o.recipe ?? LabRecipe(), fromTop = r.entry == .intro || r.cue == "intro"
        let drop = r.entry != nil ? target(B, r.entry) : B.drop, D = drop.map { $0 - B.first }
        var kind: Kind, N: Int, cue: Int, S: Int
        if !fromTop, let drop, let D, D <= 16 {
            kind = .droplands
            N = max(8, floor4(D))
            cue = drop - N
            S = N
        } else if !fromTop, let drop, let D, A.outro >= 32, D <= 96 {
            kind = .longoutro
            N = 32
            cue = drop - N
            S = N
        } else {
            kind = .intro
            N = A.outro >= 32 ? 32 : 8
            cue = B.first
            S = N == 32 ? 8 : 4
        }
        if let bars = r.bars, bars > 0 {
            N = bars
            if kind == .intro { S = N >= 24 ? 8 : 4 } else { S = N; cue = (drop ?? 0) - N }
        }
        cue = max(0, cue)
        let entryA = min(A.last + 1, A.nBars) - N
        guard entryA >= o.fromBar else { return nil }
        let how = kind == .droplands ? "drop lands as A ends (B drop \(D ?? 0) bars in)"
            : kind == .longoutro ? "drop lands as A ends over A's long outro (B drop \(D ?? 0) bars in)" : "B's intro over A's end"
        return LabPlan(mode: .classic, kind: kind, N: N, S: S, entryA: entryA, cueB: cue, bass: r.bass ?? (N >= 24 ? .swap : .sweep), kill: r.kill ?? 1,
                       hold: 0, endA: entryA + N + 1, deB: o.mode == .dropchain ? B.de : cue + N, lift: nil, breakdown: nil, how: how)
    }

    /// The last resort: A's last beat is behind already. Four bars into B's drop, from the next bar on.
    private static func cut(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        guard B.nBars >= 8 else { return nil }
        let N = 4, entryA = max(0, o.fromBar), to = B.drop != nil ? B.de : B.first
        return LabPlan(mode: o.mode, kind: .cut, N: N, S: N, entryA: entryA, cueB: max(0, to - N), bass: .swap, kill: Double(N), hold: 0, endA: entryA + N + 1,
                       deB: B.drop != nil ? B.de : to + N, lift: nil, breakdown: nil,
                       how: "cut: no phrase exit left in A, B's \(B.drop != nil ? "drop" : "intro") lands \(N) bars after the cut")
    }

    /// A plays to its end, and B's drop lands there, or B's beginning goes over it.
    private static func playOut(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        let r = o.recipe ?? LabRecipe(), to = B.hasDrops ? target(B, r.entry) : nil
        let N: Int, S: Int, cueB: Int
        if let to {
            N = r.bars ?? max(4, min(o.hard == true ? 8 : A.outro >= 32 ? 32 : 16, floor4(to - B.first)))
            S = N
            cueB = max(0, to - N)
        } else {
            N = r.bars ?? (A.outro >= 32 ? 32 : 8)
            S = N >= 24 ? 8 : 4
            cueB = B.first
        }
        let entryA = min(A.last + 1, A.nBars) - N
        guard entryA >= o.fromBar, entryA >= 0 else { return nil }
        let drop = r.entry == .firstDrop ? "first drop" : r.entry == .mainDrop ? "main drop" : "drop"
        return LabPlan(mode: o.mode, kind: .playout, N: N, S: S, entryA: entryA, cueB: cueB, bass: r.bass ?? (to != nil || N >= 24 ? .swap : .sweep),
                       kill: min(r.kill ?? (to != nil ? o.usualKill : 1), Double(N)), hold: 0, endA: entryA + N + 1, deB: to ?? B.de, lift: nil, breakdown: nil,
                       how: to != nil ? "play out: B's \(drop) lands as A ends, \(N)-bar build" : "play out: B's intro over A's last \(N) bars")
    }

    /// The first break of A from `from` on: at least four bars with the lows 6 dB down, 16 at most.
    private static func quiet(_ A: LabAnalysis, _ from: Int) -> (at: Int, bars: Int)? {
        let high = high(A)
        func isQuiet(_ b: Int) -> Bool { b + 4 <= A.nBars && LabMath.mean(A.el, b, b + 4) < high - 6 }
        var b = A.de + ceil4(Double(from - A.de))
        while b + 4 <= A.last + 1 {
            if isQuiet(b) {
                var n = 4
                while n < 16, isQuiet(b + n) { n += 4 }
                return (b, n)
            }
            b += 4
        }
        return nil
    }

    /// B is too far from the set's tempo to stretch, so it plays at its own, and the two beats never meet: A's lows
    /// go at once and its top fades, in its next break, its outro or its last bars; B's bass waits for its drop.
    public static func jump(_ A: LabAnalysis, _ B: LabAnalysis, _ o: Options) -> LabPlan? {
        let r = o.recipe ?? LabRecipe(), from = max(o.fromBar, o.floorBar > 0 ? o.floorBar : A.de), outro = A.nBars - (A.last + 1)
        let at: Int, window: Int, place: String, rest = r.exit == .end ? nil : quiet(A, from)
        if let rest {
            (at, window) = rest
            place = "A's breakdown at bar \(at - A.first)"
        } else if outro >= 4, A.last + 1 >= o.fromBar {
            (at, window) = (A.last + 1, min(outro, 16))
            place = "A's beatless outro"
        } else {
            at = max(A.last + 1 - 4, o.fromBar)
            window = min(4, A.nBars - at)
            place = at == A.last + 1 - 4 ? "A's last 4 beat bars (no breakdown left)" : "the next bar (no breakdown left)"
        }
        guard at >= o.fromBar, at >= 0, window >= 1 else { return nil }
        /// As many seconds, in B's bars.
        func inB(_ bars: Int) -> Double { Double(bars) * B.bpm / o.setBpm }
        let to = B.hasDrops ? target(B, r.entry) : nil
        var N = min(8, window), S = max(r.bars ?? 8, ceil4(inB(N)))
        if let to { S = max(4, min(S, floor4(to - B.first))) }
        while N > 1, inB(N) > Double(S) { N -= 1 }
        let cueB = to.map { max(0, $0 - S) } ?? B.first
        return LabPlan(mode: o.mode, kind: .jump, N: N, S: S, entryA: at, cueB: cueB, bass: .swap, kill: 0, hold: 0, endA: at + N, deB: to ?? cueB + S,
                       lift: nil, breakdown: rest?.bars,
                       how: "tempo jump \(short(o.setBpm)) → \(short(B.bpm)) BPM in \(place): A's top out over \(N) bars, B's \(to == nil ? "bass" : "drop") \(S) bars in",
                       jump: Jump(fromBpm: o.setBpm, toBpm: B.bpm, fadeB: LabMath.round(inB(N) * 100) / 100))
    }
}

// MARK: - What both decks do

extension LabPlan {
    private static func ramp(_ t: Double, _ x0: Double, _ x1: Double, _ v0: Double, _ v1: Double) -> Double {
        min(max(v0 + (v1 - v0) * (t - x0) / (x1 - x0), min(v0, v1)), max(v0, v1))
    }

    /// B, `t` bars after it began.
    func coming(_ t: Double) -> LabGains {
        let N = Double(N), S = Double(S)
        if t < 0 { return .shut }
        if let jump {
            let top = LabPlan.ramp(t, 0, jump.fadeB, 0, 1).squareRoot()
            return LabGains(lo: t >= S ? 1 : 0, mid: top, hi: top)
        }
        var hi = t < S ? LabPlan.ramp(t, 0, S, 0.5, 1) : 1
        var mid = t < S ? pow(LabPlan.ramp(t, 0, S, 0, 0.8), 1.5) : t < S + 1 ? 0.9 : 1
        if hold > 0 {
            let h = LabPlan.ramp(t, S - Double(hold) - 1, S - Double(hold), 0, 1)
            hi *= h
            mid *= h
        }
        if bass == .sweep { return LabGains(lo: LabPlan.ramp(t, S - 4, S + 4, 0, 1), mid: mid, hi: hi) }
        // In a long one, A's bass is back for a bar.
        let away = N >= 24 && S + 9 <= N && t >= S + 8 && t < S + 9
        return LabGains(lo: t >= S && !away ? 1 : 0, mid: mid, hi: hi)
    }

    /// A, `t` bars after B began.
    func going(_ t: Double) -> LabGains {
        let N = Double(N), S = Double(S)
        if t < 0 { return .open }
        if jump != nil {
            let top = LabPlan.ramp(t, 0, N, 1, 0).squareRoot()
            return LabGains(lo: 0, mid: top, hi: top)
        }
        if t >= N + 1 { return .shut }
        let top = S < N ? (t < S ? 1 : LabPlan.ramp(t, S, N, 1, 0)) : LabPlan.ramp(t, N - 4, N + 1, 1, 0)
        if bass == .swap {
            let back = N >= 24 && S + 9 <= N && t >= S + 8 && t < S + 9
            return LabGains(lo: t < S - kill || back ? 1 : 0, mid: top, hi: top)
        }
        return LabGains(lo: S + 4 < N + 1 && t >= S + 4 ? LabPlan.ramp(t, S + 4, N + 1, 1, 0) : 1, mid: top, hi: top)
    }

    /// Both songs lose everything under `f0` Hz, rising to `f1`, from bar `from` to `to`.
    var lowCut: (from: Double, to: Double, f0: Double, f1: Double)? {
        guard bass == .swap, jump == nil, depth == .full || depth == .rise else { return nil }
        return (max(0, Double(S) - kill), Double(S), depth == .rise ? 90 : 300, depth == .rise ? 500 : 300)
    }

    /// A's lows go away bit by bit.
    var sweep: (from: Double, to: Double, f0: Double, f1: Double)? { bass == .sweep ? (Double(S) - 4, Double(S) + 4, 20, 600) : nil }

    /// `gain` from bar `b0` to `b1`, 64 steps a bar, smoothed over a sixteenth of one: a hard change doesn't click.
    static func curve(_ gain: (Double) -> Double, _ b0: Double, _ b1: Double) -> [Float] {
        let steps = 64.0, n = max(2, Int(((b1 - b0) * steps).rounded(.up)) + 1)
        var sum = [0.0]
        for i in 0..<n { sum.append(sum[i] + gain(b0 + Double(i) / steps)) }
        let wide = 4, half = 2
        return (0..<n).map { i in
            let lo = max(0, i - half), hi = min(n, i - half + wide)
            return Float((sum[hi] - sum[lo]) / Double(hi - lo))
        }
    }
}
