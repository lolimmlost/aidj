import Foundation

/// "Play on": which device or speaker has the music, and bringing it to another one.
///
/// Only the rules; the sheet (NativePlayOn.swift) shows them and does what they ask for. The other
/// devices are web pages on the playback socket (src/lib/services/playback-websocket.ts): no HTTP
/// route reaches them, and POST /api/playback/transfer only writes down that they play. So nothing
/// counts as done here until the device says so itself.
public enum PlayTargets {
    /// Something that can play.
    public enum Target: Hashable { case phone, device(String), speaker(String) }

    /// One of your signed-in devices. `type`: mobile, tablet or desktop.
    public struct Device: Equatable {
        public let id: String, name: String, type: String
        public let lastSeen: Date
    }

    /// A house speaker. `busyWith`: another app that plays on it.
    public struct Speaker: Equatable {
        public let id: String, name: String
        public let playing: Bool
        public let busyWith: String?
    }

    /// What somebody plays, and where in the song: in a device's own words, as the server last
    /// saved it, or as this phone or a speaker has it.
    public struct Report: Equatable {
        public var deviceId: String?
        public var deviceName: String?
        public var playing: Bool
        public var songs: [LibrarySong]
        public var index: Int
        public var positionSec: Double
        /// When it was there: a position is only good with its time.
        public var at: Date

        public init(deviceId: String? = nil, deviceName: String? = nil, playing: Bool, songs: [LibrarySong], index: Int = 0,
                    positionSec: Double, at: Date) {
            self.deviceId = deviceId; self.deviceName = deviceName; self.playing = playing
            self.songs = songs; self.index = index; self.positionSec = positionSec; self.at = at
        }

        public var song: LibrarySong? { songs.indices.contains(index) ? songs[index] : nil }

        /// This song and the next ones, as many as a speaker takes at once.
        public var nextIds: [String] { songs.dropFirst(max(0, index)).prefix(50).map(\.id).filter { !$0.isEmpty } }

        /// Where the song is now. As the web's resolveTransferPosition (playback-handoff.ts): the
        /// time since counts only while it plays, a stamp from the future (another clock) adds
        /// nothing, and it stays a second before the end.
        public func position(now: Date) -> Double {
            var p = positionSec.isFinite ? max(0, positionSec) : 0
            if playing { p += max(0, now.timeIntervalSince(at)) }
            if let d = song?.durationSec, d > 1 { p = min(p, d - 1) }
            return p
        }
    }

    /// The one that has the music, playing or paused.
    public struct Holder: Equatable {
        public let target: Target
        public let name: String
        public let report: Report

        public init(_ target: Target, _ name: String, _ report: Report) { self.target = target; self.name = name; self.report = report }
    }

    /// The web picker's steps, in words VoiceOver can read.
    public static func lastSeen(_ date: Date, now: Date) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        if minutes < 1 { return "Seen just now" }
        if minutes < 60 { return "Seen \(minutes) min ago" }
        return minutes < 1440 ? "Seen \(minutes / 60) h ago" : "Seen \(minutes / 1440) d ago"
    }
}

// MARK: - What the server and the devices say

extension PlayTargets {
    /// GET /api/playback/devices: the ones seen in the last 5 minutes.
    public static func devices(_ data: Data) throws -> [Device] {
        (try object(data)["devices"] as? [[String: Any]] ?? []).compactMap { o in
            guard let id = Subsonic.str(o["id"]) else { return nil }
            return Device(id: id, name: Subsonic.str(o["deviceName"]) ?? "Another device",
                          type: o["deviceType"] as? String ?? "desktop", lastSeen: date(o["lastSeenAt"]) ?? .distantPast)
        }
    }

    /// GET /api/playback/state: the queue the server saved, and the device that played it last.
    public static func session(_ data: Data) throws -> Report {
        let o = try object(data), device = o["activeDevice"] as? [String: Any]
        return report(o, device?["id"], device?["name"], at: date(o["positionUpdatedAt"]) ?? .distantPast)
    }

