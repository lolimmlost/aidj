import Network
import XCTest
@testable import AIDJKit

final class PlayTargetsTests: XCTestCase {
    private typealias P = PlayTargets
    private let t0 = Date(timeIntervalSince1970: 1_798_000_000)
    private func at(_ sec: Double) -> Date { t0.addingTimeInterval(sec) }
    private func data(_ s: String) -> Data { Data(s.utf8) }
    private let songs = ["a", "b", "c"].map { LibrarySong(id: $0, title: $0.uppercased(), artist: "Artist", durationSec: 200) }

    private func says(_ id: String?, playing: Bool, _ index: Int = 0, _ sec: Double = 0, at sayAt: Double = 0) -> P.Report {
        P.Report(deviceId: id, deviceName: id.map { "\($0) by itself" }, playing: playing, songs: songs, index: index, positionSec: sec, at: at(sayAt))
    }
    private func device(_ id: String, _ name: String, type: String = "desktop", seen: Double = 0) -> P.Device {
        P.Device(id: id, name: name, type: type, lastSeen: at(seen))
    }

    // MARK: The routes and the socket, as they answer

    func testDevices() throws {
        // src/routes/api/playback/devices.ts
        let d = try P.devices(data("""
        {"devices":[{"id":"Xk3","deviceName":"Windows Desktop","deviceType":"desktop","lastSeenAt":"2026-12-22T03:55:10.123Z"},
                    {"id":"Ab9","deviceName":"iOS Phone","deviceType":"mobile","lastSeenAt":"2026-12-22T03:56:00.000Z"}]}
        """))
        XCTAssertEqual(d.map(\.id), ["Xk3", "Ab9"])
        XCTAssertEqual(d[0].name, "Windows Desktop")
        XCTAssertEqual(d[1].lastSeen.timeIntervalSince(d[0].lastSeen), 49.877, accuracy: 0.001)
        XCTAssertThrowsError(try P.devices(data("<html>")))
    }

