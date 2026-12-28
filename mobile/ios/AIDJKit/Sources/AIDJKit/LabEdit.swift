import Foundation

/// One mix, changed by hand: where the old song goes out, what goes before the drop, where the new song comes in, and how
/// long both play. Everything stays on whole bars, and within what the two songs have.
public struct LabEdit: Sendable {
    /// What goes away before the drop, and for how many bars.
    public struct Cut: Hashable, Sendable {
        public let bars: Double, depth: LabRecipe.Depth
        public var name: String {
            if bars < 1 { return "Half a bar of silence" }
            let long = bars == 1 ? "1 bar" : "\(Int(bars)) bars"
            return depth == .sub ? "No bass for \(long)" : depth == .full ? "No lows at all for \(long)" : "A filter that rises for \(long)"
        }
    }
    public static let cuts = [Cut(bars: 1, depth: .sub), Cut(bars: 2, depth: .sub), Cut(bars: 4, depth: .sub), Cut(bars: 8, depth: .sub),
                              Cut(bars: 2, depth: .full), Cut(bars: 4, depth: .rise), Cut(bars: 0.5, depth: .full)]

    let A: LabAnalysis, B: LabAnalysis
    /// The earliest bar it may begin at, and how the rules would go about it.
    let options: LabPlan.Options
    public let original: LabPlan
    public private(set) var plan: LabPlan
    /// What was chosen by name: that can count for the next mixes too.
    public private(set) var wishes = LabRecipe()

    /// Nil for a tempo jump: there the two beats never meet, and there is nothing to choose.
    init?(_ A: LabAnalysis, _ B: LabAnalysis, _ plan: LabPlan, _ options: LabPlan.Options) {
        guard plan.jump == nil else { return nil }
        var plan = plan
        plan.hold = 0 // set anew by whether the beats lock
        (self.A, self.B, self.options, original, self.plan) = (A, B, options, plan, plan)
    }

    public var isChanged: Bool { plan != original }
    /// The bar of the old song where the bass changes over, and when that is in the song, in seconds.
    public var bar: Int { plan.entryA + plan.S }
    public var time: Double { A.time(ofBar: bar) }

    /// Takes it if both songs have the bars for it.
    private mutating func take(_ p: LabPlan) -> Bool {
        var p = p
        p.endA = p.entryA + p.N + 1
        p.kill = min(p.kill, Double(p.S))
        guard p.entryA >= options.fromBar, p.fits(A, B) else { return false }
        p.how = "by hand"
        p.unmet = nil
        plan = p
        return true
    }

    public mutating func reset() { (plan, wishes) = (original, LabRecipe()) }

    // MARK: The old song goes out

    /// The places the rules know, near where it was.
    public func place(_ exit: LabRecipe.Exit) -> Int? { byRules(exit).map { $0.entryA + $0.S } }
    public var exit: LabRecipe.Exit? { [.section, .nextDrop, .end].first { place($0) == bar } }

    private func byRules(_ exit: LabRecipe.Exit) -> LabPlan? {
        var o = options
        o.recipe = LabRecipe(bars: plan.N, exit: exit)
        guard let p = LabPlan.make(A, B, o), p.kind == (exit == .section ? .chain : exit == .nextDrop ? .swap : .playout) else { return nil }
        return p
    }

    @discardableResult public mutating func go(out exit: LabRecipe.Exit) -> Bool {
        guard let there = byRules(exit) else { return false }
        var p = plan
        p.entryA = there.entryA + there.S - p.S
        p.kind = there.kind
        guard take(p) else { return false }
        wishes.exit = exit
        return true
    }

    /// The whole mix later (or earlier) in the old song.
    @discardableResult public mutating func move(by bars: Int) -> Bool {
        var p = plan
        p.entryA += bars
        guard take(p) else { return false }
        wishes.exit = nil
        return true
    }
    public func canMove(by bars: Int) -> Bool { var e = self; return e.move(by: bars) }

    // MARK: Before the drop

    public var cut: Cut { Cut(bars: plan.kill, depth: plan.depth ?? .sub) }
    @discardableResult public mutating func set(_ cut: Cut) -> Bool {
        var p = plan
        (p.kill, p.depth, p.bass) = (cut.bars, cut.depth == .sub ? nil : cut.depth, .swap)
        guard take(p) else { return false }
        (wishes.kill, wishes.depth, wishes.bass) = (cut.bars, cut.depth, .swap)
        return true
    }

    // MARK: The new song comes in

    /// The bar its drop is at; for `intro` its first one.
    public func place(_ entry: LabRecipe.Entry) -> Int? { entry == .intro ? B.first : B.hasDrops ? LabPlan.target(B, entry) : nil }
    public var entry: LabRecipe.Entry? {
        if plan.cueB == B.first, place(.firstDrop) != plan.cueB + plan.S, place(.mainDrop) != plan.cueB + plan.S { return .intro }
        return [.firstDrop, .mainDrop].first { place($0) == plan.cueB + plan.S }
    }
    @discardableResult public mutating func come(in entry: LabRecipe.Entry) -> Bool {
        guard let at = place(entry) else { return false }
        var p = plan
        p.cueB = entry == .intro ? at : at - p.S
        p.deB = entry == .intro ? B.de : at
        guard take(p) else { return false }
        wishes.entry = entry
        return true
    }

    // MARK: Both play

    public static let lengths = [4, 8, 16, 32]
    /// The bass still changes over at the same bars of both songs: a longer mix begins earlier.
    @discardableResult public mutating func last(_ bars: Int) -> Bool {
        var p = plan
        let tail = p.N - p.S, S = bars - tail, fromTop = entry == .intro
        guard S >= 1 else { return false }
        p.entryA += p.S - S
        if !fromTop { p.cueB += p.S - S } // from its start stays from its start
        (p.N, p.S) = (bars, S)
        guard take(p) else { return false }
        wishes.bars = bars
        return true
    }
    public func canLast(_ bars: Int) -> Bool { var e = self; return e.last(bars) }

    @discardableResult public mutating func set(_ bass: LabRecipe.Bass) -> Bool {
        var p = plan
        p.bass = bass
        guard take(p) else { return false }
        wishes.bass = bass
        return true
    }
}