    /// GET /api/speakers. Nil when the server has no Music Assistant.
    public static func speakers(_ data: Data) throws -> [Speaker]? {
        let o = try object(data)
        guard o["configured"] as? Bool == true else { return nil }
        return (o["speakers"] as? [[String: Any]] ?? []).compactMap { s in
            guard let id = Subsonic.str(s["id"]) else { return nil }
            return Speaker(id: id, name: Subsonic.str(s["name"]) ?? id, playing: s["playbackState"] as? String == "playing",
                           busyWith: Subsonic.str(s["busyWith"]))
        }
    }

    /// GET /api/speakers/state. `songId` is nil for something that isn't from the library.
    public struct SpeakerState: Equatable {
        public enum State: String { case playing, paused, idle }
        public let state: State
        public let songId: String?
        public let positionSec: Double
    }

    public static func speakerState(_ data: Data) throws -> SpeakerState {
        let o = try object(data)
        return SpeakerState(state: (o["state"] as? String).flatMap(SpeakerState.State.init(rawValue:)) ?? .idle,
                            songId: Subsonic.str(o["currentSongId"]), positionSec: Subsonic.num(o["positionSec"]) ?? 0)
    }

    /// What comes in on the playback socket.
    public enum Word: Equatable {
        /// A device says what it plays: something changed there, or it was asked.
        case report(Report)
        /// Ask everybody again: the line has just opened, or the one that played lost its own.
        case askAgain
        /// The line is down, and why. What was still to be said is dropped.
        case closed(String)

        public static func parse(_ text: String, now: Date) -> Word? {
            guard let o = try? object(Data(text.utf8)), o["type"] as? String == "state",
                  let p = o["payload"] as? [String: Any] else { return nil }
            // The server took a device off that lost its connection: it names none.
            guard Subsonic.str(p["deviceId"]) != nil else { return .askAgain }
            // It speaks of now, whatever stamp comes with it: that one is from its last save.
            return .report(PlayTargets.report(p, p["deviceId"], p["deviceName"], at: now))
        }
    }

    private static func report(_ o: [String: Any], _ id: Any?, _ name: Any?, at: Date) -> Report {
        let songs = (o["queue"] as? [[String: Any]] ?? []).map { s in // all of them: the index counts them
            LibrarySong(id: Subsonic.str(s["id"]) ?? "", title: Subsonic.str(s["title"]) ?? Subsonic.str(s["name"]) ?? "Unknown song",
                        artist: s["artist"] as? String ?? "", album: s["album"] as? String, albumId: Subsonic.str(s["albumId"]),
                        durationSec: Subsonic.num(s["duration"]).flatMap { $0 > 0 ? $0 : nil })
        }
        return Report(deviceId: Subsonic.str(id), deviceName: Subsonic.str(name), playing: o["isPlaying"] as? Bool ?? false,
                      songs: songs, index: Int(Subsonic.num(o["currentIndex"]) ?? 0),
                      positionSec: (Subsonic.num(o["currentPositionMs"]) ?? 0) / 1000, at: at)
    }

    private static func object(_ data: Data) throws -> [String: Any] {
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw SubsonicError.notJSON }
        return o
    }

    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static func date(_ any: Any?) -> Date? { (any as? String).flatMap(iso.date(from:)) }
}

// MARK: - What to say and do

extension PlayTargets {
    /// What this phone says on the playback socket. Never with a `deviceId`: see `Link`.
    public enum Message: Equatable {
        /// Every open device says what it plays. One that says nothing isn't there.
        case hello
        /// Go on with this song from here. A device that plays it already jumps there.
        case play(on: String, songId: String, positionSec: Double)
        /// Every other device that plays stops, and says exactly where it was.
        case stopOthers(except: String)
        /// pause, next or previous, for whoever plays. A paused device ignores it.
        case command(String)
        case heartbeat

        public var json: String {
            let o: [String: Any]
            switch self {
            case .hello: o = ["type": "sync_request"]
            case .heartbeat: o = ["type": "heartbeat"]
            case let .command(action): o = ["type": "command", "payload": ["action": action]]
            case let .stopOthers(id): o = ["type": "transfer", "payload": ["targetDeviceId": id, "play": false]]
            case let .play(id, songId, sec):
                let position: [String: Any] = ["songId": songId, "positionMs": Int((max(0, sec) * 1000).rounded())]
                o = ["type": "transfer", "payload": ["targetDeviceId": id, "play": true, "position": position]]
            }
            return String(decoding: (try? JSONSerialization.data(withJSONObject: o, options: .sortedKeys)) ?? Data(), as: UTF8.self)
        }
    }

