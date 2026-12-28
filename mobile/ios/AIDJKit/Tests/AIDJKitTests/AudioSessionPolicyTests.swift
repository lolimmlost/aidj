import XCTest
@testable import AIDJKit

final class AudioSessionPolicyTests: XCTestCase {
    private typealias Policy = AudioSessionPolicy
    private let start = Date(timeIntervalSince1970: 1_800_000_000)
    private func at(_ seconds: Double) -> Date { start.addingTimeInterval(seconds) }

    private func playing() -> Policy {
        var p = Policy()
        XCTAssertEqual(p.hear(.played, now: at(-60)), [])
        return p
    }

    private func ended(_ shouldResume: Bool, otherAudio: Bool = false, app: Policy.AppState = .active) -> Policy.Event {
        .interruptionEnded(shouldResume: shouldResume, otherAudio: otherAudio, app: app)
    }

    // MARK: - Calls, Siri, alarms, other apps

    func testACallPausesAndTheMusicGoesOnAfterIt() {
        var p = playing()
        XCTAssertEqual(p.hear(.interruptionBegan, now: at(0)), [.hold])
        XCTAssertTrue(p.wantsToPlay, "a call is not the user's wish")
        XCTAssertTrue(p.isInterrupted)
        XCTAssertFalse(p.shouldPlay)
        // Ten minutes, on a locked phone, with another app playing: iOS says it may, and that is enough.
        XCTAssertEqual(p.hear(ended(true, otherAudio: true, app: .background), now: at(600)), [.resume("interruption ended")])
        XCTAssertTrue(p.shouldPlay)
    }

    /// iOS doesn't always say so for a short one.
    func testAShortOneGoesOnWithoutIOSsWord() {
        for (lasted, otherAudio, app, goesOn) in [
            (0.5, false, Policy.AppState.active, true),
            (2.99, false, .active, true),
            (3.0, false, .active, false),
            (2.99, true, .active, false),
            (2.99, false, .inactive, false),
            (2.99, false, .background, false),
        ] {
            var p = playing()
            _ = p.hear(.interruptionBegan, now: at(0))
            XCTAssertEqual(p.hear(ended(false, otherAudio: otherAudio, app: app), now: at(lasted)),
                           goesOn ? [.resume("brief interruption ended")] : [.pause, .tellPage], "\(lasted) s, other audio \(otherAudio), \(app)")
            XCTAssertEqual(p.shouldPlay, goesOn)
            XCTAssertFalse(p.isInterrupted)
        }
    }

    func testWithoutIOSsWordItStaysPausedAndThePageHearsIt() {
        var p = playing()
        _ = p.hear(.interruptionBegan, now: at(0))
        XCTAssertEqual(p.hear(ended(false), now: at(60)), [.pause, .tellPage])
        XCTAssertFalse(p.wantsToPlay)
        XCTAssertEqual(p.hear(ended(true), now: at(61)), [], "it doesn't start by itself later")
    }

    func testMusicThatWasPausedStaysPaused() {
        var before = Policy()
        XCTAssertEqual(before.hear(.interruptionBegan, now: at(0)), [.hold], "not paused once more: the place it is at isn't a new one")
        XCTAssertEqual(before.hear(ended(true), now: at(1)), [])

        var meanwhile = playing()
        _ = meanwhile.hear(.interruptionBegan, now: at(0))
        XCTAssertEqual(meanwhile.hear(.paused, now: at(1)), [])
        XCTAssertEqual(meanwhile.hear(ended(true), now: at(2)), [])
        XCTAssertEqual(meanwhile.hear(ended(false), now: at(2)), [])
        XCTAssertFalse(meanwhile.isInterrupted)
    }

    /// Another app that goes on playing: iOS never says that it ended.
    func testPlayEndsAnInterruptionThatWasNeverClosed() {
        var p = playing()
        _ = p.hear(.interruptionBegan, now: at(0))
        _ = p.hear(.paused, now: at(1))
        XCTAssertEqual(p.hear(.played, now: at(300)), [])
        XCTAssertFalse(p.isInterrupted)
        XCTAssertTrue(p.shouldPlay)
    }

