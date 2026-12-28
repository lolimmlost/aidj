import Foundation

/// Your account's settings (/api/preferences), as the native Settings page shows and changes them.
///
/// The server's answer is kept as it came, so what this app doesn't know stays in it. A change
/// sends its own field and nothing else: the server merges it in and leaves the rest alone
/// (src/lib/utils/preference-merge.ts).
public struct AIDJPreferences: Equatable {
    /// An on/off setting. The raw value is its name on the server.
    public enum Switch: String, CaseIterable {
        /// No explicit songs among the picks.
        case safeMode
        case aiDJ = "aiDJEnabled"
        /// Prefer songs whose BPM, energy and key go with the one playing.
        case matchMix = "djMatchingEnabled"
        /// Spread picks through a queue as the AI DJ is turned on, not just at its end.
        case seedQueue = "aiDJSeedQueueEnabled"
        /// AI recommendations. Without them the AI DJ adds nothing either.
        case aiPicks = "aiEnabled"
        case learn = "useFeedbackForPersonalization"
        case star = "syncFeedbackToNavidrome"

        /// Used when the server has no value: what the web app takes then.
        public var standard: Bool {
            switch self {
            case .safeMode, .aiDJ, .seedQueue: return false
            case .matchMix, .aiPicks, .learn, .star: return true
            }
        }
    }

    /// A setting with a number, always a whole one. The raw value is its name on the server.
    public enum Number: String, CaseIterable {
        /// Seconds two songs overlap; 0 is off.
        case crossfade = "crossfadeDuration"
        /// Percent of a song heard before it counts as a play.
        case countAfter = "scrobbleThreshold"
        /// The AI DJ slips in a pick every this many songs.
        case dripEvery = "aiDJDripInterval"
        /// More like this: how many songs, and over how many of the next ones they're spread.
        case moreCount = "moreLikeThisCount"
        case moreSpread = "moreLikeThisSpread"
        /// Seeding: picks per 10 songs.
        case seedDensity = "aiDJSeedDensity"
        /// The AI DJ tops up once this many songs are left, and how many it adds.
        case topUpAt = "aiDJQueueThreshold"
        case topUpSize = "aiDJBatchSize"

        /// What the server takes: the schema in src/routes/api/preferences.ts (a test compares them).
        public var limits: ClosedRange<Double> {
            switch self {
            case .crossfade: return 0...10
            case .countAfter: return 10...100
            case .dripEvery: return 2...5
            case .moreCount: return 1...10
            case .moreSpread: return 3...30
            case .seedDensity: return 1...5
            case .topUpAt: return 1...5
            case .topUpSize: return 1...10
            }
        }

        /// Used when the server has no value: what the web app takes then.
        public var standard: Double {
            switch self {
            case .crossfade: return 0
            case .countAfter: return 50
            case .dripEvery: return 3
            case .moreCount: return 5
            case .moreSpread: return 10
            case .seedDensity: return 2
            case .topUpAt: return 2
            case .topUpSize: return 3
            }
        }

        /// The nearest value the server takes.
        public func fit(_ v: Double) -> Double { min(max(v.rounded(), limits.lowerBound), limits.upperBound) }
    }

    private var json: [String: Any]

    /// Nothing known yet: the standard values.
    public init() { json = [:] }

    /// The server's answer to GET or POST: `{data: {recommendationSettings: {…}, playbackSettings: {…}, …}}`.
    public init(answer: Data) throws {
        guard let root = try? JSONSerialization.jsonObject(with: answer) as? [String: Any],
              let data = root["data"] as? [String: Any] else { throw SubsonicError.notJSON }
        json = data
    }

    /// As last read on this phone: shown until the server answers, and there for the player while
    /// the phone is locked. Nil when they never were.
    public static var onThisPhone: AIDJPreferences? {
        get { UserDefaults.standard.data(forKey: "aidj.preferences").flatMap(AIDJPreferences.init(kept:)) }
        set { UserDefaults.standard.set(newValue?.kept, forKey: "aidj.preferences") }
    }

    init?(kept: Data) {
        guard let o = try? JSONSerialization.jsonObject(with: kept) as? [String: Any] else { return nil }
        json = o
    }

    var kept: Data { (try? JSONSerialization.data(withJSONObject: json)) ?? Data() }