    /// What a move or a button needs done, one after the other. If one fails, the rest is left.
    public enum Action: Equatable {
        case send(Message)
        /// `hello` in a second: a device that is told to jump does it after a look at the server, and
        /// tells nobody. Asked at once it answers with its old place.
        case askSoon
        case pausePhone
        case playPhone(Report, at: Double)
        /// Have the server's queue stand at this song (`saving`): a device takes its queue from there.
        case save(Report)
        /// Give it these songs, from the current one on (`nextIds`).
        case playSpeaker(String, Report, at: Double)
        /// play, pause, next or seek (value: seconds).
        case speaker(String, String, Double?)
        /// Stop it, and say where it was.
        case stopSpeaker(String)
    }

    /// The body for POST /api/playback/state that puts the server's queue at this song: the page
    /// that keeps it up to date may have slept. Nil when it is there; throws when it has no such song.
    public static func saving(_ report: Report, over server: Data, now: Date) throws -> [String: Any]? {
        let o = try object(server)
        let queue = o["queue"] as? [[String: Any]] ?? [], current = Int(Subsonic.num(o["currentIndex"]) ?? 0)
        let same = queue.indices.filter { Subsonic.str(queue[$0]["id"]) == report.song?.id }
        if same.contains(current) { return nil }
        guard let i = same.first(where: { $0 > current }) ?? same.first else {
            throw SubsonicError.failed("The server doesn't have this queue yet. Open the AIDJ tab once, then try again.")
        }
        // Just after the one that is there, should that clock run ahead: an older one is refused.
        let stamp = iso.string(from: max(now, (date(o["queueUpdatedAt"]) ?? .distantPast).addingTimeInterval(0.001)))
        return ["queue": queue, "currentIndex": i, "queueUpdatedAt": stamp,
                "originalQueue": o["originalQueue"] as? [[String: Any]] ?? [], "isShuffled": o["isShuffled"] as? Bool ?? false]
    }

    /// The buttons here, for what plays somewhere else.
    public enum Order: Hashable { case play, pause, next, back, seek(Double) }

    /// Empty when it can't be done: a paused device takes no commands, only Play.
    public static func remote(_ order: Order, _ h: Holder, now: Date) -> [Action] {
        let r = h.report, at = r.position(now: now)
        // Back later than this restarts the song (src/lib/player/previous.ts).
        let restart = order == .back && at > 3
        switch h.target {
        case .phone: return []
        case .device(let id):
            guard r.playing || order == .play else { return [] }
            let go = { (sec: Double) in Action.send(.play(on: id, songId: r.song?.id ?? "", positionSec: sec)) }
            switch order {
            case .pause: return [.send(.command("pause"))]
            case .next: return [.send(.command("next"))]
            case .back: return restart ? [go(0), .askSoon] : [.send(.command("previous"))]
            case .play: return [.save(r), go(at)]
            case .seek(let sec): return [go(sec), .askSoon]
            }
        case .speaker(let id):
            switch order {
            case .play: return [.speaker(id, "play", nil)]
            case .pause: return [.speaker(id, "pause", nil)]
            case .next: return [.speaker(id, "next", nil)]
            case .seek(let sec): return [.speaker(id, "seek", sec)]
            case .back:
                // Its own Back only knows the songs it was given, from the one it started with.
                guard !restart, r.songs.indices.contains(r.index - 1) else { return [.speaker(id, "seek", 0)] }
                var before = r
                before.index -= 1
                return [.playSpeaker(id, before, at: 0)]
            }
        }
    }
}

// MARK: - Who has the music

extension PlayTargets {
    /// A line of the sheet.
    public struct Row: Equatable, Identifiable {
        public enum State: Equatable { case playing, paused, connecting, ready }
        public let target: Target
        public let name: String
        /// phone, mobile, tablet, desktop or speaker
        public let kind: String
        public let state: State
        public let text: String?
        public var id: Target { target }
    }