    /// Play was pressed during a call. The call is what counts, from its beginning: without iOS's word
    /// the music stops. (On main too. Whether iOS ever says it while music plays isn't known.)
    func testTheEndStillCountsAfterPlayWasPressedMeanwhile() {
        var p = playing()
        _ = p.hear(.interruptionBegan, now: at(0))
        _ = p.hear(.played, now: at(10))
        var other = p
        XCTAssertEqual(p.hear(ended(true), now: at(20)), [.resume("interruption ended")])
        XCTAssertEqual(other.hear(ended(false), now: at(20)), [.pause, .tellPage])
    }

    func testAnEndWithoutABeginningIsNoShortOne() {
        var p = playing()
        XCTAssertEqual(p.interrupted(until: at(0)), .infinity)
        XCTAssertEqual(p.hear(ended(false), now: at(0)), [.pause, .tellPage])
        p = playing()
        XCTAssertEqual(p.hear(ended(true), now: at(0)), [.resume("interruption ended")])
    }

    func testTheLengthCountsFromTheLastBeginning() {
        var p = playing()
        _ = p.hear(.interruptionBegan, now: at(0))
        _ = p.hear(.interruptionBegan, now: at(10))
        XCTAssertEqual(p.interrupted(until: at(12)), 2)
        XCTAssertEqual(p.hear(ended(false), now: at(12)), [.resume("brief interruption ended")])
    }

    // MARK: - Headphones, the media server

    func testHeadphonesPulledOutPauseIt() {
        var p = playing()
        XCTAssertEqual(p.hear(.routeChanged(.deviceCame), now: at(0)), [])
        XCTAssertEqual(p.hear(.routeChanged(.other), now: at(0)), [])
        XCTAssertTrue(p.shouldPlay)
        XCTAssertEqual(p.hear(.routeChanged(.deviceGone), now: at(1)), [.pause, .tellPage])
        XCTAssertFalse(p.wantsToPlay)
        XCTAssertEqual(p.hear(.routeChanged(.deviceGone), now: at(2)), [], "paused already")
        XCTAssertEqual(p.hear(.routeChanged(.deviceCame), now: at(3)), [], "plugging them in doesn't start it")
    }

    func testHeadphonesPulledOutDuringACallAreNotForgotten() {
        var p = playing()
        _ = p.hear(.interruptionBegan, now: at(0))
        XCTAssertEqual(p.hear(.routeChanged(.deviceGone), now: at(5)), [.pause, .tellPage])
        XCTAssertEqual(p.hear(ended(true), now: at(60)), [], "it would go on over the speaker")
    }

    func testAMediaServerResetBuildsNewPlayers() {
        var p = Policy()
        XCTAssertEqual(p.hear(.mediaServicesReset, now: at(0)), [.rebuild(thenPlay: false)])
        p = playing()
        XCTAssertEqual(p.hear(.mediaServicesReset, now: at(0)), [.rebuild(thenPlay: true)])
        XCTAssertTrue(p.shouldPlay)
        _ = p.hear(.interruptionBegan, now: at(1))
        XCTAssertEqual(p.hear(.mediaServicesReset, now: at(2)), [.rebuild(thenPlay: true)], "as on main")
        XCTAssertTrue(p.isInterrupted)
    }

    // MARK: - Against the plugin's own code

    /// What NativeAudioPlugin.swift does (78bb24d): onInterruption, onRouteChange and
    /// onMediaServicesReset, and the lines of userPlay, userPause and nativePlay about the same
    /// variables, line by line. Instead of a player there is a list of what was done to it.
    private struct Plugin {
        var wantsToPlay = false
        var isInterrupted = false
        var interruptedAt: Date?
        let briefInterruptionSec: TimeInterval = 3
        var did: [String] = []

        mutating func userPlay(_ why: String) {
            wantsToPlay = true
            isInterrupted = false
            did.append("play: \(why)")
        }

        mutating func userPause() {
            wantsToPlay = false
            did.append("pause")
        }