    func testSession() throws {
        // src/routes/api/playback/state.ts
        let r = try P.session(data("""
        {"queue":[{"id":"s1","name":"One","title":"One","albumId":"al","duration":200,"track":1,"artist":"A"},
                  {"id":"s2","name":"Two","albumId":"al","duration":0,"track":2}],
         "originalQueue":[],"currentIndex":1,"currentPositionMs":9000,"isPlaying":true,"volume":0.5,"isShuffled":false,
         "activeDevice":{"id":"Xk3","name":"Windows Desktop","type":"desktop"},"queueUpdatedAt":"2026-12-22T03:50:00.000Z",
         "positionUpdatedAt":"2026-12-22T03:55:07.000Z","playStateUpdatedAt":"2026-12-22T03:50:00.000Z","updatedAt":"2026-12-22T03:55:07.000Z"}
        """))
        XCTAssertEqual(r.deviceId, "Xk3")
        XCTAssertEqual(r.deviceName, "Windows Desktop")
        XCTAssertTrue(r.playing)
        XCTAssertEqual(r.song, LibrarySong(id: "s2", title: "Two", albumId: "al")) // only `name`; a length of 0 is no length
        XCTAssertEqual(r.position(now: r.at.addingTimeInterval(53)), 62)

        // A new account: nothing yet, and nobody played.
        let none = try P.session(data(#"{"queue":[],"currentIndex":0,"currentPositionMs":0,"isPlaying":false,"activeDevice":{"id":null,"name":null,"type":null}}"#))
        XCTAssertNil(none.deviceId)
        XCTAssertNil(none.song)
    }

    func testTheSpeakerRoutes() throws {
        // src/routes/api/speakers/index.ts
        XCTAssertNil(try P.speakers(data(#"{"configured":false,"speakers":[]}"#)))
        let s = try XCTUnwrap(P.speakers(data("""
        {"configured":true,"speakers":[
          {"id":"tv","name":"Living Room TV","provider":"chromecast","playbackState":"playing","volume":30,"busyWith":"YouTube"},
          {"id":"k","name":"Kitchen","provider":"sonos","playbackState":"idle","volume":null,"busyWith":null}]}
        """)))
        XCTAssertEqual(s, [P.Speaker(id: "tv", name: "Living Room TV", playing: true, busyWith: "YouTube"),
                           P.Speaker(id: "k", name: "Kitchen", playing: false, busyWith: nil)])
        // src/routes/api/speakers/state.ts
        XCTAssertEqual(try P.speakerState(data(#"{"state":"playing","currentSongId":"b","positionSec":61.5,"durationSec":200,"upcomingSongIds":["c"],"sampledAt":1798000000000}"#)),
                       P.SpeakerState(state: .playing, songId: "b", positionSec: 61.5))
        XCTAssertEqual(try P.speakerState(data(#"{"state":"idle","currentSongId":null,"positionSec":0,"durationSec":null,"upcomingSongIds":[],"sampledAt":1}"#)).songId, nil)
    }

    func testWhatComesInOnTheSocket() {
        // broadcastStateViaWS in usePlaybackSync.ts, as the server passes it on. Its stamps are from the last save.
        let text = """
        {"type":"state","payload":{"queue":[{"id":"s1","name":"One","duration":200}],"originalQueue":[],"currentIndex":0,"currentPositionMs":62400,
         "isPlaying":true,"volume":1,"isShuffled":false,"deviceId":"Xk3","deviceName":"Windows Desktop","queueUpdatedAt":"2026-12-22T03:50:00.000Z",
         "positionUpdatedAt":"2026-12-22T03:55:07.000Z","playStateUpdatedAt":"2026-12-22T03:50:00.000Z"}}
        """
        guard case .report(let r)? = P.Word.parse(text, now: t0) else { return XCTFail("no report") }
        XCTAssertEqual([r.deviceId, r.deviceName, r.song?.id], ["Xk3", "Windows Desktop", "s1"])
        XCTAssertEqual(r.position(now: at(2)), 64.4, accuracy: 0.001) // true when we heard it
        // The server takes a device off that lost its connection (playback-websocket.ts, on close).
        XCTAssertEqual(P.Word.parse(#"{"type":"state","payload":{"isPlaying":false,"deviceId":null,"deviceName":null,"playStateUpdatedAt":"2026-12-22T03:50:00.000Z"}}"#, now: t0), .askAgain)
        for other in [#"{"type":"heartbeat_ack"}"#, #"{"type":"transfer","payload":{"targetDeviceId":"x","play":true}}"#, "junk"] {
            XCTAssertNil(P.Word.parse(other, now: t0), other)
        }
    }

    /// Checked against the real handlers in usePlaybackSync.ts and playback-handoff.ts (parseHandoff).
    func testWhatIsSaid() {
        XCTAssertEqual(P.Message.hello.json, #"{"type":"sync_request"}"#)
        XCTAssertEqual(P.Message.heartbeat.json, #"{"type":"heartbeat"}"#)
        XCTAssertEqual(P.Message.command("pause").json, #"{"payload":{"action":"pause"},"type":"command"}"#)
        XCTAssertEqual(P.Message.stopOthers(except: "me").json, #"{"payload":{"play":false,"targetDeviceId":"me"},"type":"transfer"}"#)
        XCTAssertEqual(P.Message.play(on: "pc", songId: "s1", positionSec: 83.0004).json,
                       #"{"payload":{"play":true,"position":{"positionMs":83000,"songId":"s1"},"targetDeviceId":"pc"},"type":"transfer"}"#)
    }

    func testTheServersQueueIsPutAtTheSong() throws {
        let server = data("""
        {"queue":[{"id":"a","name":"A","genre":"Rock","bpm":120},{"id":"b","name":"B"},{"id":"a","name":"A"}],"originalQueue":[{"id":"b"}],"currentIndex":1,
         "isShuffled":true,"queueUpdatedAt":"2026-12-22T03:50:00.000Z","positionUpdatedAt":"2026-12-22T03:50:00.000Z"}
        """)
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-22T04:00:00Z"))
        XCTAssertNil(try P.saving(says(nil, playing: true, 1), over: server, now: now)) // it is there
        let body = try XCTUnwrap(P.saving(says(nil, playing: true, 0), over: server, now: now))
        XCTAssertEqual(body["currentIndex"] as? Int, 2) // the next one like it, not the one before
        XCTAssertEqual((body["queue"] as? [[String: Any]])?.first?["bpm"] as? Int, 120) // songs go back as they came
        XCTAssertEqual(body["isShuffled"] as? Bool, true)
        XCTAssertEqual((body["originalQueue"] as? [Any])?.count, 1)
        XCTAssertEqual(body["queueUpdatedAt"] as? String, "2026-12-22T04:00:00.000Z")
        XCTAssertNil(body["isPlaying"]) // who plays is for the devices to say
        // That clock runs ahead: an older stamp would be refused.
        let early = try XCTUnwrap(P.saving(says(nil, playing: true, 0), over: server, now: now.addingTimeInterval(-3600)))
        XCTAssertEqual(early["queueUpdatedAt"] as? String, "2026-12-22T03:50:00.001Z")
        XCTAssertThrowsError(try P.saving(says(nil, playing: true, 2), over: server, now: now))
    }

    // MARK: Texts and positions

    func testLastSeen() {
        let seen = [0.0, 59, 60, 299, 3599, 3600, 86399, 259_200].map { P.lastSeen(t0, now: at($0)) }
        XCTAssertEqual(seen, ["Seen just now", "Seen just now", "Seen 1 min ago", "Seen 4 min ago", "Seen 59 min ago", "Seen 1 h ago", "Seen 23 h ago", "Seen 3 d ago"])
        XCTAssertEqual(P.lastSeen(at(90), now: t0), "Seen just now") // the server's clock runs ahead
    }

    /// The rules of resolveTransferPosition (playback-handoff.test.ts), and number 10 in the brief.
    func testAPositionGoesWithItsTime() {
        XCTAssertEqual(says("pc", playing: true, 0, 9).position(now: at(53)), 62) // heard at 0:09, 53 s ago
        XCTAssertEqual(says("pc", playing: false, 0, 42).position(now: at(600)), 42)
        XCTAssertEqual(says("pc", playing: true, 0, 9).position(now: at(-30)), 9) // a stamp from the future
        XCTAssertEqual(says("pc", playing: true, 0, 190).position(now: at(60)), 199) // a second before the end
        XCTAssertEqual(P.Report(playing: true, songs: [], positionSec: .nan, at: t0).position(now: at(5)), 5)
    }

    // MARK: Who has the music

    private func board(_ change: (inout P.Board) -> Void = { _ in }) -> P.Board {
        var b = P.Board()
        b.phoneId = "me"
        b.phone = says(nil, playing: false, 0, 5)
        b.savedAt = t0
        b.listed = [device("me", "iOS Phone", type: "mobile"), device("pc", "Windows Desktop", seen: -120), device("pad", "iPad", type: "tablet", seen: -20)]
        change(&b)
        return b
    }

    func testThePhoneIsFirstAndTheRestKeepTheirPlace() {
        let rows = board().rows(nil, now: t0).devices
        XCTAssertEqual(rows.map(\.name), ["This iPhone", "iPad", "Windows Desktop"])
        XCTAssertEqual(rows.map(\.text), ["Paused", "Seen just now", "Seen 2 min ago"])
        XCTAssertEqual(rows.map(\.state), [.paused, .ready, .ready])
        // Whoever plays or was seen last: the same order.
        let later = board { $0.hear(says("pc", playing: true)); $0.phone = nil }.rows(nil, now: at(1)).devices
        XCTAssertEqual(later.map(\.name), rows.map(\.name))
        XCTAssertEqual(later.map(\.text), [nil, "Seen just now", "Playing"])
        XCTAssertEqual(later.map(\.state), [.ready, .ready, .playing])
    }

    func testBeforeThePageSaidWhoThisPhoneIsItIsNotListedTwice() {
        var b = board { $0.phoneId = nil }
        b.hear(says("me", playing: true))
        XCTAssertEqual(b.rows(nil, now: t0).devices.map(\.name), ["This iPhone"])
        XCTAssertTrue(b.words.isEmpty)
    }

    func testWhoPlays() {
        // This phone, whatever the server or its own page says about it.
        var b = board { $0.phone?.playing = true; $0.saved = says("me", playing: false) }
        b.hear(says("me", playing: false))
        XCTAssertEqual(b.holder(now: t0)?.target, .phone)
        // Both: this phone has it, and the other one's row says so.
        b.hear(says("pc", playing: true))
        XCTAssertEqual(b.holder(now: t0)?.target, .phone)
        XCTAssertEqual(b.rows(nil, now: t0).devices.map(\.text), ["Playing", "Seen just now", "Also playing"])
        // A device in its own words, over the server's older copy.
        b = board { $0.saved = says("pc", playing: true, 0, 9, at: -53); $0.hear(says("pc", playing: false, 0, 70)) }
        XCTAssertEqual(b.holder(now: t0)?.target, .phone)
        // The server's copy until it has said something: with the time since.
        b = board { $0.saved = says("pc", playing: true, 0, 9, at: -53) }
        XCTAssertEqual(b.holder(now: t0)?.name, "Windows Desktop")
        XCTAssertEqual(b.holder(now: t0)?.report.position(now: t0), 62)
        // It went away while the server restarted: the copy still says it plays, but nobody has seen it.
        b.listed.removeAll { $0.id == "pc" }
        XCTAssertEqual(b.holder(now: t0)?.target, .phone)
        // It speaks for itself, though the list doesn't have it: then it belongs in it.
        b.hear(says("pc", playing: true))
        XCTAssertEqual(b.rows(nil, now: t0).devices.map(\.name), ["This iPhone", "iPad", "pc by itself"])
    }

    func testPausedFromHerePlayIsStillForThatDevice() {
        var b = board { $0.hear(says("pc", playing: false, 1, 30)) }
        XCTAssertEqual(b.holder(now: t0)?.target, .phone) // paused over there: Play here means here
        b.pausedId = "pc"
        XCTAssertEqual(b.holder(now: at(5))?.target, .device("pc"))
        XCTAssertEqual(b.rows(nil, now: at(5)).devices.map(\.text), [nil, "Seen just now", "Paused"])
        b.phone?.playing = true
        XCTAssertEqual(b.holder(now: at(5))?.target, .phone)
    }

    /// With no signal, or after the phone was away: its own songs, whatever was heard before.
    func testWhatWasHeardLongAgoDoesNotKeepThePhoneFromPlaying() {
        for hear in [
            { $0.hear(self.says("pc", playing: true)) },
            { $0.hear(self.says("pc", playing: false)); $0.pausedId = "pc" },
            { $0.saved = self.says("pc", playing: true, 0, 9, at: -53) },
            { $0.speaker = P.Holder(.speaker("k"), "Kitchen", self.says(nil, playing: true)) },
        ] as [(inout P.Board) -> Void] {
            let b = board(hear)
            XCTAssertNotEqual(b.holder(now: at(40))?.target, .phone)
            XCTAssertEqual(b.holder(now: at(46))?.target, .phone)
        }
    }

    func testSpeakers() {
        var b = board {
            $0.speakers = [P.Speaker(id: "k", name: "Kitchen", playing: false, busyWith: nil), P.Speaker(id: "tv", name: "TV", playing: true, busyWith: "YouTube"),
                           P.Speaker(id: "bath", name: "Bath", playing: true, busyWith: nil)]
        }
        XCTAssertEqual(b.rows(nil, now: t0).speakers.map(\.text), ["Available", "In use: YouTube", "In use: other music"])
        // Ours: it follows the songs it was given.
        b.speaker = P.Holder(.speaker("k"), "Kitchen", says(nil, playing: true, 0, 20))
        b.speakerSaid(P.SpeakerState(state: .playing, songId: "b", positionSec: 4), now: at(10))
        XCTAssertEqual(b.holder(now: at(12))?.report.song?.id, "b")
        XCTAssertEqual(b.holder(now: at(12))?.report.position(now: at(12)), 6)
        XCTAssertEqual(b.rows(nil, now: at(12)).speakers.map(\.text), ["Playing", "In use: YouTube", "In use: other music"])
        // Paused, it still has the music, unless a device plays.
        b.speakerSaid(P.SpeakerState(state: .paused, songId: "b", positionSec: 9), now: at(15))
        XCTAssertEqual(b.rows(nil, now: at(15)).speakers.first?.text, "Paused")
        b.hear(says("pc", playing: true, at: 15))
        XCTAssertEqual(b.holder(now: at(15))?.target, .device("pc"))
        // Idle once is a gap between songs, twice is stopped (useSpeakerSync.ts, RELEASE_POLLS).
        b.speakerSaid(P.SpeakerState(state: .idle, songId: nil, positionSec: 0), now: at(18))
        XCTAssertNotNil(b.speaker)
        b.speakerSaid(P.SpeakerState(state: .idle, songId: nil, positionSec: 0), now: at(21))
        XCTAssertNil(b.speaker)
        // After a restart of the app the songs come from the saved queue.
        b.saved = says("me", playing: false)
        b.speaker = P.Holder(.speaker("k"), "Kitchen", P.Report(playing: true, songs: [], positionSec: 0, at: at(22)))
        b.speakerSaid(P.SpeakerState(state: .playing, songId: "c", positionSec: 1), now: at(22))
        XCTAssertEqual(b.speaker?.report.song?.title, "C")
    }

    // MARK: Moving it

    private func holder(_ t: P.Target, playing: Bool = true, _ index: Int = 0, _ sec: Double = 60) -> P.Holder {
        let id: String? = { if case .device(let id) = t { return id } else { return nil } }()
        return P.Holder(t, t == .phone ? "This iPhone" : t == .speaker("k") ? "Kitchen" : "Windows Desktop", says(id, playing: playing, index, sec))
    }
    /// To a device: `answers` for one that is there, and says so at once.
    private func start(_ h: P.Holder, to: P.Target, _ name: String, answers: Bool = true) -> (P.Move, [P.Action]) {
        var (m, todo) = P.Move.start(h, to: to, name: name, phoneId: "me", now: t0)
        if answers, case .device(let id) = to {
            XCTAssertEqual(todo, [.send(.hello)])
            todo = m.handle(.word(says(id, playing: false)), holder: h, now: t0)
        }
        return (m, todo)
    }

    /// The evening of 2026-12-21, 19:56: the computer is told, its last word says where it stopped,
    /// and only then does the phone start, there.
    func testPlayHereWaitsForTheLastWordOfTheComputer() {
        var (m, todo) = start(holder(.device("pc"), playing: true, 0, 9), to: .phone, "This iPhone")
        XCTAssertEqual(todo, [.send(.stopOthers(except: "me")), .send(.hello)])
        XCTAssertEqual(m.step, .stopping)
        // An answer from before it heard us.
        XCTAssertEqual(m.handle(.word(says("pc", playing: true, 0, 61.9, at: 0.1)), now: at(0.1)), [])
        XCTAssertEqual(m.handle(.word(says("other", playing: false)), now: at(0.2)), [])
        let last = says("pc", playing: false, 0, 62.4, at: 0.3)
        todo = m.handle(.word(last), now: at(0.3))
        XCTAssertEqual(todo, [.playPhone(last, at: 62.4)])
        XCTAssertEqual(m.handle(.phonePlays, now: at(1)), [])
        XCTAssertEqual(m.step, .done)
        XCTAssertNil(m.note)
    }

    /// Number 11: a computer that can't be heard. The phone plays from where it must be by now, and
    /// the sheet doesn't pretend that the computer stopped.
    func testPlayHereSaysSoWhenTheComputerIsSilent() {
        for why in [P.Move.Event.tick, .lineDown("The server can't be reached.")] {
            let h = holder(.device("pc"), playing: true, 0, 9)
            var (m, _) = start(h, to: .phone, "This iPhone")
            XCTAssertEqual(m.handle(.tick, now: at(2.9)), [])
            XCTAssertEqual(m.handle(why, now: at(3)), [.playPhone(h.report, at: 12)])
            _ = m.handle(.lineDown("The server can't be reached."), now: at(3.5)) // this phone starts without it
            _ = m.handle(.phonePlays, now: at(4))
            XCTAssertEqual(m.step, .done)
            XCTAssertEqual(m.note, "Windows Desktop hasn't said that it stopped. It may still be playing.")
            _ = m.handle(.word(says("pc", playing: true)), now: at(20))
            XCTAssertNotNil(m.note)
            _ = m.handle(.word(says("pc", playing: false)), now: at(21)) // it heard at last
            XCTAssertNil(m.note)
        }
    }

    func testAPausedComputerIsNotToldToStop() {
        let h = holder(.device("pc"), playing: false, 1, 30)
        let (m, todo) = start(h, to: .phone, "This iPhone")
        XCTAssertEqual(todo, [.playPhone(h.report, at: 30)])
        XCTAssertEqual(m.step, .starting)
    }

    /// To a device: nothing is interrupted before it has answered.
    func testADeviceThatIsNotThere() {
        var (m, todo) = start(holder(.phone), to: .device("pc"), "Windows Desktop", answers: false)
        XCTAssertEqual(todo, [.send(.hello)])
        todo = m.handle(.tick, now: at(3.9)) + m.handle(.tick, now: at(4)) + m.handle(.word(says("pc", playing: false)), now: at(5))
        XCTAssertEqual(todo, []) // no pause, no transfer, also not when it answers late
        XCTAssertEqual(m.step, .failed)
        XCTAssertEqual(m.note, "Windows Desktop doesn't answer. Open AIDJ on it, then try again.")
        (m, _) = start(holder(.phone), to: .device("pc"), "Windows Desktop", answers: false)
        XCTAssertEqual(m.handle(.lineDown("The server can't be reached."), now: at(1)), [])
        XCTAssertEqual(m.step, .failed)
        XCTAssertEqual(m.note, "The server can't be reached.")
    }

    func testFromThePhoneToADevice() {
        var (m, todo) = start(holder(.phone, playing: true, 0, 60), to: .device("pc"), "Windows Desktop", answers: false)
        // It answers two seconds later; the phone has gone on to the next song meanwhile.
        let now = holder(.phone, playing: true, 1, 0)
        todo = m.handle(.word(says("pc", playing: false, at: 2)), holder: now, now: at(2))
        XCTAssertEqual(todo, [.save(now.report), .pausePhone, .send(.play(on: "pc", songId: "b", positionSec: 2))])
        // It says it plays, and three seconds later its song has moved.
        _ = m.handle(.word(says("pc", playing: true, 1, 2, at: 3)), now: at(3))
        XCTAssertEqual(m.step, .checking)
        XCTAssertEqual(m.handle(.tick, now: at(5)), [])
        XCTAssertEqual(m.handle(.tick, now: at(6)), [.send(.hello)])
        _ = m.handle(.word(says("pc", playing: true, 1, 4.8, at: 6.1)), now: at(6.1))
        XCTAssertEqual(m.step, .done)
        XCTAssertNil(m.note)
    }

    /// A browser that may not start without a tap says that it plays, and is silent.
    func testADeviceThatOnlySaysItPlays() {
        var (m, _) = start(holder(.phone), to: .device("pc"), "Windows Desktop")
        _ = m.handle(.word(says("pc", playing: true, 0, 60)), now: at(1))
        var asked = 0
        for s in stride(from: 1.5, through: 12.5, by: 0.5) {
            asked += m.handle(.tick, now: at(s)).count
            _ = m.handle(.word(says("pc", playing: true, 0, 60)), now: at(s))
        }
        XCTAssertEqual(asked, 3)
        XCTAssertEqual(m.step, .checking)
        _ = m.handle(.tick, now: at(13))
        XCTAssertEqual(m.note, "Windows Desktop says it plays, but the song doesn't move. Press Play on it once.")
        // Its queue can't be saved for it: nothing has been paused then (that comes after).
        (m, _) = start(holder(.phone), to: .device("pc"), "Windows Desktop")
        _ = m.handle(.error("The server doesn't have this queue yet."), now: at(1))
        XCTAssertEqual(m.note, "The server doesn't have this queue yet.")
        // The page in front finds out by itself, and says that it stopped.
        (m, _) = start(holder(.phone), to: .device("pc"), "Windows Desktop")
        _ = m.handle(.word(says("pc", playing: true, 0, 60)), now: at(1))
        _ = m.handle(.word(says("pc", playing: false, 0, 60)), now: at(2))
        XCTAssertEqual(m.step, .failed)
        XCTAssertEqual(m.note, "Windows Desktop stopped again. It may need Play pressed on it once.")
        // It never starts.
        (m, _) = start(holder(.phone), to: .device("pc"), "Windows Desktop")
        _ = m.handle(.tick, now: at(10))
        XCTAssertEqual(m.note, "Windows Desktop didn't start.")
    }

    /// One message for both: it starts one and stops the others.
    func testFromDeviceToDevice() {
        var (m, todo) = start(holder(.device("pc"), playing: true, 0, 60), to: .device("pad"), "iPad")
        XCTAssertEqual(todo, [.send(.play(on: "pad", songId: "a", positionSec: 60))])
        _ = m.handle(.word(says("pc", playing: false, 0, 60.2)), now: at(0.2))
        _ = m.handle(.word(says("pad", playing: true, 0, 60.2)), now: at(0.5))
        _ = m.handle(.word(says("pad", playing: true, 0, 63)), now: at(3.5))
        XCTAssertEqual(m.step, .done)
        XCTAssertNil(m.note)
        (m, todo) = start(holder(.device("pc"), playing: true, 0, 60), to: .device("pad"), "iPad")
        _ = m.handle(.word(says("pad", playing: true, 0, 60.2)), now: at(0.5))
        _ = m.handle(.word(says("pad", playing: true, 0, 63)), now: at(3.5))
        XCTAssertEqual(m.note, "Windows Desktop hasn't said that it stopped. It may still be playing.")
    }

    func testSpeakersConnectThenPlay() {
        var b = board { $0.phone = says(nil, playing: true, 1, 60); $0.speakers = [P.Speaker(id: "k", name: "Kitchen", playing: false, busyWith: nil)] }
        var (m, todo) = start(b.holder(now: t0)!, to: .speaker("k"), "Kitchen")
        XCTAssertEqual(todo, [.pausePhone, .playSpeaker("k", b.phone!, at: 60)])
        XCTAssertEqual(b.phone?.nextIds, ["b", "c"])
        XCTAssertEqual(b.rows(m, now: at(1)).speakers.first?.text, "Connecting…")
        XCTAssertEqual(b.rows(m, now: at(1)).devices.first?.text, "Playing") // until it is paused
        _ = m.handle(.speaker(P.SpeakerState(state: .playing, songId: "b", positionSec: 60)), now: at(6))
        XCTAssertEqual(m.step, .done)
        b.phone?.playing = false
        b.speaker = P.Holder(.speaker("k"), "Kitchen", says(nil, playing: true, 1, 60, at: 6))
        XCTAssertEqual(b.rows(m, now: at(6)).speakers.first?.state, .playing)
        (m, _) = start(holder(.phone), to: .speaker("k"), "Kitchen")
        _ = m.handle(.error("Kitchen didn't start: server answered 502."), now: at(3))
        XCTAssertEqual(m.note, "Kitchen didn't start: server answered 502.")
        // And back: the speaker says which song it had come to, and where.
        (m, todo) = start(holder(.speaker("k"), playing: true, 0, 60), to: .device("pc"), "Windows Desktop")
        XCTAssertEqual(todo, [.stopSpeaker("k")])
        todo = m.handle(.speaker(P.SpeakerState(state: .playing, songId: "c", positionSec: 12.5)), now: at(1))
        XCTAssertEqual(todo.last, .send(.play(on: "pc", songId: "c", positionSec: 12.5)))
        XCTAssertEqual(todo.count, 2) // the server's queue has to stand at that song first
    }

    // MARK: The phone as the remote

    func testButtonsForADevice() {
        let h = holder(.device("pc"), playing: true, 1, 60), early = holder(.device("pc"), playing: true, 1, 1)
        XCTAssertEqual(P.remote(.pause, h, now: at(1)), [.send(.command("pause"))])
        XCTAssertEqual(P.remote(.next, h, now: at(1)), [.send(.command("next"))])
        // Back past the first seconds starts the song over, as the web's own button.
        XCTAssertEqual(P.remote(.back, h, now: at(1)), [.send(.play(on: "pc", songId: "b", positionSec: 0)), .askSoon])
        XCTAssertEqual(P.remote(.back, early, now: at(1)), [.send(.command("previous"))])
        XCTAssertEqual(P.remote(.seek(90), h, now: at(1)), [.send(.play(on: "pc", songId: "b", positionSec: 90)), .askSoon])
        // A paused device ignores a command: it is told to go on from there.
        let paused = holder(.device("pc"), playing: false, 1, 60)
        XCTAssertEqual(P.remote(.play, paused, now: at(9)), [.save(paused.report), .send(.play(on: "pc", songId: "b", positionSec: 60))])
        XCTAssertEqual([.pause, .next, .back, .seek(9)].flatMap { P.remote($0, paused, now: at(9)) }, [])
        XCTAssertEqual(P.remote(.pause, holder(.phone), now: at(1)), []) // the player's own buttons do that
    }

    func testButtonsForASpeaker() {
        let h = holder(.speaker("k"), playing: true, 1, 60)
        XCTAssertEqual(P.remote(.pause, h, now: at(1)), [.speaker("k", "pause", nil)])
        XCTAssertEqual(P.remote(.seek(90), h, now: at(1)), [.speaker("k", "seek", 90)])
        XCTAssertEqual(P.remote(.back, h, now: at(1)), [.speaker("k", "seek", 0)])
        guard case .playSpeaker("k", let r, at: 0)? = P.remote(.back, holder(.speaker("k"), playing: true, 1, 1), now: at(1)).first else { return XCTFail("no song before") }
        XCTAssertEqual(r.nextIds, ["a", "b", "c"])
        XCTAssertEqual(P.remote(.back, holder(.speaker("k"), playing: true, 0, 1), now: at(1)), [.speaker("k", "seek", 0)])
    }
}

// MARK: - The line, against a small server on this Mac that behaves like playback-websocket.ts

@available(macOS 12.0, *)
final class PlayTargetsLinkTests: XCTestCase {
    /// Answers heartbeats, but only listens `lookup` seconds after a connection opens: the real one
    /// looks up the session first, and what comes in before that is lost.
    private final class Server: @unchecked Sendable {
        let queue = DispatchQueue(label: "server")
        let listener: NWListener
        let lookup: Double
        var deafTo = 0 // the first connections that never answer
        private(set) var heard: [(connection: Int, type: String)] = []
        private final class Jar: @unchecked Sendable { var cookies: [String] = [] }
        private let jar = Jar()
        var cookies: [String] { queue.sync { jar.cookies } }
        private var connections: [NWConnection] = []
        var hangsUpWith: UInt16?

        init(lookup: Double = 0) throws {
            self.lookup = lookup
            let ws = NWProtocolWebSocket.Options()
            ws.setClientRequestHandler(queue) { [jar] _, headers in // before it goes into the parameters: they copy it
                jar.cookies += headers.filter { $0.name.lowercased() == "cookie" }.map(\.value)
                return NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
            }
            let p = NWParameters.tcp
            p.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
            p.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
            listener = try NWListener(using: p)
            listener.newConnectionHandler = { [weak self] c in self?.take(c) }
        }

        func start() async -> URL {
            await withCheckedContinuation { cont in
                listener.stateUpdateHandler = { [listener] s in if case .ready = s { cont.resume(returning: URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)/ws/playback")!) } }
                listener.start(queue: queue)
            }
        }

        private func take(_ c: NWConnection) {
            connections.append(c)
            let n = connections.count, since = Date()
            c.start(queue: queue)
            if let code = hangsUpWith {
                let meta = NWProtocolWebSocket.Metadata(opcode: .close)
                meta.closeCode = .privateCode(code)
                c.send(content: nil, contentContext: .init(identifier: "bye", metadata: [meta]), completion: .idempotent)
            }
            read(c, n, since)
        }

        private func read(_ c: NWConnection, _ n: Int, _ since: Date) {
            c.receiveMessage { [weak self] data, _, _, error in
                guard let self, error == nil else { return }
                if let data, Date().timeIntervalSince(since) >= self.lookup, n > self.deafTo,
                   let type = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["type"] as? String {
                    if type == "heartbeat" { self.say(#"{"type":"heartbeat_ack"}"#, on: c) } else { self.heard.append((n, type)) }
                }
                self.read(c, n, since)
            }
        }

        func say(_ text: String, on c: NWConnection? = nil) {
            let meta = NWProtocolWebSocket.Metadata(opcode: .text)
            (c ?? connections.last)?.send(content: Data(text.utf8), contentContext: .init(identifier: "say", metadata: [meta]), completion: .idempotent)
        }

        func breakAll() { queue.sync { connections.forEach { $0.cancel() } } }
        func seen() -> [(connection: Int, type: String)] { queue.sync { heard } }
        func stop() { listener.cancel(); breakAll() }
    }

    private final class Ears: @unchecked Sendable {
        private let lock = NSLock()
        private var all: [PlayTargets.Word] = []
        func hear(_ w: PlayTargets.Word) { lock.lock(); all.append(w); lock.unlock() }
        var words: [PlayTargets.Word] { lock.lock(); defer { lock.unlock() }; return all }
    }

    private func link(_ url: URL, _ ears: Ears, patience: Double = 1) -> PlayTargets.Link {
        PlayTargets.Link(patience: patience, request: {
            var r = URLRequest(url: url)
            r.setValue("better-auth.session_token=abc", forHTTPHeaderField: "Cookie")
            return r
        }, hear: { ears.hear($0) })
    }

    private func until(_ sec: Double = 8, _ what: String, _ test: () -> Bool) async {
        let end = Date().addingTimeInterval(sec)
        while !test() {
            guard Date() < end else { return XCTFail("never: \(what)") }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
    }

    func testNothingIsSaidBeforeTheServerListens() async throws {
        let server = try Server(lookup: 0.5), ears = Ears()
        defer { server.stop() }
        let link = link(await server.start(), ears)
        await link.open()
        await link.send(.stopOthers(except: "me"))
        await until(8, "the message arrives") { server.seen().count == 1 }
        XCTAssertEqual(server.seen().map(\.type), ["transfer"]) // once, though the first half second was lost
        XCTAssertEqual(server.cookies, ["better-auth.session_token=abc"])
        XCTAssertEqual(ears.words, [.askAgain])
        server.queue.sync { server.say(#"{"type":"state","payload":{"deviceId":"pc","isPlaying":false,"queue":[],"currentIndex":0,"currentPositionMs":62400}}"#) }
        await until(8, "a word from a device") { if case .report(let r)? = ears.words.last { return r.positionSec == 62.4 } else { return false } }
        await link.close()
    }

    /// Number 11: the connection broke, or is open and dead. What is said next still arrives.
    func testALineThatBrokeOrIsDead() async throws {
        let server = try Server(), ears = Ears()
        defer { server.stop() }
        let link = link(await server.start(), ears)
        await link.open()
        await link.send(.hello)
        await until(8, "hello") { server.seen().count == 1 }
        server.breakAll()
        await link.send(.command("pause"))
        await until(8, "pause, on a new connection") { server.seen().last?.type == "command" }
        // Now one that is open but says nothing any more.
        server.queue.sync { server.deafTo = server.heard.last!.connection }
        try await Task.sleep(nanoseconds: 2_100_000_000) // it has been quiet for two seconds
        await link.send(.command("next"))
        await until(8, "next, on yet another one") { server.seen().filter { $0.type == "command" }.count == 2 }
        XCTAssertEqual(server.seen().filter { $0.type == "command" }.count, 2) // each once
        XCTAssertEqual(ears.words.filter { $0 == .askAgain }.count, 3) // whoever plays is asked again each time
        await link.close()
    }

    func testNobodyThereIsSaidAndNothingComesLater() async throws {
        let server = try Server(), ears = Ears()
        let url = await server.start()
        defer { server.stop() }
        server.queue.sync { server.deafTo = 2 }
        let link = link(url, ears, patience: 0.6)
        await link.open()
        await link.send(.play(on: "pc", songId: "a", positionSec: 1))
        await until(8, "closed") { ears.words == [.closed("The server can't be reached.")] }
        await until(8, "the line comes back by itself") { ears.words.last == .askAgain }
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertTrue(server.seen().isEmpty) // the old message doesn't start a device now
        await link.close()
    }

    func testSignedOut() async throws {
        let server = try Server(lookup: 60), ears = Ears()
        server.hangsUpWith = 4001
        defer { server.stop() }
        let link = link(await server.start(), ears)
        await link.open()
        await link.send(.hello)
        await until(8, "signed out") { ears.words.first == .closed("Not signed in: open the AIDJ tab and sign in.") }
        await link.close()
    }
}