    /// Everything the sheet knows, and what it makes of it.
    public struct Board: Equatable {
        /// This phone as the others know it: nil until the web page has said. Without it this phone
        /// would be listed as another device.
        public var phoneId: String?
        /// This phone's own player, never what the server says about it.
        public var phone: Report?
        public var listed: [Device] = []
        public var saved: Report?
        /// When it was read.
        public var savedAt = Date.distantPast
        /// What each other device last said itself.
        public var words: [String: Report] = [:]
        /// Nil: the server has no Music Assistant.
        public var speakers: [Speaker]?
        /// The speaker that plays our songs.
        public var speaker: Holder?
        /// The device paused with the buttons here: Play is still for that one.
        public var pausedId: String?
        private var idle = 0

        public init() {}

        /// A device's own words, but not this phone's web page: its player is asked directly.
        public mutating func hear(_ r: Report) {
            if let id = r.deviceId, let phoneId, id != phoneId { words[id] = r }
        }

        /// What our speaker does. Idle twice in a row: it stopped, or something else took it.
        public mutating func speakerSaid(_ s: SpeakerState, now: Date) {
            guard let h = speaker else { return }
            idle = s.state == .idle ? idle + 1 : 0
            guard idle == 0 else { if idle > 1 { idle = 0; speaker = nil }; return }
            var r = h.report
            if let id = s.songId, r.song?.id != id {
                // The next one like it in what it was given; after a restart of the app, in the saved queue.
                if !r.songs.contains(where: { $0.id == id }) { r.songs = saved?.songs ?? []; r.index = -1 }
                r.index = r.songs.indices.first { $0 > r.index && r.songs[$0].id == id } ?? r.songs.firstIndex { $0.id == id } ?? -1
            }
            r.playing = s.state == .playing; r.positionSec = s.positionSec; r.at = now
            speaker = Holder(h.target, h.name, r)
        }

        /// Everybody is asked every 20 s. What is older counts for nothing: with no signal, or after
        /// the phone was away, its buttons are its own.
        private func isFresh(_ at: Date?, _ now: Date) -> Bool { at.map { now.timeIntervalSince($0) < 45 } ?? false }

        /// The other devices that play: by their own words, else by the server's copy, for one that
        /// was seen lately. (Nobody takes a device off that went away while the server restarted.)
        func playing(now: Date) -> [Holder] {
            Set(words.keys).union([saved?.deviceId].compactMap { $0 }).compactMap { id -> Holder? in
                let copy = saved?.deviceId == id && isFresh(savedAt, now) && listed.contains { $0.id == id } ? saved : nil
                guard id != phoneId, let r = isFresh(words[id]?.at, now) ? words[id] : copy, r.playing else { return nil }
                return Holder(.device(id), name(id), r)
            }.sorted { $0.name < $1.name }
        }

        private func name(_ id: String) -> String {
            listed.first { $0.id == id }?.name ?? words[id]?.deviceName ?? saved?.deviceName ?? "Another device"
        }

        /// Whoever plays, else whoever goes on when you press Play here.
        public func holder(now: Date) -> Holder? {
            let mine = phone.flatMap { $0.song == nil ? nil : Holder(.phone, "This iPhone", $0) }
            if let mine, mine.report.playing { return mine }
            let device = playing(now: now).first
            if let speaker, isFresh(speaker.report.at, now), speaker.report.playing || device == nil { return speaker }
            if let device { return device }
            if let id = pausedId, let r = words[id], isFresh(r.at, now) { return Holder(.device(id), name(id), r) }
            return mine
        }