    public static func == (a: Self, b: Self) -> Bool { NSDictionary(dictionary: a.json).isEqual(to: b.json) }

    public subscript(_ s: Switch) -> Bool {
        get { value(s.rawValue)?.boolValue ?? s.standard }
        set { put(s.rawValue, NSNumber(value: newValue)) }
    }

    public subscript(_ n: Number) -> Double {
        get { value(n.rawValue)?.doubleValue ?? n.standard }
        set { put(n.rawValue, NSNumber(value: newValue)) }
    }

    /// The group a setting is in on the server.
    private static func section(_ name: String) -> String {
        let playback = [Switch.safeMode.rawValue, Number.crossfade.rawValue, Number.countAfter.rawValue]
        return playback.contains(name) ? "playbackSettings" : "recommendationSettings"
    }

    private func value(_ name: String) -> NSNumber? {
        (json[Self.section(name)] as? [String: Any])?[name] as? NSNumber
    }

    private mutating func put(_ name: String, _ v: NSNumber) {
        var section = json[Self.section(name)] as? [String: Any] ?? [:]
        section[name] = v
        json[Self.section(name)] = section
    }

    // MARK: Changes on their way to the server

    /// What the server has, and on top of it the changes it hasn't confirmed yet.
    ///
    /// One save at a time: the server reads the settings, merges and writes them back whole, so of
    /// two saves at once one can be lost. What changes meanwhile waits for the next, and of each
    /// setting only the last value is sent.
    public struct Edits {
        /// What the server has, as it last said.
        public private(set) var saved: AIDJPreferences
        /// By the setting's name: changed and not sent yet, on its way now, and not saved (with why).
        private var waiting: [String: NSNumber] = [:]
        private var sent: [String: NSNumber] = [:]
        private var refused: [String: (tried: NSNumber, why: String)] = [:]

        public init(_ saved: AIDJPreferences) { self.saved = saved }

        /// What the page shows.
        public var shown: AIDJPreferences {
            var p = saved
            for (name, v) in sent { p.put(name, v) }
            for (name, v) in waiting { p.put(name, v) }
            return p
        }

        /// Every change is saved, or gone back.
        public var settled: Bool { sent.isEmpty && waiting.isEmpty }

        /// Why the last change to a setting wasn't saved.
        public func problem(_ s: Switch) -> String? { refused[s.rawValue]?.why }
        public func problem(_ n: Number) -> String? { refused[n.rawValue]?.why }

        public mutating func change(_ s: Switch, to on: Bool) {
            refused[s.rawValue] = nil
            if shown[s] != on { waiting[s.rawValue] = NSNumber(value: on) }
        }

        public mutating func change(_ n: Number, to v: Double) {
            refused[n.rawValue] = nil
            if shown[n] != n.fit(v) { waiting[n.rawValue] = NSNumber(value: n.fit(v)) }
        }

        /// The body to POST now: the changed fields only. Nil while a save is on its way, or when
        /// there is nothing to save.
        public mutating func next() -> [String: Any]? {
            guard sent.isEmpty, !waiting.isEmpty else { return nil }
            (sent, waiting) = (waiting, [:])
            var body: [String: [String: Any]] = [:]
            for (name, v) in sent { body[section(name), default: [:]][name] = v }
            return body
        }

        /// The answer to that save. A server that doesn't know a setting leaves it out without an
        /// error: the row then shows what the server has, and says so.
        public mutating func answered(_ p: AIDJPreferences) {
            for (name, v) in sent where p.value(name) != v && waiting[name] == nil {
                refused[name] = (v, "Not saved: the server didn't take it")
            }
            saved = p
            sent = [:]
        }

        /// That save failed: what wasn't saved goes back to what the server has.
        public mutating func failed(_ why: String) {
            for (name, v) in sent.merging(waiting, uniquingKeysWith: { $1 }) { refused[name] = (v, "Not saved: \(why)") }
            sent = [:]
            waiting = [:]
        }

        /// Read again from the server. A save that seemed to fail (its answer was lost) may be in it.
        public mutating func loaded(_ p: AIDJPreferences) {
            saved = p
            refused = refused.filter { p.value($0.key) != $0.value.tried }
        }
    }
}
