#if os(iOS)
import AVFoundation
import Foundation

/// The app's side of the phone's audio session (#628): sets it up, makes it active, listens to what
/// happens to it, and passes on what AudioSessionPolicy makes of that. Main thread only.
public final class AudioSessionMonitor {
    /// What to do about it.
    public var onDecision: (AudioSessionPolicy.Decision) -> Void = { _ in }
    /// `policy.wantsToPlay` has changed, whoever changed it.
    public var onWish: (_ wantsToPlay: Bool) -> Void = { _ in }
    /// UIApplication's state, which this package can't ask for.
    public var appState: () -> AudioSessionPolicy.AppState = { .background }
    public var log: (String) -> Void = { _ in }

    public private(set) var policy = AudioSessionPolicy()
    private let session = AVAudioSession.sharedInstance()
    private var watches: [NSObjectProtocol] = []

    public init() {}

    deinit { watches.forEach(NotificationCenter.default.removeObserver) }

    /// Once, as the app starts. Without the category a song stops when the phone is locked.
    public func start() {
        guard watches.isEmpty else { return }
        try? setCategory()
        watch(AVAudioSession.interruptionNotification) { $0.interruption($1) }
        watch(AVAudioSession.routeChangeNotification) { $0.routeChange($1) }
        watch(AVAudioSession.mediaServicesWereResetNotification) { me, _ in me.wereReset() }
    }

    /// Sets the session up, for whoever has to know when that fails. Not active yet: that would stop what another
    /// app plays.
    public func open() throws {
        try setCategory()
    }

    /// Before every sound: cheap when it is active already. What other apps play stops then.
    public func activate(_ why: String) {
        do {
            try session.setActive(true)
        } catch {
            log("setActive(true) failed (\(why)): \(error.localizedDescription)")
        }
    }

    /// Something happened. The app says so for `played` and `paused`, the phone for the rest.
    public func hear(_ event: AudioSessionPolicy.Event) {
        let wanted = policy.wantsToPlay
        let decisions = policy.hear(event, now: Date())
        if policy.wantsToPlay != wanted { onWish(policy.wantsToPlay) }
        decisions.forEach(onDecision)
    }

    private func setCategory() throws {
        try session.setCategory(.playback, mode: .default, options: [])
    }

    // MARK: - What the phone says

    /// The phone says it on any thread.
    private func watch(_ name: Notification.Name, _ handle: @escaping (AudioSessionMonitor, Notification) -> Void) {
        watches.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
            DispatchQueue.main.async { if let self { handle(self, note) } }
        })
    }

    private func interruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        let app = appState(), otherAudio = session.isOtherAudioPlaying
        switch type {
        case .began:
            // Reason 1 (before iOS 16) is an old one: the session was taken while the app slept. It
            // counts all the same, until the next play makes the session active.
            var reason: UInt?
            if #available(iOS 14.5, *) { reason = note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt }
            log("interruption began (reason=\(reason.map(String.init) ?? "-") otherAudio=\(otherAudio) app=\(app.rawValue))")
            hear(.interruptionBegan)
        case .ended:
            let options = AVAudioSession.InterruptionOptions(rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
            let shouldResume = options.contains(.shouldResume)
            log(String(format: "interruption ended shouldResume=%@ lasted=%.1fs otherAudio=%@ app=%@ wantsToPlay=%@", "\(shouldResume)",
                       policy.interrupted(until: Date()), "\(otherAudio)", app.rawValue, "\(policy.wantsToPlay)"))
            hear(.interruptionEnded(shouldResume: shouldResume, otherAudio: otherAudio, app: app))
        @unknown default:
            break
        }
    }

    private func routeChange(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt else { return }
        switch AVAudioSession.RouteChangeReason(rawValue: raw) {
        case .oldDeviceUnavailable:
            log("route: old device unavailable → pause")
            hear(.routeChanged(.deviceGone))
        case .newDeviceAvailable:
            log("route: new device available")
            hear(.routeChanged(.deviceCame))
        default:
            hear(.routeChanged(.other))
        }
    }

    private func wereReset() {
        log("media services were reset → reconfiguring session + rebuilding item")
        try? setCategory()
        if policy.wantsToPlay { activate("media services reset") }
        hear(.mediaServicesReset)
    }
}
#endif