        /// This phone, then the devices by name: a row that moves is a row you miss. Then the speakers.
        public func rows(_ move: Move?, now: Date) -> (devices: [Row], speakers: [Row]) {
            let h = holder(now: now), others = playing(now: now)
            let row = { (t: Target, name: String, kind: String, text: String?) -> Row in
                let state: Row.State
                if let move, move.to == t, [.knocking, .stopping, .starting].contains(move.step) { state = .connecting }
                else if let h, h.target == t { state = h.report.playing ? .playing : .paused } else { state = .ready }
                let shown = [.playing: "Playing", .paused: "Paused", .connecting: "Connecting…"][state]
                return Row(target: t, name: name, kind: kind, state: state, text: shown ?? text)
            }
            var devices = [row(.phone, "This iPhone", "phone", nil)]
            if let phoneId {
                var all = listed.filter { $0.id != phoneId }
                for o in others { // one that plays belongs in the list
                    if case .device(let id) = o.target, !all.contains(where: { $0.id == id }) {
                        all.append(Device(id: id, name: o.name, type: "desktop", lastSeen: o.report.at))
                    }
                }
                devices += all.sorted { ($0.name.lowercased(), $0.id) < ($1.name.lowercased(), $1.id) }.map { d in
                    let also = others.contains { $0.target == .device(d.id) }
                    return row(.device(d.id), d.name, d.type, also ? "Also playing" : isFresh(words[d.id]?.at, now) ? "Online" : lastSeen(d.lastSeen, now: now))
                }
            }
            return (devices, (speakers ?? []).map { s in row(.speaker(s.id), s.name, "speaker", inUse(s).map { "In use: \($0)" } ?? "Available") })
        }

        /// What would be interrupted: another app, or music nobody started here. Ask first.
        public func inUse(_ s: Speaker) -> String? {
            speaker?.target == .speaker(s.id) ? nil : s.busyWith ?? (s.playing ? "other music" : nil)
        }
    }
}

// MARK: - Moving it

extension PlayTargets {
    /// The music on its way to somewhere else.
    ///
    /// It interrupts nothing before the new device has answered, takes the place in the song from
    /// the one that stops, and says so (`note`) when something couldn't be confirmed.
    public struct Move: Equatable {
        public enum Step: Equatable {
            /// Is that device there? The music still plays where it was.
            case knocking
            /// The one that plays was told to stop: its last word says exactly where it was.
            case stopping
            /// The new one was told to play.
            case starting
            /// It says it plays. Does the song move? A browser that won't start without a tap says so too.
            case checking
            case done, failed
        }

        public enum Event: Equatable {
            case word(Report)
            case phonePlays
            case speaker(SpeakerState)
            /// An action failed.
            case error(String)
            /// The other devices can't be told anything.
            case lineDown(String)
            case tick
        }

        public private(set) var music: Holder
        public let to: Target
        public let name: String
        public private(set) var step = Step.knocking
        public var isUnderWay: Bool { step != .done && step != .failed }
        /// Why it failed, or what isn't certain.
        public private(set) var note: String?

        private let phoneId: String
        private var report: Report
        private var deadline: Date
        /// The one that played hasn't said that it stopped.
        private var unheard = false
        private var first: Report?
        private var askedAt = Date.distantPast

        /// `music` isn't at `to` yet. `phoneId`: this phone, as the others know it.
        public static func start(_ music: Holder, to: Target, name: String, phoneId: String, now: Date) -> (Move, [Action]) {
            var m = Move(music: music, to: to, name: name, phoneId: phoneId, report: music.report, deadline: now.addingTimeInterval(4))
            if case .device = to { return (m, [.send(.hello)]) }
            let actions = m.leave(now)
            return (m, actions)
        }

        private init(music: Holder, to: Target, name: String, phoneId: String, report: Report, deadline: Date) {
            self.music = music; self.to = to; self.name = name; self.phoneId = phoneId; self.report = report; self.deadline = deadline
        }

        private mutating func leave(_ now: Date) -> [Action] {
            if case .speaker(let id) = music.target {
                (step, deadline) = (.stopping, now.addingTimeInterval(20))
                return [.stopSpeaker(id)]
            }
            if case .device = music.target, music.report.playing {
                unheard = true
                // From device to device one message does both: it starts one and stops the others.
                guard case .device = to else {
                    (step, deadline) = (.stopping, now.addingTimeInterval(3))
                    // Asked as well: one that had just paused by itself says so too.
                    return [.send(.stopOthers(except: phoneId)), .send(.hello)]
                }
            }
            return arrive(now)
        }

