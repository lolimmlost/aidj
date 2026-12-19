import Foundation
import UIKit
import Capacitor
import AVFoundation
import MediaPlayer
import Network

/**
 * NativeAudioPlugin — rev 4 (native queue auto-advance + fixes from Sentry logs).
 *
 * The native half of src/lib/mobile/native-audio.ts. Owns real sample playback
 * with AVAudioSession(.playback) so audio keeps running when the screen locks /
 * the app backgrounds (#165, #166). Two AVPlayers (deckA/deckB) give the
 * dual-deck crossfade natively. The web app stays the source of truth for the
 * queue; native emits position/ended/interruption/remote-command events back.
 *
 * Rev 2 design (ideas from studying Amperfy and react-native-queue-player,
 * no code taken from either):
 *  - One transport intent (`wantsToPlay`) that only play/pause/interruption
 *    change. Reported state is DERIVED from AVPlayer.timeControlStatus, so the
 *    UI can tell "asked to play" from "actually audible" (buffering/stalled).
 *  - Resume decides up front: continue in place, or rebuild the AVPlayerItem
 *    at the saved position when the item failed or the pause was long enough
 *    that the HTTP connection is likely dead.
 *  - Stall/failure recovery with a per-track retry budget + backoff, gated on
 *    intent and interruption, re-armed when the network comes back.
 *  - Interruptions follow Apple's contract: resume only on .shouldResume and
 *    only if the user still wanted playback; reactivate the session first.
 *  - Headphones/BT unplugged pauses. Media-services reset rebuilds.
 *  - Now Playing carries elapsed time + rate + playbackState on every
 *    transport change, so the lock screen shows the right button/scrubber.
 *  - Pause during a crossfade finishes the fade (promotes the incoming deck)
 *    instead of letting the fade timer keep running against paused players.
 *
 * Rev 4 (from the first Sentry logs of a real session):
 *  - an interruption that ends without .shouldResume now tells JS it paused
 *    (the UI showed "playing" over silence); a brief one (< 3 s, app in the
 *    foreground, no other audio playing) resumes instead;
 *  - one failing item is handled once (AVPlayer re-posts the same failure);
 *  - a track that still fails after the retry budget (or fails for good) is
 *    skipped natively to the next queued track (trackChanged reason "error"),
 *    so a bad file can't stop a locked session;
 *  - diagnostics carry the song id and AVPlayer's HTTP error log;
 *  - -1008 "resource unavailable" (the server answered with an error, e.g. a
 *    song Navidrome can't find) is not retried: the track is skipped.
 *
 * Rev 3: native owns track transitions. iOS suspends the WKWebView's JS while
 * the phone is locked, so a JS-driven crossfade never fires there. The web app
 * pushes the next few tracks with setQueue({tracks, currentSongId, crossfadeSec,
 * repeatMode}); native crossfades (or, at the end, cuts) into them by itself
 * and emits `trackChanged` so the web store/scrobbles/history catch up when
 * JS next runs. Repeat-one restarts natively. `trackEnded` now only fires when
 * the queue ran out.
 */
@objc(NativeAudioPlugin)
public class NativeAudioPlugin: CAPPlugin {

    // MARK: Tunables (overridable via prepare({...}))

    /// Paused at least this long → rebuild the item on resume instead of trusting the old connection.
    private var reloadAfterPauseSec: TimeInterval = 30
    /// After a play request, still not audible after this long → treat as stuck and rebuild.
    private var stuckTimeoutSec: TimeInterval = 8
    /// Automatic rebuild attempts per track (reset by a user play / new track).
    private var retryBudget = 3

    // MARK: Players

    private let deckA = AVPlayer()
    private let deckB = AVPlayer()
    private var activeDeck: AVPlayer
    private var inactiveDeck: AVPlayer

    // MARK: Transport state (main thread only)

    private var currentSongId: String?
    private var currentMeta: (title: String, artist: String, album: String?, durationSec: Double?) = ("", "", nil, nil)
    /// The user's intent. Only play/resume/pause/interruption-ended-without-resume change it.
    private var wantsToPlay = false
    private var isInterrupted = false
    private var interruptedAt: Date?
    /// Items whose failure was already handled (AVPlayer can post one failure many times).
    private var failedItems = Set<ObjectIdentifier>()
    /// Interruptions shorter than this, in the foreground with no other audio, resume anyway.
    private let briefInterruptionSec: TimeInterval = 3
    /// The active item played to its end and nothing replaced it yet.
    private var reachedEnd = false
    private var pausedAt: Date?
    private var retriesLeft = 3
    private var isRecovering = false
    private var lastPlayingPosition: Double = 0

