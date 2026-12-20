import Foundation

/// Tempo matching and next-song picks for the DJ. Pure: no audio, no UI.
public enum MixMath {
    /// Rate that brings `bpm` to `target`, allowing half/double time.
    /// Nil when even the closest is more than `maxShift` (12%) away.
    public static func syncRatio(from bpm: Double, to target: Double, maxShift: Double = 0.12) -> Double? {
        guard bpm > 0, target > 0 else { return nil }
        let options = [target / bpm, target * 2 / bpm, target / 2 / bpm]
        guard let best = options.min(by: { abs($0 - 1) < abs($1 - 1) }), abs(best - 1) <= maxShift else { return nil }
        return best
    }

    /// Equal-power crossfader gains for x in 0 (all A) … 1 (all B).
    public static func crossfaderGains(_ x: Double) -> (a: Double, b: Double) {
        let c = min(1, max(0, x))
        return (cos(c * .pi / 2), sin(c * .pi / 2))
    }

    /// Where a bar-long mix stands at progress p (0…1).
    public struct MixFrame: Equatable {
        /// Crossfader travel toward the incoming deck, 0…1 (smoothstep).
        public let travel: Double
        /// Incoming deck's low EQ as a fraction of a full kill (1 = killed).
        public let incomingLowKill: Double
        /// Outgoing deck's low EQ as a fraction of a full kill.
        public let outgoingLowKill: Double
        /// Outgoing high-pass amount, 0…0.75.
        public let outgoingFilter: Double
    }

    /// Fade across with a smoothstep, swap the bass over 10% around the middle,
    /// high-pass the old track out over the second half.
    public static func mixFrame(_ p: Double) -> MixFrame {
        let p = min(1, max(0, p))
        let swap = min(1, max(0, (p - 0.45) / 0.1))
        return MixFrame(travel: p * p * (3 - 2 * p),
                        incomingLowKill: 1 - swap,
                        outgoingLowKill: swap,
                        outgoingFilter: max(0, (p - 0.5) / 0.5) * 0.75)
    }

    /// What the live deck is playing, for ranking.
    public struct Reference {
        public let song: AIDJSong?
        public let bpm: Double?
        public let energy: Double?
        public init(song: AIDJSong?, bpm: Double?, energy: Double?) {
            self.song = song
            self.bpm = bpm
            self.energy = energy
        }
    }

    public struct Pick: Identifiable {
        public let song: AIDJSong
        public let score: Double
        public let why: String
        public var id: String { song.id }
    }

    /// Songs that mix well out of `ref`: close tempo (half/double too), similar or
    /// a little more energy, not played yet, not the same artist. `exclude` = on a deck.
    public static func rankNext(_ songs: [AIDJSong], ref: Reference, grids: [String: BeatGrid],
                                played: Set<String>, exclude: Set<String> = [], limit: Int = 100) -> [Pick] {
        var out: [Pick] = []
        for t in songs where !exclude.contains(t.id) {
            let g = grids[t.id]
            let bpm = g?.bpm ?? t.bpmTag
            var score = 0.0
            var why: [String] = []
            if let bpm, let refBpm = ref.bpm {
                let r = syncRatio(from: bpm, to: refBpm) ?? (refBpm / bpm)
                let off = abs(r - 1)
                let s = max(0, 1 - off / 0.08)
                score += 0.55 * s
                if off < 0.03 { why.append("tempo match") } else if s > 0 { why.append(String(format: "%+.0f%%", (r - 1) * 100)) }
            } else if bpm != nil {
                score += 0.3
            }
            if let e = g?.energy, let re = ref.energy {
                let lift = e - re // a small lift keeps the set building
                score += 0.3 * max(0, 1 - abs(lift - 1) / 6)
                if lift > 1.5 { why.append("energy up") } else if lift < -2 { why.append("calmer") }
            } else {
                score += 0.1
            }
            if g != nil { score += 0.15 } else { why.append("no grid") }
            if played.contains(t.id) { score -= 1; why.append("played") }
            if let ra = ref.song?.artist, !ra.isEmpty, ra == t.artist { score -= 0.25; why.append("same artist") }
            out.append(Pick(song: t, score: score, why: why.joined(separator: " · ")))
        }
        // Stable for equal scores: keep playlist order
        return Array(out.enumerated().sorted { ($0.element.score, -$0.offset) > ($1.element.score, -$1.offset) }
            .map(\.element).prefix(limit))
    }
}