        mutating func onInterruption(began now: Date) {
            isInterrupted = true
            interruptedAt = now
            did.append("hold") // the fade, the timers, pausedAt, the lock screen, the state for the page
        }

        mutating func onInterruption(ended now: Date, shouldResume: Bool, otherAudio: Bool, isActive: Bool) {
            let lasted = interruptedAt.map { now.timeIntervalSince($0) } ?? .infinity
            let brief = lasted < briefInterruptionSec && !otherAudio
                && isActive
            isInterrupted = false
            interruptedAt = nil
            if wantsToPlay && (shouldResume || brief) {
                userPlay(shouldResume ? "interruption ended" : "brief interruption ended")
            } else if wantsToPlay {
                wantsToPlay = false
                did.append("pause")
                did.append("emitRemote pause")
            }
        }

        mutating func onRouteChange(oldDeviceUnavailable: Bool) {
            guard oldDeviceUnavailable else { return }
            if wantsToPlay {
                userPause()
                did.append("emitRemote pause")
            }
        }

        mutating func onMediaServicesReset() {
            did.append("rebuild")
            if wantsToPlay { did.append("play") }
        }
    }

    func testRandomEventsGoAsInThePlugin() {
        var random = SplitMix(seed: 628)
        var kinds: [String: Int] = [:]
        for round in 0..<3000 {
            var policy = Policy(), plugin = Plugin(), now = start, story: [String] = []
            for _ in 0..<25 {
                // Often right at the limit of a short one.
                now += [0, 0.4, 1, 2.9, 3, 3.1, 8, 400].randomElement(using: &random)!
                let event: Policy.Event
                switch Int.random(in: 0..<10, using: &random) {
                case 0, 1: event = .played
                case 2: event = .paused
                case 3, 4: event = .interruptionBegan
                case 5, 6, 7:
                    event = ended(.random(using: &random), otherAudio: Int.random(in: 0..<4, using: &random) == 0, app: [.active, .active, .inactive, .background].randomElement(using: &random)!)
                case 8: event = .routeChanged([.deviceGone, .deviceCame, .other].randomElement(using: &random)!)
                default: event = .mediaServicesReset
                }
                story.append("\(now.timeIntervalSince(start)) \(event)")
                plugin.did = []
                var did: [String] = []
                switch event {
                case .played: plugin.userPlay("pressed"); did.append("play: pressed") // the app plays, not the policy
                case .paused: plugin.userPause(); did.append("pause")
                case .interruptionBegan: plugin.onInterruption(began: now)
                case .interruptionEnded(let shouldResume, let otherAudio, let app):
                    plugin.onInterruption(ended: now, shouldResume: shouldResume, otherAudio: otherAudio, isActive: app == .active)
                case .routeChanged(let route): plugin.onRouteChange(oldDeviceUnavailable: route == .deviceGone)
                case .mediaServicesReset: plugin.onMediaServicesReset()
                }
                for decision in policy.hear(event, now: now) {
                    switch decision {
                    case .hold: did.append("hold")
                    case .pause: did.append("pause")
                    case .resume(let why): did.append("play: \(why)")
                    case .rebuild(let thenPlay): did += thenPlay ? ["rebuild", "play"] : ["rebuild"]
                    case .tellPage: did.append("emitRemote pause")
                    }
                    kinds["\(decision)", default: 0] += 1
                }
                XCTAssertEqual(did, plugin.did, "round \(round): \(story)")
                XCTAssertEqual(policy.wantsToPlay, plugin.wantsToPlay, "round \(round): \(story)")
                XCTAssertEqual(policy.isInterrupted, plugin.isInterrupted, "round \(round): \(story)")
                guard did == plugin.did else { return }
            }
        }
        XCTAssertEqual(kinds.count, 7, "each kind of decision came up: \(kinds)")
        XCTAssertGreaterThan(kinds.values.min() ?? 0, 50, "\(kinds)")
    }

    /// The same "random" numbers each time, so a failure can be found again.
    struct SplitMix: RandomNumberGenerator {
        private var state: UInt64
        init(seed: UInt64) { state = seed }
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }
}