    private var positionTimer: Timer?
    private var stuckTimer: Timer?
    private var retryWork: DispatchWorkItem?

    private var fade: (timer: Timer, finish: () -> Void)?

    private var setUpDone = false
    private var endObservers: [ObjectIdentifier: NSObjectProtocol] = [:]
    private var kvo: [NSKeyValueObservation] = []
    private var itemStatusKVO: [ObjectIdentifier: NSKeyValueObservation] = [:]
    private let pathMonitor = NWPathMonitor()
    private var networkUp = true
    private var lastEmittedState: String?

    // MARK: Native queue (rev 3)

    private struct Track {
        let id: String
        let url: URL
        let title: String
        let artist: String
        let album: String?
        let durationSec: Double?
    }
    /// Tracks after the current one, in play order.
    private var upcoming: [Track] = []
    private var crossfadeSec: Double = 0
    private var repeatOne = false
    /// Song id whose automatic transition already started (once per song).
    private var autoAdvancedFrom: String?

    public override init() {
        activeDeck = deckA
        inactiveDeck = deckB
        super.init()
    }

    deinit {
        pathMonitor.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    // MARK: - Session

    @objc func prepare(_ call: CAPPluginCall) {
        if let v = call.getDouble("reloadAfterPauseSec"), v >= 0 { reloadAfterPauseSec = v }
        if let v = call.getDouble("stuckTimeoutSec"), v >= 2 { stuckTimeoutSec = v }
        if let v = call.getInt("retryBudget"), v >= 0 { retryBudget = min(v, 10) }
        DispatchQueue.main.async {
            do {
                try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
                try AVAudioSession.sharedInstance().setActive(true)
            } catch {
                return call.reject("AVAudioSession setup failed: \(error.localizedDescription)")
            }
            self.setUpOnce()
            call.resolve()
        }
    }

    private func setUpOnce() {
        guard !setUpDone else { return }
        setUpDone = true
        registerRemoteCommands()

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onInterruption(_:)),
                       name: AVAudioSession.interruptionNotification, object: nil)
        nc.addObserver(self, selector: #selector(onRouteChange(_:)),
                       name: AVAudioSession.routeChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(onMediaServicesReset(_:)),
                       name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        nc.addObserver(self, selector: #selector(onItemStalled(_:)),
                       name: .AVPlayerItemPlaybackStalled, object: nil)
        nc.addObserver(self, selector: #selector(onItemFailedToEnd(_:)),
                       name: .AVPlayerItemFailedToPlayToEndTime, object: nil)

        for deck in [deckA, deckB] {
            kvo.append(deck.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
                DispatchQueue.main.async { self?.onTimeControlStatus(player) }
            })
        }

        pathMonitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async { self?.onPath(path.status == .satisfied) }
        }
        pathMonitor.start(queue: DispatchQueue.global(qos: .utility))
    }

    /// Every playback entry point calls this; cheap and idempotent from our side.
    private func activateSession(_ why: String) {
        do {
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            diag("setActive(true) failed (\(why)): \(error.localizedDescription)")
        }
    }

    // MARK: - Transport API

    @objc func play(_ call: CAPPluginCall) {
        guard let url = call.getString("url").flatMap(URL.init(string:)) else {
            return call.reject("missing/invalid url")
        }
        let id = call.getString("id")
        let meta = (call.getString("title") ?? "", call.getString("artist") ?? "",
                    call.getString("album"), call.getDouble("durationSec"))
        DispatchQueue.main.async {
            self.cancelFade(promoteIncoming: false)
            self.inactiveDeck.pause()
            self.inactiveDeck.replaceCurrentItem(with: nil)
            self.currentSongId = id
            self.currentMeta = meta
            self.retriesLeft = self.retryBudget
            self.lastPlayingPosition = 0
            self.autoAdvancedFrom = nil
            self.load(url: url, on: self.activeDeck, songId: id, at: nil)
            self.activeDeck.volume = 1.0
            self.userPlay("play()")
            call.resolve()
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.userPause("pause()"); call.resolve() }
    }

    @objc func resume(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.userPlay("resume()"); call.resolve() }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let sec = max(0, call.getDouble("positionSec") ?? 0)
        DispatchQueue.main.async { self.seek(to: sec); call.resolve() }
    }

    @objc func setQueue(_ call: CAPPluginCall) {
        let raw = call.getArray("tracks", JSObject.self) ?? []
        let tracks: [Track] = raw.compactMap { o in
            guard let id = o["id"] as? String,
                  let url = (o["url"] as? String).flatMap(URL.init(string:)) else { return nil }
            return Track(id: id, url: url, title: o["title"] as? String ?? "", artist: o["artist"] as? String ?? "",
                         album: o["album"] as? String, durationSec: o["durationSec"] as? Double)
        }
        let forSong = call.getString("currentSongId")
        let xfade = max(0, call.getDouble("crossfadeSec") ?? 0)
        let repeatMode = call.getString("repeatMode") ?? "off"
        DispatchQueue.main.async {
            self.crossfadeSec = xfade
            self.repeatOne = repeatMode == "one"
            if let forSong, forSong != self.currentSongId, let mine = self.currentSongId {
                // Sent before JS heard about a native transition: drop what native already played.
                if let i = tracks.firstIndex(where: { $0.id == mine }) {
                    self.upcoming = Array(tracks[(i + 1)...])
                } else {
                    self.diag("setQueue for \(forSong) while playing \(mine): kept previous queue")
                    return call.resolve()
                }
            } else {
                self.upcoming = tracks
            }
            call.resolve()
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.stateDict()) }
    }

    // MARK: - Transport core

    /// The one way playback starts: user play/resume, lock-screen play/toggle,
    /// and (via `resumeAfterInterruption`) a system resume.
    private func userPlay(_ why: String) {
        wantsToPlay = true
        isInterrupted = false   // an explicit play ends an interruption the system never closed
        retryWork?.cancel()
        activateSession(why)

        let item = activeDeck.currentItem
        let pausedFor = pausedAt.map { Date().timeIntervalSince($0) } ?? 0
        pausedAt = nil
        if reachedEnd {
            diag("\(why): at end of track, restarting it")
            reachedEnd = false
            activeDeck.seek(to: .zero)
        } else if item == nil {
            diag("\(why): nothing loaded")
        } else if item?.status == .failed {
            diag("\(why): item had failed (\(item?.error?.localizedDescription ?? "?")), rebuilding")
            retriesLeft = retryBudget
            rebuildActiveItem(reason: "\(why) after failure")
        } else if pausedFor >= reloadAfterPauseSec, reloadAfterPauseSec > 0 {
            diag(String(format: "%@ after %.0fs pause, rebuilding stream at %.1fs", why, pausedFor, currentPosition()))
            rebuildActiveItem(reason: "\(why) after long pause")
        }
        activeDeck.play()
        armStuckTimer()
        startPositionTimer()
        refreshNowPlaying()
        emitStateIfChanged(force: true)
    }

    private func userPause(_ why: String) {
        wantsToPlay = false
        retryWork?.cancel()
        stuckTimer?.invalidate()
        isRecovering = false
        cancelFade(promoteIncoming: true)
        activeDeck.pause()
        pausedAt = Date()
        refreshNowPlaying()
        emitStateIfChanged(force: true)
    }

    private func seek(to sec: Double) {
        let target = CMTime(seconds: sec, preferredTimescale: 1000)
        activeDeck.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            DispatchQueue.main.async { self?.refreshNowPlaying() }
        }
    }

    private func load(url: URL, on deck: AVPlayer, songId: String?, at position: Double?) {
        let item = AVPlayerItem(url: url)
        // A new item can reuse a freed one's address: forget any failure recorded under it.
        if failedItems.count > 64 { failedItems.removeAll() }
        failedItems.remove(ObjectIdentifier(item))
        deck.replaceCurrentItem(with: item)
        if deck === activeDeck { reachedEnd = false }
        observe(item: item, on: deck, songId: songId)
        if let position, position > 0.5 {
            // Seek after the item is ready; an immediate seek right after
            // replaceCurrentItem is known to wedge some streaming items.
            pendingSeek[ObjectIdentifier(item)] = position
        }
    }

    private var pendingSeek: [ObjectIdentifier: Double] = [:]

    private func observe(item: AVPlayerItem, on deck: AVPlayer, songId: String?) {
        let key = ObjectIdentifier(deck)
        if let old = endObservers[key] { NotificationCenter.default.removeObserver(old) }
        endObservers[key] = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            guard let self, deck === self.activeDeck else { return }
            self.stuckTimer?.invalidate()
            self.retryWork?.cancel()
            if self.handleEndNatively(songId: songId) { return }
            self.reachedEnd = true
            self.notifyListeners("trackEnded", data: ["songId": songId ?? ""])
            self.emitStateIfChanged(force: true)
        }
        itemStatusKVO[key]?.invalidate()
        itemStatusKVO[key] = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            DispatchQueue.main.async { self?.onItemStatus(item, deck: deck) }
        }
    }

    private func onItemStatus(_ item: AVPlayerItem, deck: AVPlayer) {
        switch item.status {
        case .readyToPlay:
            if let pos = pendingSeek.removeValue(forKey: ObjectIdentifier(item)) {
                deck.seek(to: CMTime(seconds: pos, preferredTimescale: 1000),
                          toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                    DispatchQueue.main.async { self?.refreshNowPlaying() }
                }
            }
            if deck === activeDeck { refreshNowPlaying() }
        case .failed:
            guard deck === activeDeck, item === activeDeck.currentItem,
                  failedItems.insert(ObjectIdentifier(item)).inserted else { return }
            let err = item.error as NSError?
            diag("item failed: \(err?.domain ?? "?") \(err?.code ?? 0) \(err?.localizedDescription ?? "")\(Self.errorLogSummary(item))")
            scheduleRecovery(reason: "item failed", transient: Self.isTransient(err))
        default:
            break
        }
    }

    // MARK: - Recovery

    /// Rebuild the active item from the same URL at the current position.
    private func rebuildActiveItem(reason: String) {
        guard let asset = activeDeck.currentItem?.asset as? AVURLAsset else { return }
        let pos = currentPosition() > 0 ? currentPosition() : lastPlayingPosition
        load(url: asset.url, on: activeDeck, songId: currentSongId, at: pos)
        activeDeck.volume = 1.0
        notifyListeners("recovery", data: ["reason": reason, "positionSec": pos, "retriesLeft": retriesLeft])
    }

    private func armStuckTimer() {
        stuckTimer?.invalidate()
        stuckTimer = Timer.scheduledTimer(withTimeInterval: stuckTimeoutSec, repeats: false) { [weak self] _ in
            guard let self, self.wantsToPlay, !self.isInterrupted, !self.reachedEnd,
                  self.activeDeck.timeControlStatus != .playing else { return }
            let why = self.activeDeck.reasonForWaitingToPlay?.rawValue ?? "none"
            self.diag("not audible \(Int(self.stuckTimeoutSec))s after play (status=\(self.statusName()), waiting=\(why))")
            self.scheduleRecovery(reason: "stuck after play", transient: true)
        }
    }

    private func scheduleRecovery(reason: String, transient: Bool) {
        guard wantsToPlay, !isInterrupted, !reachedEnd else {
            diag("recovery skipped (\(reason)): wantsToPlay=\(wantsToPlay) interrupted=\(isInterrupted)")
            return
        }
        guard transient else {
            if skipFailedTrack(why: "\(reason), non-transient") { return }
            diag("recovery skipped (\(reason)): non-transient error")
            emitStateIfChanged(force: true)
            return
        }
        guard retriesLeft > 0 else {
            if networkUp, skipFailedTrack(why: "\(reason), retries spent") { return }
            diag("recovery skipped (\(reason)): retry budget spent; will retry when network returns or on play")
            emitStateIfChanged(force: true)
            return
        }
        guard networkUp else {
            diag("recovery deferred (\(reason)): network down")
            return
        }
        retriesLeft -= 1
        let attempt = retryBudget - retriesLeft
        let backoff = min(0.5 * pow(2.0, Double(attempt - 1)), 5.0)
        retryWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.wantsToPlay, !self.isInterrupted else { return }
            self.diag("recovery attempt \(attempt)/\(self.retryBudget): \(reason)")
            self.activateSession("recovery")
            self.rebuildActiveItem(reason: reason)
            self.activeDeck.play()
            self.armStuckTimer()
        }
        retryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + backoff, execute: work)
    }

    @objc private func onItemStalled(_ n: Notification) {
        DispatchQueue.main.async {
            guard let item = n.object as? AVPlayerItem, item === self.activeDeck.currentItem else { return }
            self.diag("playback stalled at \(String(format: "%.1f", self.currentPosition()))s")
            // AVPlayer (automaticallyWaitsToMinimizeStalling = true) resumes on its
            // own once the buffer refills; the stuck timer catches it if it never does.
            if self.wantsToPlay { self.armStuckTimer() }
            self.refreshNowPlaying()
        }
    }

    @objc private func onItemFailedToEnd(_ n: Notification) {
        DispatchQueue.main.async {
            guard let item = n.object as? AVPlayerItem, item === self.activeDeck.currentItem,
                  self.failedItems.insert(ObjectIdentifier(item)).inserted else { return }
            let err = n.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
            self.diag("failed to play to end: \(err?.domain ?? "?") \(err?.code ?? 0) \(err?.localizedDescription ?? "")\(Self.errorLogSummary(item))")
            self.scheduleRecovery(reason: "failed to play to end", transient: Self.isTransient(err))
        }
    }

    private func onPath(_ up: Bool) {
        let wasUp = networkUp
        networkUp = up
        diag("network \(up ? "up" : "down")")
        // Only the down → up edge is a recovery moment.
        guard up, !wasUp, wantsToPlay, !isInterrupted else { return }
        let item = activeDeck.currentItem
        if item?.status == .failed || activeDeck.timeControlStatus != .playing {
            if retriesLeft == 0 { retriesLeft = 1 }   // refund one attempt for this track only
            scheduleRecovery(reason: "network restored", transient: true)
        }
    }

    /// URL-loading / connection errors are worth retrying; format/HTTP/auth are not.
    private static func isTransient(_ err: NSError?) -> Bool {
        guard let err else { return true }
        let underlying = err.userInfo[NSUnderlyingErrorKey] as? NSError
        for e in [err, underlying].compactMap({ $0 }) {
            if e.domain == NSURLErrorDomain {
                switch e.code {
                case NSURLErrorTimedOut, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet,
                     NSURLErrorCannotConnectToHost, NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed,
                     NSURLErrorDataNotAllowed, NSURLErrorInternationalRoamingOff,
                     NSURLErrorCallIsActive, NSURLErrorBackgroundSessionWasDisconnected:
                    return true
                default:
                    return false
                }
            }
        }
        if err.domain == AVFoundationErrorDomain {
            switch err.code {
            case AVError.Code.fileFormatNotRecognized.rawValue, AVError.Code.decoderNotFound.rawValue,
                 AVError.Code.contentIsUnavailable.rawValue, AVError.Code.contentIsNotAuthorized.rawValue:
                return false
            default:
                return true
            }
        }
        return true
    }

    // MARK: - Crossfade (dual-deck, native)

    @objc func crossfadeTo(_ call: CAPPluginCall) {
        let track = call.getObject("track")
        guard let url = call.getString("track.url").flatMap(URL.init(string:))
            ?? (track?["url"] as? String).flatMap(URL.init(string:)) else {
            return call.reject("missing track.url")
        }
        let durationMs = max(call.getDouble("durationMs") ?? 1000, 1)
        let nextId = track?["id"] as? String
        let meta = (track?["title"] as? String ?? "", track?["artist"] as? String ?? "",
                    track?["album"] as? String, track?["durationSec"] as? Double)

        DispatchQueue.main.async {
            self.startCrossfade(url: url, id: nextId, meta: meta, durationMs: durationMs)
            call.resolve()
        }
    }

    private func startCrossfade(url: URL, id nextId: String?,
                                meta: (title: String, artist: String, album: String?, durationSec: Double?),
                                durationMs: Double) {
        do {
            self.cancelFade(promoteIncoming: true)
            let incoming = self.inactiveDeck
            let outgoing = self.activeDeck
            self.load(url: url, on: incoming, songId: nextId, at: nil)
            incoming.volume = 0.0
            if self.wantsToPlay { incoming.play() }

            // Promote immediately: the incoming deck is the one the user is now
            // listening to, so position/Now Playing/recovery follow it.
            self.activeDeck = incoming
            self.inactiveDeck = outgoing
            self.reachedEnd = false
            self.currentSongId = nextId
            self.currentMeta = meta
            self.retriesLeft = self.retryBudget
            self.lastPlayingPosition = 0
            self.refreshNowPlaying()
            self.emitStateIfChanged(force: true)
            if self.wantsToPlay { self.armStuckTimer() }

            let steps = 30
            let interval = (durationMs / 1000.0) / Double(steps)
            var step = 0
            let finish: () -> Void = { [weak self, weak outgoing, weak incoming] in
                self?.fade?.timer.invalidate()
                self?.fade = nil
                incoming?.volume = 1.0
                outgoing?.pause()
                outgoing?.replaceCurrentItem(with: nil)
            }
            let timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { _ in
                step += 1
                // Equal-power curve: constant perceived loudness through the fade.
                let p = Double(step) / Double(steps)
                outgoing.volume = Float(cos(p * .pi / 2))
                incoming.volume = Float(sin(p * .pi / 2))
                if step >= steps { finish() }
            }
            self.fade = (timer, finish)
        }
    }

    // MARK: - Native auto-advance (rev 3)

    /// Called every second from the position timer: start the crossfade into
    /// the next queued track without waiting for (possibly suspended) JS.
    private func checkAutoAdvance() {
        guard wantsToPlay, !isInterrupted, !reachedEnd, fade == nil, !repeatOne,
              crossfadeSec > 0, let next = upcoming.first,
              let current = currentSongId, autoAdvancedFrom != current,
              activeDeck.timeControlStatus == .playing,
              let duration = currentDuration() else { return }
        let pos = currentPosition()
        let remaining = duration - pos
        guard remaining <= crossfadeSec, remaining > 0.5 else { return }
        autoAdvancedFrom = current
        upcoming.removeFirst()
        diag(String(format: "auto crossfade %.1fs → %@", remaining, next.id))
        startCrossfade(url: next.url, id: next.id,
                       meta: (next.title, next.artist, next.album, next.durationSec),
                       durationMs: remaining * 1000)
        emitTrackChanged(to: next.id, from: current, position: pos, duration: duration, reason: "crossfade")
    }

    /// End of the active item. Returns true when native moved on by itself.
    private func handleEndNatively(songId: String?) -> Bool {
        let dur = currentDuration() ?? currentMeta.durationSec ?? 0
        if repeatOne, wantsToPlay {
            diag("repeat-one: restarting")
            autoAdvancedFrom = nil
            activeDeck.seek(to: .zero)
            activeDeck.play()
            armStuckTimer()
            emitTrackChanged(to: songId ?? "", from: songId ?? "", position: dur, duration: dur, reason: "repeat")
            return true
        }
        return advanceToQueued(reason: "ended", from: songId, position: dur, duration: dur)
    }

    /// The active track can't be played: move on to the next queued one.
    private func skipFailedTrack(why: String) -> Bool {
        let from = currentSongId
        let pos = currentPosition()
        let dur = currentDuration() ?? currentMeta.durationSec ?? 0
        guard advanceToQueued(reason: "error", from: from, position: pos, duration: dur) else { return false }
        diag("skipped unplayable track \(from ?? "?") (\(why))")
        return true
    }

    /// Cut to the next queued track on the active deck.
    private func advanceToQueued(reason: String, from songId: String?, position: Double, duration: Double) -> Bool {
        guard wantsToPlay, let next = upcoming.first else { return false }
        cancelFade(promoteIncoming: true)
        retryWork?.cancel()
        upcoming.removeFirst()
        diag("\(reason) → \(next.id)")
        currentSongId = next.id
        currentMeta = (next.title, next.artist, next.album, next.durationSec)
        retriesLeft = retryBudget
        lastPlayingPosition = 0
        autoAdvancedFrom = nil
        load(url: next.url, on: activeDeck, songId: next.id, at: nil)
        activeDeck.volume = 1.0
        activeDeck.play()
        armStuckTimer()
        refreshNowPlaying()
        emitStateIfChanged(force: true)
        emitTrackChanged(to: next.id, from: songId ?? "", position: position, duration: duration, reason: reason)
        return true
    }

    /// AVPlayer's last access-error entry (HTTP status, host), for diagnostics.
    private static func errorLogSummary(_ item: AVPlayerItem) -> String {
        guard let e = item.errorLog()?.events.last else { return "" }
        let host = e.uri.flatMap { URL(string: $0)?.host } ?? "?"
        return " [http=\(e.errorStatusCode) \(e.errorDomain) \(e.errorComment ?? "") host=\(host)]"
    }

    private func emitTrackChanged(to: String, from: String, position: Double, duration: Double, reason: String) {
        notifyListeners("trackChanged", data: [
            "songId": to,
            "previousSongId": from,
            "previousPositionSec": position,
            "previousDurationSec": duration,
            "reason": reason,
        ])
    }

    /// Pause/new play/new crossfade during a fade: snap to the end state.
    private func cancelFade(promoteIncoming: Bool) {
        guard let fade else { return }
        if promoteIncoming { fade.finish() } else { fade.timer.invalidate(); self.fade = nil }
    }

    // MARK: - Interruptions / routes

    @objc private func onInterruption(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        let optsRaw = n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        var reasonRaw: UInt?
        if #available(iOS 14.5, *) { reasonRaw = n.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt }
        DispatchQueue.main.async {
            switch type {
            case .began:
                // .appWasSuspended = a stale notice delivered on wake; the session
                // was taken while we slept. Still mark it so the next play reactivates.
                let session = AVAudioSession.sharedInstance()
                self.diag("interruption began (reason=\(reasonRaw.map(String.init) ?? "-") otherAudio=\(session.isOtherAudioPlaying) app=\(Self.appStateName()))")
                self.isInterrupted = true
                self.interruptedAt = Date()
                self.cancelFade(promoteIncoming: true)
                self.stuckTimer?.invalidate()
                self.retryWork?.cancel()
                self.pausedAt = Date()
                self.refreshNowPlaying()
                self.emitStateIfChanged(force: true)
            case .ended:
                let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optsRaw).contains(.shouldResume)
                let lasted = self.interruptedAt.map { Date().timeIntervalSince($0) } ?? .infinity
                let otherAudio = AVAudioSession.sharedInstance().isOtherAudioPlaying
                let brief = lasted < self.briefInterruptionSec && !otherAudio
                    && UIApplication.shared.applicationState == .active
                self.diag(String(format: "interruption ended shouldResume=%@ lasted=%.1fs otherAudio=%@ app=%@ wantsToPlay=%@",
                                 "\(shouldResume)", lasted, "\(otherAudio)", Self.appStateName(), "\(self.wantsToPlay)"))
                self.isInterrupted = false
                self.interruptedAt = nil
                if self.wantsToPlay && (shouldResume || brief) {
                    self.userPlay(shouldResume ? "interruption ended" : "brief interruption ended")
                } else if self.wantsToPlay {
                    // Stay paused, and tell JS so the UI doesn't show "playing" over silence.
                    self.wantsToPlay = false
                    self.activeDeck.pause()
                    self.pausedAt = Date()
                    self.refreshNowPlaying()
                    self.emitStateIfChanged(force: true)
                    self.emitRemote("pause")
                }
            @unknown default:
                break
            }
        }
    }

    @objc private func onRouteChange(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        DispatchQueue.main.async {
            switch reason {
            case .oldDeviceUnavailable:
                // Headphones / BT went away: Apple's HIG says stop, don't blast the speaker.
                self.diag("route: old device unavailable → pause")
                if self.wantsToPlay {
                    self.userPause("route lost")
                    self.notifyListeners("remoteCommand", data: ["command": "pause"])
                }
            case .newDeviceAvailable:
                self.diag("route: new device available")
            default:
                break
            }
        }
    }

    @objc private func onMediaServicesReset(_ n: Notification) {
        // The media server crashed: every AVFoundation object is invalid.
        DispatchQueue.main.async {
            self.diag("media services were reset → reconfiguring session + rebuilding item")
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
            self.activateSession("media services reset")
            self.cancelFade(promoteIncoming: true)
            self.rebuildActiveItem(reason: "media services reset")
            if self.wantsToPlay { self.activeDeck.play(); self.armStuckTimer() }
        }
    }

    // MARK: - Remote commands / Now Playing

    private func registerRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        c.playCommand.isEnabled = true
        c.playCommand.addTarget { [weak self] _ in
            self?.emitRemote("play"); self?.userPlay("remote play"); return .success
        }
        c.pauseCommand.isEnabled = true
        c.pauseCommand.addTarget { [weak self] _ in
            self?.emitRemote("pause"); self?.userPause("remote pause"); return .success
        }
        c.togglePlayPauseCommand.isEnabled = true
        c.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self else { return .commandFailed }
            if self.wantsToPlay {
                self.emitRemote("pause"); self.userPause("remote toggle")
            } else {
                self.emitRemote("play"); self.userPlay("remote toggle")
            }
            return .success
        }
        c.nextTrackCommand.isEnabled = true
        c.nextTrackCommand.addTarget { [weak self] _ in self?.emitRemote("next"); return .success }
        c.previousTrackCommand.isEnabled = true
        c.previousTrackCommand.addTarget { [weak self] _ in self?.emitRemote("previous"); return .success }
        c.changePlaybackPositionCommand.isEnabled = true
        c.changePlaybackPositionCommand.addTarget { [weak self] e in
            guard let self, let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self.seek(to: e.positionTime)
            self.notifyListeners("remoteCommand", data: ["command": "seek", "positionSec": e.positionTime])
            return .success
        }
    }

    /// Full rewrite each time (cheap): elapsed + rate let the lock screen run its
    /// own scrubber and show the right play/pause button between updates.
    private func refreshNowPlaying() {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: currentMeta.title,
            MPMediaItemPropertyArtist: currentMeta.artist,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentPosition(),
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyPlaybackRate: activeDeck.timeControlStatus == .playing ? 1.0 : 0.0,
        ]
        if let album = currentMeta.album { info[MPMediaItemPropertyAlbumTitle] = album }
        if let d = currentDuration() ?? currentMeta.durationSec { info[MPMediaItemPropertyPlaybackDuration] = d }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = wantsToPlay && !isInterrupted ? .playing : .paused
        // TODO: async-load artworkUrl → MPMediaItemArtwork.
    }

    private func onTimeControlStatus(_ player: AVPlayer) {
        guard player === activeDeck else { return }
        var msg = "timeControlStatus=\(statusName())"
        if let r = player.reasonForWaitingToPlay { msg += " waiting=\(r.rawValue)" }
        diag(msg)
        if player.timeControlStatus == .playing {
            stuckTimer?.invalidate()
            retryWork?.cancel()
            isRecovering = false
        } else if player.timeControlStatus == .paused, wantsToPlay, !isInterrupted, !reachedEnd, fade == nil {
            // Paused by something other than us (e.g. the system after an error
            // with automaticallyWaitsToMinimizeStalling semantics): try to recover.
            armStuckTimer()
        }
        refreshNowPlaying()
        emitStateIfChanged(force: false)
    }

    // MARK: - Events

    private func startPositionTimer() {
        positionTimer?.invalidate()
        positionTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            if self.activeDeck.timeControlStatus == .playing { self.lastPlayingPosition = self.currentPosition() }
            self.checkAutoAdvance()
            self.notifyListeners("positionChange", data: self.stateDict())
            self.emitStateIfChanged(force: false)
        }
    }

    private func currentPosition() -> Double {
        let s = activeDeck.currentItem?.currentTime().seconds ?? 0
        return s.isFinite ? max(0, s) : 0
    }

    private func currentDuration() -> Double? {
        guard let d = activeDeck.currentItem?.duration.seconds, d.isFinite, d > 0 else { return nil }
        return d
    }

    private func statusName() -> String {
        switch activeDeck.timeControlStatus {
        case .playing: return "playing"
        case .paused: return "paused"
        case .waitingToPlayAtSpecifiedRate: return "waiting"
        @unknown default: return "unknown"
        }
    }

    /// Derived, never stored: what the listener actually hears.
    private func playerState() -> String {
        if activeDeck.currentItem == nil { return "idle" }
        if activeDeck.currentItem?.status == .failed { return "failed" }
        if reachedEnd { return "ended" }
        switch activeDeck.timeControlStatus {
        case .playing: return "playing"
        case .waitingToPlayAtSpecifiedRate: return "buffering"
        default: return wantsToPlay && !isInterrupted ? "buffering" : "paused"
        }
    }

    private func audioState() -> String {
        if isInterrupted { return "interrupted" }
        if activeDeck.currentItem == nil { return "idle" }
        if reachedEnd { return "ended" }
        return wantsToPlay ? "running" : "suspended"
    }

    private func stateDict() -> [String: Any] {
        [
            "songId": currentSongId ?? "",
            // Intent (unchanged contract): the user asked for playback.
            "isPlaying": wantsToPlay && !isInterrupted,
            // Reality: samples are coming out right now.
            "isAudible": activeDeck.timeControlStatus == .playing,
            "playerState": playerState(),
            "positionSec": currentPosition(),
            "durationSec": currentDuration() ?? currentMeta.durationSec ?? 0,
            "audioState": audioState(),
            "retriesLeft": retriesLeft,
        ]
    }

    /// audioStateChange fires on transitions only (it used to fire every second).
    private func emitStateIfChanged(force: Bool) {
        let s = stateDict()
        let key = "\(s["audioState"] ?? "")|\(s["playerState"] ?? "")|\(s["songId"] ?? "")"
        guard force || key != lastEmittedState else { return }
        lastEmittedState = key
        notifyListeners("audioStateChange", data: s)
    }

    private func emitRemote(_ command: String) {
        notifyListeners("remoteCommand", data: ["command": command])
    }

    private func diag(_ message: String) {
        NSLog("[NativeAudio] %@", message)
        notifyListeners("diagnostic", data: ["message": message, "positionSec": currentPosition(),
                                             "songId": currentSongId ?? ""])
    }

    private static func appStateName() -> String {
        switch UIApplication.shared.applicationState {
        case .active: return "active"
        case .inactive: return "inactive"
        case .background: return "background"
        @unknown default: return "?"
        }
    }
}