        private mutating func arrive(_ now: Date) -> [Action] {
            let at = report.position(now: now), pause: [Action] = music.target == .phone && music.report.playing ? [.pausePhone] : []
            step = .starting
            switch to {
            case .phone:
                deadline = now.addingTimeInterval(8)
                return [.playPhone(report, at: at)]
            case .device(let id):
                deadline = now.addingTimeInterval(10)
                // A device that plays keeps the server up to date itself.
                return (unheard ? [] : [.save(report)]) + pause + [.send(.play(on: id, songId: report.song?.id ?? "", positionSec: at))]
            case .speaker(let id):
                deadline = now.addingTimeInterval(40) // a cold one takes 6 s, the server waits 30
                return pause + [.playSpeaker(id, report, at: at)]
            }
        }

        /// `holder`: who has the music now. It plays on while this knocks, perhaps into the next song.
        public mutating func handle(_ event: Event, holder: Holder? = nil, now: Date) -> [Action] {
            if step == .knocking, let holder, holder.target != to { (music, report) = (holder, holder.report) }
            let late = event == .tick && now >= deadline
            var new: Report?
            if case .word(let r) = event, let id = r.deviceId {
                if to == .device(id) { new = r }
                if music.target == .device(id), unheard, !r.playing {
                    unheard = false
                    if step == .done { note = nil }
                    guard step == .stopping else { return [] }
                    if r.song != nil { report = r }
                    return arrive(now)
                }
            }
            switch (step, event) {
            case (.knocking, .word) where new != nil: return leave(now)
            case (.stopping, .speaker(let s)):
                report.index = s.songId.flatMap { id in report.songs.firstIndex { $0.id == id } } ?? report.index
                (report.playing, report.positionSec) = (false, s.positionSec)
                return arrive(now)
            case (.stopping, .error), (.stopping, .lineDown),
                 (.stopping, _) where late:
                // It doesn't say: go on from where it must be by now, and say that at the end.
                unheard = true
                return arrive(now)
            case (.starting, .phonePlays) where to == .phone: finish()
            case (.starting, .speaker(let s)) where s.state == .playing: finish()
            case (.starting, .word) where new?.playing == true:
                (step, first, askedAt, deadline) = (.checking, new, now, now.addingTimeInterval(12))
            case (.checking, .word):
                guard let new, let first else { break }
                if !new.playing { end(.failed, "\(name) stopped again. It may need Play pressed on it once.") }
                else if new.song?.id != first.song?.id || new.positionSec > first.positionSec + 1 { finish() }
            case (.checking, .tick) where !late && now.timeIntervalSince(askedAt) >= 3:
                askedAt = now
                return [.send(.hello)]
            case (.starting, .error(let why)): end(.failed, why)
            case (_, .lineDown(let why)) where needsLine: end(.failed, why)
            case (.knocking, _) where late: end(.failed, "\(name) doesn't answer. Open AIDJ on it, then try again.")
            case (.starting, _) where late: end(.failed, "\(name) didn't start.")
            case (.checking, _) where late: end(.failed, "\(name) says it plays, but the song doesn't move. Press Play on it once.")
            default: break
            }
            return []
        }

        private var needsLine: Bool { if case .device = to { return isUnderWay } else { return false } }

        private mutating func finish() { end(.done, unheard ? "\(music.name) hasn't said that it stopped. It may still be playing." : nil) }

        private mutating func end(_ s: Step, _ why: String?) { (step, note) = (s, why) }
    }
}

// MARK: - The line to the other devices

