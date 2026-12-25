import Foundation

/**
 * What becomes of the music when something else wants the sound: a call, Siri, an alarm, another
 * app, headphones that are pulled out, or the system's media server crashing (#628). Events in,
 * decisions out: it touches neither the player nor the audio session, and time comes in too, so
 * every rule has a test. AudioSessionMonitor listens to the phone for it.
 *
 *  - An interruption stops the sound, not the wish to hear it.
 *  - Afterwards the music goes on if that is still wanted and iOS says it may. iOS doesn't always
 *    say so for a short one: under 3 seconds, with the app in front and nothing else playing, it
 *    goes on too.
 *  - Otherwise that was it. The web page has to hear so, or it shows "playing" over silence.
 *  - Play ends an interruption that iOS never closed.
 *  - Headphones or Bluetooth gone: pause, don't go on over the speaker.
 */
public struct AudioSessionPolicy: Equatable {
    public enum Event: Equatable {
        /// Somebody pressed Play or picked a song: on a screen, the lock screen or the web page.
        case played
        /// Pause was pressed, or the music is over (the list ran out, the sleep timer).
        case paused
        /// iOS has silenced the app.
        case interruptionBegan
        /// `shouldResume` is iOS's word that the music may go on.
        case interruptionEnded(shouldResume: Bool, otherAudio: Bool, app: AppState)
        case routeChanged(Route)
        /// The media server crashed.
        case mediaServicesReset
    }

    /// UIApplication's, by the same names.
    public enum AppState: String { case active, inactive, background }

    /// Why the sound goes another way now. Only a device that went away matters.
    public enum Route { case deviceGone, deviceCame, other }

    /// What to do, in this order.
    public enum Decision: Equatable {
        /// An interruption begins. iOS has stopped the player already, or it was paused before: end a
        /// fade, let the timers rest, and show it. It may go on afterwards.
        case hold
        /// Pause, as if somebody had pressed it: the music isn't wanted any more.
        case pause
        /// Play on, with the session made active first, as for every play. The text is for the log.
        case resume(String)
        /// Every player there was is dead: build new ones, where the song was.
        case rebuild(thenPlay: Bool)
        /// Tell the web page that it is paused, as when Pause is pressed on the lock screen.
        case tellPage
    }

    /// The user wants to hear music: also during a call, since it goes on after it.
    public private(set) var wantsToPlay = false
    public private(set) var isInterrupted = false
    /// It's wanted and nothing is in the way: there should be sound.
    public var shouldPlay: Bool { wantsToPlay && !isInterrupted }

    /// An interruption shorter than this may go on without iOS's word.
    static let brief: TimeInterval = 3
    private var interruptedAt: Date?

    public init() {}

    /// How long it has been interrupted. For ever, when nobody said that it began.
    public func interrupted(until now: Date) -> TimeInterval {
        interruptedAt.map { now.timeIntervalSince($0) } ?? .infinity
    }

    public mutating func hear(_ event: Event, now: Date) -> [Decision] {
        switch event {
        case .played:
            wantsToPlay = true
            isInterrupted = false
        case .paused:
            wantsToPlay = false
        case .interruptionBegan:
            isInterrupted = true
            interruptedAt = now
            return [.hold]
        case .interruptionEnded(let shouldResume, let otherAudio, let app):
            let wasBrief = interrupted(until: now) < Self.brief && !otherAudio && app == .active
            isInterrupted = false
            interruptedAt = nil
            guard shouldResume || wasBrief else { return giveUp() }
            return wantsToPlay ? [.resume(shouldResume ? "interruption ended" : "brief interruption ended")] : []
        case .routeChanged(let route):
            return route == .deviceGone ? giveUp() : []
        case .mediaServicesReset:
            return [.rebuild(thenPlay: wantsToPlay)]
        }
        return []
    }

    /// No music any more, until somebody presses Play.
    private mutating func giveUp() -> [Decision] {
        guard wantsToPlay else { return [] }
        wantsToPlay = false
        return [.pause, .tellPage]
    }
}