extension PlayTargets {
    /// This phone's own connection to the playback socket: it works while the web page is asleep, or
    /// its socket is dead and it doesn't know yet.
    ///
    /// - It never says a `deviceId`: the server ties a socket to the first one it hears, and reports
    ///   that device as stopped when the socket closes.
    /// - Nothing is said before the server has answered a heartbeat: it only listens once it has
    ///   looked up the session, and what comes in before that is lost.
    @available(iOS 15.0, macOS 12.0, *)
    public actor Link {
        private let request: @Sendable () async -> URLRequest?
        private let hear: @Sendable (Word) -> Void
        private let patience: Double
        private let session: URLSession
        private var socket: URLSessionWebSocketTask?
        private var heardAt = Date.distantPast
        private var saidAt = Date.distantPast
        private var waiting: [Message] = []
        private var loop: Task<Void, Never>?

        /// `request`: wss://…/ws/playback with the sign-in headers, asked for at each connection.
        public init(patience: Double = 4, request: @escaping @Sendable () async -> URLRequest?, hear: @escaping @Sendable (Word) -> Void) {
            self.request = request; self.hear = hear; self.patience = patience
            let c = URLSessionConfiguration.ephemeral
            c.httpShouldSetCookies = false // the sign-in is sent by hand
            session = URLSession(configuration: c)
        }

        deinit { session.invalidateAndCancel() }

        public func open() {
            guard loop == nil else { return }
            loop = Task { [weak self] in while !Task.isCancelled, let self { await self.turn() } }
        }

        public func close() {
            loop?.cancel()
            loop = nil
            waiting = []
            hangUp()
        }

        /// Said within a moment, or not at all: then `closed` is heard.
        public func send(_ m: Message) { waiting.append(m) }

        private func turn() async {
            // The server hangs up on who says nothing for a minute.
            guard !waiting.isEmpty || Date().timeIntervalSince(saidAt) > 20 else { return await sleep(0.05) }
            if waiting.isEmpty { waiting = [.heartbeat] }
            let was = socket
            guard await answers() else {
                guard !Task.isCancelled else { return } // closed: another turn may have the line by now
                let signedOut = socket?.closeCode.rawValue == 4001
                hangUp()
                waiting = [] // said later, it would start something nobody asks for any more
                hear(.closed(signedOut ? "Not signed in: open the AIDJ tab and sign in." : "The server can't be reached."))
                return await sleep(patience / 2)
            }
            if socket !== was { hear(.askAgain) }
            while !waiting.isEmpty { try? await socket?.send(.string(waiting.removeFirst().json)) }
            saidAt = Date()
        }

        /// Says hello to the server until it answers. A socket that says it is open can be dead (iOS
        /// cut it while the app was away): then a new one is tried.
        private func answers() async -> Bool {
            for again in [false, true] {
                if socket == nil, let r = await request() {
                    let s = session.webSocketTask(with: r)
                    s.maximumMessageSize = 32 << 20 // a device sends its whole queue; 1 MB is the default
                    s.resume()
                    socket = s
                    listen(s)
                }
                guard let s = socket, !Task.isCancelled else { return false }
                let since = Date()
                if since.timeIntervalSince(heardAt) < 2 { return true }
                while Date().timeIntervalSince(since) < patience, socket === s, s.closeCode == .invalid, !Task.isCancelled {
                    Task { try? await s.send(.string(Message.heartbeat.json)) } // waits while it connects
                    for _ in 0..<8 where heardAt < since { await sleep(0.05) }
                    if heardAt >= since { return true }
                }
                if again || s.closeCode.rawValue == 4001 || Task.isCancelled { return false }
                hangUp()
            }
            return false
        }

        private func listen(_ s: URLSessionWebSocketTask) {
            Task { [weak self] in
                while let m = try? await s.receive() { await self?.took(m, s) }
                await self?.lost(s)
            }
        }

        private func took(_ m: URLSessionWebSocketTask.Message, _ s: URLSessionWebSocketTask) {
            guard s === socket else { return }
            heardAt = Date()
            if case .string(let text) = m, let w = Word.parse(text, now: heardAt) { hear(w) }
        }

        /// Broken: the next turn opens a new one, at once.
        private func lost(_ s: URLSessionWebSocketTask) {
            guard s === socket, s.closeCode.rawValue != 4001 else { return }
            socket = nil
            (heardAt, saidAt) = (.distantPast, .distantPast)
        }

        private func hangUp() {
            socket?.cancel(with: .goingAway, reason: nil)
            socket = nil
            heardAt = .distantPast
        }

        private func sleep(_ sec: Double) async { try? await Task.sleep(nanoseconds: UInt64(sec * 1_000_000_000)) }
    }
}
