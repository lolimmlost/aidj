import Foundation
import UIKit
import Capacitor
import AVFoundation
import MediaPlayer
import Network
import WebKit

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
 *
 * Rev 5 (lock screen, #617 and #577):
 *  - Next and Back on the lock screen / Control Center / headphones are handled
 *    natively (JS is suspended while locked), reported as trackChanged reason
 *    "skip" / "previous". Back past the first 3 s restarts the song. setQueue
 *    also carries the songs before the current one (`previous`) and whether
 *    native owns skips (`remoteSkips`: "js" while a speaker or another device
 *    plays). With nothing to move to, the command goes to JS as before.
 *  - Like: MPRemoteCommandCenter.likeCommand, kept active for starred songs
 *    (`liked` on queued tracks, setNowPlayingLiked). A tap is queued with the
 *    song id it was meant for and sent as `remoteLike`; JS acks it with
 *    ackRemoteLikes once the server saved it, and getState returns what is
 *    still unacked, so a like made while locked is applied to the right song
 *    when JS runs again (and retried if saving failed).
 *  - Native skips only while it plays the song JS's queue follows.
 *
 * Rev 6: lock-screen / Control Center cover art (#621), fetched off the main
 * thread from each track's `artworkUrl`, cached (20), next song prefetched.
 *
 * Rev 11 (N2/N3-lite): native Library tab. A list played from a native tab is
 * played here (native owns that queue) and the web app is told with
 * `queueReplaced` so its player follows without restarting the song. Likes from
 * native screens go through the web app like lock-screen likes; with no web app
 * (offline) they wait in an Outbox and are sent to the server when it can be
 * reached. Plays always go that way, also while the web app is there.
 *
 * Rev 10 (N1): the native app shell (NativeShell.swift) puts the web app in a
 * tab next to native screens.
 *
 * Rev 9: offline mode (NativeOffline.swift). openOffline shows the stored songs
 * when the server can't be reached (opened from mobile/www/offline.html);
 * offline, Next and auto-advance skip songs that aren't stored. Log lines sent
 * while no page listens are kept and delivered when one does.
 *
 * Rev 8: songs stored on the device (NativeTrackCache.swift, #616). The current
 * song downloads while it streams, then the next ones; a stored song plays
 * from its file (load). Logged as "cache: ...".
 *
 * Rev 7: sound for the web visualizers (NativeVisualizer.swift). While JS has
 * setVisualizer({ enabled: true }), each newly ready item gets a pass-through
 * tap and `audioFrame` events carry a mono window of the mix (~60/s, only
 * while the app is in front and playing).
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
    private var wantsToPlay = false {
        didSet {
            guard wantsToPlay != oldValue else { return }
            changedAt = Date()
            if wantsToPlay { playingSince = changedAt }
            queueChanged()
        }
    }
    private var isInterrupted = false
    private var interruptedAt: Date?
    /// Items whose failure was already handled (AVPlayer can post one failure many times).
    private var failedItems = Set<ObjectIdentifier>()
    /// Interruptions shorter than this, in the foreground with no other audio, resume anyway.
    private let briefInterruptionSec: TimeInterval = 3
    /// The active item played to its end and nothing replaced it yet.
    private var reachedEnd = false { didSet { if !reachedEnd { over = nil } } }
    /// Since when, until it's known what comes now. `counted`: its play is taken care of.
    private var over: (at: Date, counted: Bool)?
    private var pausedAt: Date?
    private var retriesLeft = 3
    private var isRecovering = false
    private var lastPlayingPosition: Double = 0

    private var positionTimer: Timer?
    private var stuckTimer: Timer?
    private var retryWork: DispatchWorkItem?

    private var fade: (timer: Timer, finish: () -> Void)?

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
        /// Starred in the library, when JS knows (#617).
        let liked: Bool?
        /// Cover art for the lock screen (#621).
        let artworkUrl: URL?
        /// Where it came from (Up next colours it): next, queue, drip, ai, autoplay, radio; nil = the list played.
        var source: String?
        /// For the listening history, when the web app knows it.
        var genre: String?

        init(id: String, url: URL, title: String, artist: String, album: String?, durationSec: Double?, liked: Bool?,
             artworkUrl: URL? = nil, source: String? = nil, genre: String? = nil) {
            self.source = source
            self.genre = genre
            self.id = id
            self.url = url
            self.title = title
            self.artist = artist
            self.album = album
            self.durationSec = durationSec
            self.liked = liked
            self.artworkUrl = artworkUrl
        }

        init?(_ o: JSObject) {
            guard let id = o["id"] as? String, !id.isEmpty,
                  let url = (o["url"] as? String).flatMap(URL.init(string:)) else { return nil }
            self.init(id: id, url: url, title: o["title"] as? String ?? "", artist: o["artist"] as? String ?? "",
                      album: o["album"] as? String, durationSec: o["durationSec"] as? Double, liked: o["liked"] as? Bool,
                      artworkUrl: (o["artworkUrl"] as? String).flatMap(URL.init(string:)),
                      source: o["source"] as? String, genre: o["genre"] as? String)
        }
    }
    /// Tracks after the current one, in play order.
    private var upcoming: [Track] = [] { didSet { queueChanged() } }
    /// Tracks before the current one, nearest first, for a native Back (rev 5).
    private var behind: [Track] = [] { didSet { queueChanged() } }
    private let maxBehind = 300
    /// Songs whose file the phone couldn't open since the app started: Back passes over them.
    private var cantOpen: Set<String> = []
    /// The playing track as native knows it, so Back can put it in front of `upcoming`.
    private var currentTrack: Track? { didSet { queueChanged() } }
    /// The web app's song while nothing is loaded here (app relaunched, nothing played
    /// yet): shown paused on the native screens and the lock screen, and Play starts it
    /// where the web app left it (#620). `since`: another device plays it, so it has moved on
    /// from `at` since then.
    private var cued: (track: Track, at: Double, since: Date?)? { didSet { queueChanged() } }
    /// Whether the web app has the list playing here. A native screen can start one before the
    /// page is there (`missed`), or as it goes away (`told`, but no queue for it comes back).
    /// `getState(withQueue)` hands such a list over.
    private enum WebList { case has, told, missed }
    private var webList = WebList.has
    /// The page has sent its queue since it loaded. On slow internet it can be there long before that:
    /// presses are for native until then.
    private var webHasQueue = false
    /// When the list, the song or play/pause last changed here (not by the web app's setQueue), and
    /// when the music last started: a page that has just loaded sees by them which is newer, this
    /// or the server's queue, and which device's play.
    private var changedAt = Date.distantPast
    /// When the list itself last changed: by an edit, a new one, the AI DJ, or in the web app (which says
    /// when). Going to the next song or a pause doesn't: another device may have changed the list meanwhile.
    private var listAt = Date.distantPast
    private var playingSince = Date.distantPast
    /// Goes up when something new is started or the queue is cleared: an answer (radio, AI DJ)
    /// asked for before that is dropped.
    private var queueGeneration = 0
    /// Songs in the web app's queue after `upcoming` (it sends only the next 200).
    private var moreAhead = 0 { didSet { queueChanged() } }
    /// Those songs, and the one they come after, as the web app last listed them: for the queue kept on the phone.
    private var rest: (after: String?, songs: [LibrarySong]) = (nil, [])
    /// On repeat all the web app fills `upcoming` with several laps: how many songs one is.
    private var lapAhead: Int?
    /// What Up next shows and counts: everything ahead, or one lap of it.
    private var shownAhead: Int { min(lapAhead ?? upcoming.count, upcoming.count) }
    /// What undo / redo in Up next would do, from the web app ("removing “Title”").
    private var undoLabel: String?
    private var redoLabel: String?
    /// They wait for the web app's whole queue (askPageForQueue), and how often it was asked.
    private var queueReplies: [([LibrarySong]?) -> Void] = []
    private var queueAsks = 0

    // The queue on the phone (see "The queue on the phone" below).
    private lazy var queueStore: PlayQueueStore = {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return PlayQueueStore(file: dir.appendingPathComponent("aidj-queue.json")) { [weak self] line in
            DispatchQueue.main.async { self?.diag(line) }
        }
    }()
    /// What the phone keeps (the queue, plays, likes) is written here, one after the other (toDisk).
    private let disk = DispatchQueue(label: "aidj.disk", qos: .userInitiated)
    /// What was kept has been read. Nothing is saved before that: it would be lost.
    private var queueRead = false
    private var queueSaveDue = false
    private var queueSavedAt = Date()
    /// Not playing: when the song got to where it is.
    private var placeAt: Date?
    private var hasCuedSong: Bool { activeDeck.currentItem == nil && cued != nil }
    /// Runs if the web app doesn't answer a play it was asked to start (see `askWebToPlay`).
    private var webPlayFallback: DispatchWorkItem?
    /// The song native started itself because the web app didn't answer. The web app's late
    /// answer (it was suspended) must not start it over.
    private var playedWithoutWeb: String?
    /// Songs played since the last drip pick (native's count, for a locked phone).
    private var playedSinceDrip = 0
    private var lastDripAsk: Date?
    /// When native last asked the AI DJ for songs (keep playing).
    var lastRefillAsk: Date?
    /// It hasn't answered yet.
    private var refilling = false
    /// Next was pressed on this song, the last one: on with the AI DJ's songs once they are there.
    private var nextAfter: (id: String, at: Date)?
    /// Seconds the page hasn't been in front.
    private var asleepFor = 0
    /// Lock-screen Next/Back are handled natively (JS sends "js" when a speaker or another device plays).
    private var skipsNatively = false
    /// Back later than this restarts the song (keep in step with src/lib/player/previous.ts).
    private let restartThresholdSec: Double = 3

    // MARK: Like (#617)

    /// Starred state per song id, from JS (queue, setNowPlayingLiked) and lock-screen taps.
    private var likedById: [String: Bool] = [:]
    /// The signed-in user's liked songs, from their own Liked songs list (nil until the
    /// library loads). Not the `starred` flag on album/search results: those are read
    /// with the shared admin account, so they carry the admin's likes.
    private var userLiked: Set<String>?
    private struct PendingLike {
        let seq: Int
        let songId: String
        let liked: Bool
        let title: String
        let artist: String
        var dict: [String: Any] { ["seq": seq, "songId": songId, "liked": liked, "title": title, "artist": artist] }
    }
    /// Likes the web app is saving, oldest first. They stay in the outbox until it has, so one isn't
    /// lost when the app is killed first; `seq` is its number there.
    private var pendingLikes: [PendingLike] = []
    /// Plays and likes, until the server has them.
    private lazy var outbox: Outbox = {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let box = Outbox(file: dir.appendingPathComponent("aidj-outbox.json"))
        // When a song ends the next one has to start, however busy the disk is.
        box.write = { [weak self] data, file in self?.toDisk { try? data.write(to: file, options: .atomic) } }
        return box
    }()
    private var flushingOutbox = false
    /// Asked for while it was at it: somebody else may have signed in meanwhile.
    private var flushAgain = false
    /// A page from before native counted the plays: it does that itself while it listens (see prepare).
    private var pageCounts = false
    /// Who is signed in: the app's own sign-in, kept the same as the web page's (settleSignIn).
    private(set) lazy var signIn: AIDJSession? = serverOrigin.map(Self.session)
    private static func session(at server: URL) -> AIDJSession {
        AIDJSession(server: server, secrets: AIDJSession.Keychain(server: server), trusted: AIDJSession.Keychain(server: server, name: "aidj.trusted"))
    }
    /// When the page was last loaded again because it wasn't signed in as the app is.
    private var signedPageInAt = Date.distantPast
    /// For requests to the server: no cookie but the one we set, and a redirect to another address
    /// goes without the sign-in.
    private let requests: URLSession = {
        let c = URLSessionConfiguration.default
        c.httpShouldSetCookies = false
        return URLSession(configuration: c, delegate: AIDJSession.Redirects(), delegateQueue: nil)
    }()
    /// The sign-in as a cookie for the server, as last read (refreshCookies).
    private var lastCookieHeader: String?
    /// From the web app's queue or the Settings page, whichever was last.
    private var crossfadeSec: Double {
        get { UserDefaults.standard.double(forKey: "aidj.crossfadeSec") }
        set { UserDefaults.standard.set(newValue, forKey: "aidj.crossfadeSec") }
    }
    /// off / all / one: from the web app (setQueue), or set here when there is none.
    var repeatMode = "off" { didSet { queueChanged() } }
    private var repeatOne: Bool { repeatMode == "one" }
    /// Shuffle on, and the order Up next had before (to put it back when turned off).
    var shuffleOn = false { didSet { queueChanged() } }
    private var unshuffledOrder: [String] = []
    /// Pause at a time, or when a song ends.
    var sleepTimer: SleepTimer?
    /// The last diagnostic lines, newest last, for Settings → Developer → Recent log.
    private(set) var recentLog: [String] = []
    private static let logClock: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm:ss"; return f }()
    /// "Playing from …" (a playlist, an album, a radio): set right after nativePlay by the
    /// screen that started it, and forgotten once the web app plays a list of its own.
    var playingFrom: String?
    /// The songs of the list playingFrom names.
    var playingFromIds: Set<String> = []
    /// Another device is playing (from setQueue): its name and "Title · Artist".
    var remoteDevice: String?
    var remoteSong: String?

    /// The playing file's quality line, worked out once per file.
    private var qualityCache: (file: URL, text: String)?
    /// Songs native's AI DJ added (their feedback counts as AI DJ feedback).
    private var aiPicked = Set<String>()
    /// Song id whose automatic transition already started (once per song).
    private var autoAdvancedFrom: String?

    // MARK: Song cache (rev 8)

    private var trackCache: NativeTrackCache { ServerChoice.inDemo ? demoCache : homeCache }
    /// Both stay once they are there: a download that was asked for goes on.
    private let homeCache = NativeTrackCache()
    private lazy var demoCache: NativeTrackCache = {
        let cache = NativeTrackCache(folder: "aidj-tracks-demo")
        cache.log = { [weak self] in self?.diag($0) }
        return cache
    }()
    private var networkKind: DownloadPlan.Network = .wifi

    // MARK: Visualizer (rev 7)

    private let vizRingA = VizRing()
    private let vizRingB = VizRing()
    private var vizEnabled = false
    private static let vizUsedKey = "aidj.viz.lastUsed"
    /// Songs get the visualizers' tap as they load, not only while one is open, if one was
    /// used in the last week: adding it to a song that is already sounding can click.
    private var vizLikely: Bool {
        if vizEnabled { return true }
        if UserDefaults.standard.object(forKey: Self.vizUsedKey) == nil {
            // None opened yet on this phone: count it as used now, so the first one doesn't click either.
            UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.vizUsedKey)
        }
        let used = UserDefaults.standard.double(forKey: Self.vizUsedKey)
        return used > 0 && Date().timeIntervalSince1970 - used < 7 * 86400
    }
    /// The web visualizer wants frames (setVisualizer).
    private var vizWeb = false
    private var vizFps = 60.0
    /// The native visualizer screen wants frames: a mono window and its sample rate.
    var vizNative: (([Float], Double) -> Void)? { didSet { applyViz() } }
    /// The visualizer scenes want more than a window: every sample once, and where the song is.
    /// With its owner: the next scene is there before the last one is gone.
    private var vizScene: (owner: ObjectIdentifier, feed: (SceneSound) -> Void)?
    private var vizTimer: Timer?
    /// Extra delay on top of the output latency iOS reports (JS can tune it).
    private var vizOffsetSec: Double = 0
    private var vizWindow = [Float](repeating: 0, count: 2048)
    private var vizFramesSent = 0

    /// The registered instance, for the native screens (NativeShell).
    static weak var shared: NativeAudioPlugin?

    public override init() {
        activeDeck = deckA
        inactiveDeck = deckB
        super.init()
        NativeAudioPlugin.shared = self
    }

    deinit {
        pathMonitor.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    // MARK: - Session

    /// As the app starts. The page needs seconds more, or never comes: a song tapped before that has to
    /// play on when the phone is locked, with its lock-screen buttons, and what waits in the outbox goes out.
    public override func load() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
        if #available(iOS 15.0, *) { setUpSignIn() }
        setUp()
        restoreQueue()
    }

    /// A page has loaded.
    @objc func prepare(_ call: CAPPluginCall) {
        if let v = call.getDouble("reloadAfterPauseSec"), v >= 0 { reloadAfterPauseSec = v }
        if let v = call.getDouble("stuckTimeoutSec"), v >= 2 { stuckTimeoutSec = v }
        if let v = call.getInt("retryBudget"), v >= 0 { retryBudget = min(v, 10) }
        let pageCounts = call.getBool("nativePlays") != true
        DispatchQueue.main.async {
            self.pageCounts = pageCounts
            self.webHasQueue = false
            self.flushOutbox()
            do {
                // Not made active: that stops what another app plays, and nobody has pressed Play yet (activateSession).
                try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
            } catch {
                return call.reject("AVAudioSession setup failed: \(error.localizedDescription)")
            }
            self.playedWithoutWeb = nil // a new page: no late answer is coming
            // Debug mode switched off on this iPhone, but the build opens with ?debug=true.
            if !self.webDebug, self.bridge?.webView?.url?.query?.contains("debug=true") == true {
                DispatchQueue.main.async { self.applyWebDebug(false) }
            }
            // So the log says which build wrote it. Not at once: the page, which sends the lines on,
            // only starts listening now.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                let commit = Bundle.main.object(forInfoDictionaryKey: "AIDJCommit") as? String ?? "?"
                self?.diag("app build: \(Self.buildName) (\(commit))")
            }
            call.resolve()
        }
    }

    private func keepLog(_ line: String) {
        recentLog.append(line)
        if recentLog.count > 300 { recentLog.removeFirst(recentLog.count - 300) }
    }

    // MARK: Developer settings

    /// Debug mode for the AIDJ tab: the in-app console (Eruda) and extra logs. Builds start
    /// with ?debug=true in their address; turning it off reloads the tab without it.
    var webDebug: Bool {
        get { UserDefaults.standard.object(forKey: "aidj.webDebug") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "aidj.webDebug"); applyWebDebug(newValue) }
    }

    private func applyWebDebug(_ on: Bool) {
        guard let web = bridge?.webView, let origin = serverOrigin else { return }
        diag("developer: debug mode \(on ? "on" : "off"), reloading the AIDJ tab")
        let js = on ? "localStorage.setItem('debug','true')" : "localStorage.removeItem('debug')"
        web.evaluateJavaScript(js) { _, _ in
            var c = URLComponents(url: origin, resolvingAgainstBaseURL: false)
            c?.queryItems = on ? [URLQueryItem(name: "debug", value: "true")] : nil
            if let url = c?.url { web.load(URLRequest(url: url)) }
        }
    }

    /// Which build this is, e.g. "rev46 · Dec 21 19:20" (mobile/build-ios.sh writes it): to
    /// iOS every one of them is version 1.0 (1).
    static let buildName = Bundle.main.object(forInfoDictionaryKey: "AIDJBuild") as? String ?? "not named"

    /// A few facts for Settings → Developer.
    func developerFacts() -> [(String, String)] {
        let info = Bundle.main.infoDictionary
        let version = "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
        let net: String = { switch networkKind { case .wifi: return "Wi-Fi"; case .cellular: return "Cellular"; case .constrained: return "Low Data Mode"; case .offline: return "Offline" } }()
        return [
            ("App version", version),
            ("Build", Self.buildName),
            ("Server", serverOrigin?.host ?? "none"),
            ("Network", net),
            ("Playing", currentSongId ?? "nothing"),
            ("Up next / behind", "\(upcoming.count) / \(behind.count)"),
            ("AI DJ", keepPlaying ? "on" : "off"),
            ("AIDJ tab listening", hasListeners("trackChanged") ? "yes" : "no"),
        ]
    }

    /// Removes songs the app stored by itself; songs you downloaded stay.
    func clearAutoCache() { trackCache.clearAuto() }

    private func setUp() {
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
        nc.addObserver(self, selector: #selector(onLeaving), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onTerminate), name: UIApplication.willTerminateNotification, object: nil)

        for deck in [deckA, deckB] {
            kvo.append(deck.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
                DispatchQueue.main.async { self?.onTimeControlStatus(player) }
            })
        }

        homeCache.log = { [weak self] in self?.diag($0) }
        nc.addObserver(self, selector: #selector(onPowerStateChange(_:)),
                       name: .NSProcessInfoPowerStateDidChange, object: nil)
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let kind: DownloadPlan.Network = path.status != .satisfied ? .offline
                : path.isConstrained ? .constrained : path.isExpensive ? .cellular : .wifi
            DispatchQueue.main.async {
                guard let self else { return }
                let back = self.networkKind == .offline && kind != .offline
                if self.networkKind != kind, #available(iOS 15.0, *) { Task { @MainActor in Connection.shared.network(up: kind != .offline) } }
                self.onPath(path.status == .satisfied)
                self.networkKind = kind
                self.signIn?.online = kind != .offline
                self.pushCacheConditions()
                // The kept queue's next songs, now that it's known whether that costs mobile data.
                if self.hasCuedSong { self.refreshCookies { [weak self] in self?.refreshCache() } }
                // Also right after launch: plays and likes left from a previous offline session.
                if kind != .offline { self.flushOutbox() }
                if back, #available(iOS 15.0, *) { Task { await self.settleSignIn() } }
            }
        }
        if #available(iOS 15.0, *), let web = bridge?.webView, let server = serverOrigin {
            Task { @MainActor in
                Connection.shared.start(web, server: server, load: { [weak self] in self?.reloadServerPage() }, log: { [weak self] in self?.diag($0) })
            }
        }
        pathMonitor.start(queue: DispatchQueue.global(qos: .utility))
    }

    /// Every way to start music calls this, and nothing else does: what another app plays stops then.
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
        let liked = call.getBool("liked")
        let artworkUrl = call.getString("artworkUrl").flatMap(URL.init(string:))
        let atSec = call.getDouble("atSec")
        let track = id.flatMap { $0.isEmpty ? nil : Track(id: $0, url: url, title: meta.0, artist: meta.1,
                                                          album: meta.2, durationSec: meta.3, liked: liked, artworkUrl: artworkUrl,
                                                          source: call.getString("source"), genre: call.getString("genre")) }
        DispatchQueue.main.async {
            let started = self.playedWithoutWeb
            self.playedWithoutWeb = nil
            if let started, started == id, self.wantsToPlay, self.activeDeck.currentItem != nil {
                self.diag("play(): \(started) already started here while the web app slept, not starting it over")
                return call.resolve(["alreadyPlaying": true])
            }
            self.playLeft()
            self.cancelFade(promoteIncoming: false)
            self.inactiveDeck.pause()
            self.inactiveDeck.replaceCurrentItem(with: nil)
            // A website from before `atSec` starts the song and then seeks: it's the place shown.
            let shownAt = self.cued?.track.id == id ? self.cuedPosition() : nil
            let at = atSec ?? shownAt ?? 0
            self.cued = nil
            self.webList = .has // its own
            self.queueGeneration += 1
            if id != self.currentSongId { self.changedAt = Date() }
            self.currentSongId = id
            self.currentTrack = track
            self.rememberArtwork(track)
            self.currentMeta = meta
            if let id, let liked { self.setLikedFromJS(id, liked) }
            self.retriesLeft = self.retryBudget
            self.lastPlayingPosition = 0
            self.autoAdvancedFrom = nil
            self.load(url: url, on: self.activeDeck, songId: id, at: at)
            self.startedAt = at > 0.5 ? at : nil
            self.refreshCookies { self.refreshCache() }
            self.activeDeck.volume = 1.0
            self.pausedAt = nil // just loaded: nothing to rebuild after a long pause
            self.userPlay("play()")
            call.resolve(at > 0.5 ? ["startedAt": at] : [:])
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.webList == .missed, self.wantsToPlay, !self.reachedEnd {
                // Its player is still on another list, paused: that is not a wish to stop this one.
                self.diag("pause() ignored: the web app hasn't caught up with the list playing here")
            } else {
                self.userPause("pause()")
            }
            call.resolve()
        }
    }

    @objc func resume(_ call: CAPPluginCall) {
        DispatchQueue.main.async { self.userPlay("resume()"); call.resolve() }
    }

    @objc func seek(_ call: CAPPluginCall) {
        let sec = max(0, call.getDouble("positionSec") ?? 0)
        DispatchQueue.main.async {
            let there = self.startedAt.map { abs($0 - sec) < 0.05 } ?? false
            self.startedAt = nil
            if there { // an older website's jump to where play() already started: it would be heard
                self.diag(String(format: "seek to %.0fs skipped: the song started there", sec))
            } else {
                self.seek(to: sec)
            }
            call.resolve()
        }
    }

    @objc func setQueue(_ call: CAPPluginCall) {
        let tracks = (call.getArray("tracks", JSObject.self) ?? []).compactMap { Track($0) }
        let previous = (call.getArray("previous", JSObject.self) ?? []).compactMap { Track($0) }
        let forSong = call.getString("currentSongId")
        let xfade = max(0, call.getDouble("crossfadeSec") ?? 0)
        let repeatMode = call.getString("repeatMode") ?? "off"
        let remoteSkips = call.getString("remoteSkips") ?? "js"
        let current = call.getObject("current").flatMap { Track($0) }
        let currentAt = max(0, call.getDouble("currentAtSec") ?? 0)
        let playsThere = call.getBool("remotePlaysCurrent") ?? false
        DispatchQueue.main.async {
            let old = self.upcoming
            self.webHasQueue = true
            // The web app plays a list of its own: "Playing from …" no longer applies. A song
            // added to the queue (it had a tag) or an AI DJ pick still counts as the same session.
            if let forSong, self.playingFrom != nil, !self.playingFromIds.contains(forSong),
               !self.aiPicked.contains(forSong), !old.contains(where: { $0.id == forSong && $0.source != nil }) {
                self.playingFrom = nil
            }
            self.crossfadeSec = xfade
            self.repeatMode = repeatMode
            if let sh = call.getBool("shuffle") {
                self.shuffleOn = sh
                if !sh { self.unshuffledOrder = [] } // an order from before isn't this list's
            }
            if let on = call.getBool("aiDJ") { UserDefaults.standard.set(on, forKey: "aidj.webAIDJ") }
            if let n = call.getInt("aiDJDripEvery") { UserDefaults.standard.set(n, forKey: "aidj.dripEvery") }
            // The AI DJ's own top-up settings, so a locked phone tops up as the app would.
            if let at = call.getInt("aiDJTopUpAt") { UserDefaults.standard.set(at, forKey: "aidj.refillAt") }
            if let n = call.getInt("aiDJBatch") { UserDefaults.standard.set(n, forKey: "aidj.refillBatch") }
            let device = call.getString("remoteDevice")
            if device != self.remoteDevice {
                self.diag(device.map { "playing on \($0)" } ?? "playing here")
            }
            self.remoteDevice = device
            self.remoteSong = device == nil ? nil : call.getString("remoteSong")
            if call.getString("undo") != self.undoLabel { self.rest = (nil, []) } // an edit, maybe further on
            self.undoLabel = call.getString("undo")
            self.redoLabel = call.getString("redo")
            self.cue(current, at: currentAt, playsThere: playsThere)
            // Native skips only when native plays the song this queue follows: after a
            // song is picked while paused, native still holds the old one (JS loads the
            // pick on play), and a Next from there would skip from the wrong song.
            let matches = forSong == nil || forSong == self.currentSongId
            self.skipsNatively = remoteSkips == "native" && matches
            for t in tracks + previous {
                if let l = t.liked { self.setLikedFromJS(t.id, l) }
                self.rememberArtwork(t)
            }
            if let forSong, !matches, let mine = self.currentSongId {
                // Sent before JS heard about a native transition. Native's song can be
                // ahead of forSong (crossfade, end, Next) or behind it (Back). On
                // repeat-all it is in both lists, so go by the nearer match.
                let ahead = tracks.firstIndex(where: { $0.id == mine })
                let behindAt = previous.firstIndex(where: { $0.id == mine })
                if self.webList != .missed, let i = ahead, behindAt.map({ i <= $0 }) ?? true {
                    // Ahead: drop what native already played. `behind` stays native's
                    // own: it already holds the songs native moved past.
                    self.upcoming = Array(tracks[(i + 1)...])
                } else {
                    // Behind (a native Back already put forSong back in front of
                    // `upcoming`), not in the queue at all, or the web app missed the
                    // list playing here: keep native's queue.
                    self.diag("setQueue for \(forSong) while playing \(mine): kept previous queue")
                    return call.resolve()
                }
            } else {
                self.upcoming = tracks
                self.behind = Array(previous.prefix(self.maxBehind))
                if forSong != nil { self.webList = .has }
            }
            // The web app doesn't know a song is from a radio native started: that tag stays. The
            // others it sends itself; one left from an earlier list would make your own song a pick.
            var known: [String: String] = [:]
            for t in old where t.source == "radio" { known[t.id] = t.source }
            for i in self.upcoming.indices where self.upcoming[i].source == nil { self.upcoming[i].source = known[self.upcoming[i].id] }
            self.moreAhead = max(0, call.getInt("moreAhead") ?? 0)
            self.lapAhead = call.getInt("lapAhead")
            if let ms = call.getDouble("listAt") { self.listAt = Date(timeIntervalSince1970: ms / 1000) }
            self.trimLiked()
            self.refreshCookies { self.refreshCache() }
            call.resolve()
        }
    }

    @objc func getState(_ call: CAPPluginCall) {
        Task { @MainActor in
            // Only what is this person's own: the page would save it as whoever is signed in there.
            var theirs = true
            if #available(iOS 15.0, *) { theirs = await self.pageIsTheirs() }
            var s = self.stateDict()
            s["pendingLikes"] = theirs ? self.pendingLikes.map(\.dict) : []
            // A song that is only shown, from the list kept here: for a page that compares it with the server's.
            let shown = self.hasCuedSong
            s["positionSec"] = self.place
            let has = shown ? call.getBool("kept") == true : self.activeDeck.currentItem != nil
            if call.getBool("withQueue") == true, theirs, has { s["queue"] = self.listDict() }
            call.resolve(s)
        }
    }

    /// What native has, for a page to follow: one that has just loaded, or has no queue yet.
    private func listDict() -> [String: Any]? {
        guard let cur = currentTrack else { return nil }
        let before = Array(behind.prefix(50).reversed())
        // Paused since the app started: it also counts when the song got to its place.
        let changed = hasCuedSong ? max(changedAt, placeAt ?? .distantPast) : changedAt
        var q: [String: Any] = [
            "songs": (before + [cur] + upcoming).map(Self.trackDict),
            "index": before.count,
            "moreAhead": moreAhead,
            "playing": wantsToPlay, // also during a phone call: it goes on after it
            "repeat": repeatMode,
            "shuffle": shuffleOn,
            "unknown": webList != .has,
            "changedAt": changed.timeIntervalSince1970 * 1000,
            "listAt": listAt.timeIntervalSince1970 * 1000,
            "playingSince": playingSince.timeIntervalSince1970 * 1000,
        ]
        if shuffleOn, !unshuffledOrder.isEmpty { q["original"] = unshuffledOrder }
        return q
    }

    /// The web app's starred state for a song (the playing one, or its star changed).
    @objc func setNowPlayingLiked(_ call: CAPPluginCall) {
        guard let id = call.getString("songId"), let liked = call.getBool("liked") else {
            return call.reject("missing songId/liked")
        }
        DispatchQueue.main.async { self.setLikedFromJS(id, liked); call.resolve() }
    }

    /// A short message for the native screens (what came of something asked for there).
    @objc func notice(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? ""
        if #available(iOS 15.0, *), !text.isEmpty {
            Task { @MainActor in
                NativeShell.tabs?.nowModel.flash(text, seconds: 3)
                NativeShell.tabs?.nowModel.tick() // the queue it's about, at once
            }
        }
        call.resolve()
    }

    /// The web app's whole queue, asked for with queueCommand `list`.
    @objc func queueSongs(_ call: CAPPluginCall) {
        let songs = (call.getArray("songs", JSObject.self) ?? []).compactMap { o -> LibrarySong? in
            guard let id = o["id"] as? String, !id.isEmpty else { return nil }
            return LibrarySong(id: id, title: o["title"] as? String ?? "", artist: o["artist"] as? String ?? "",
                               album: o["album"] as? String, albumId: o["albumId"] as? String,
                               durationSec: (o["durationSec"] as? NSNumber)?.doubleValue)
        }
        DispatchQueue.main.async { self.answerQueue(songs); call.resolve() }
    }

    /// JS saved (or dropped as superseded) these lock-screen likes.
    @objc func ackRemoteLikes(_ call: CAPPluginCall) {
        let seqs = Set((call.getArray("seqs") ?? []).compactMap { ($0 as? NSNumber)?.intValue })
        DispatchQueue.main.async {
            self.pendingLikes.removeAll { seqs.contains($0.seq) }
            self.outbox.remove(seqs: seqs)
            call.resolve()
        }
    }

    /// Show the web app's song while native has nothing loaded, or while another device
    /// plays and this phone doesn't (its skips change that device's song: show it, not
    /// the phone's old paused one). Forget it once the queue is cleared. A song this
    /// phone is playing is never replaced here.
    /// `playsThere`: it is what the other device plays, so it moves on from `at`.
    private func cue(_ track: Track?, at: Double, playsThere: Bool) {
        let followRemote = remoteDevice != nil && !wantsToPlay
        // The phone's own paused copy of the very song that plays there goes too: it is at an old place.
        if followRemote, let track, activeDeck.currentItem != nil, currentSongId != track.id || playsThere {
            diag("following \(remoteDevice ?? "the other device"): showing \(track.id), unloading the paused \(currentSongId ?? "-")")
            if currentSongId == track.id { outbox.playMoved() } else { playLeft() }
            cancelFade(promoteIncoming: false)
            inactiveDeck.replaceCurrentItem(with: nil)
            activeDeck.replaceCurrentItem(with: nil)
            reachedEnd = false
            currentSongId = nil
        }
        guard activeDeck.currentItem == nil else { cued = nil; return }
        guard let track else {
            if cued != nil { cued = nil; currentSongId = nil; currentTrack = nil; currentMeta = ("", "", nil, nil) }
            return
        }
        let since = playsThere ? Date() : nil
        placeAt = nil // the page's place, not one from here
        if cued?.track.id == track.id { cued = (track, at, since); return }
        if cued == nil, currentSongId != nil { return } // native's own song (e.g. failed to load): leave it
        diag(String(format: "cued %@ at %.0fs (nothing loaded yet)", track.id, at))
        show(track, at: at, since: since)
    }

    /// Show a song without loading it. Play starts it, at `at`.
    private func show(_ track: Track, at: Double, since: Date? = nil) {
        cued = (track, at, since)
        currentSongId = track.id
        currentTrack = track
        currentMeta = (track.title, track.artist, track.album, track.durationSec)
        if let l = track.liked { setLikedFromJS(track.id, l) }
        rememberArtwork(track)
        refreshNowPlaying()
    }

    /// Where the cued song is: while another device plays it, that much further on.
    private func cuedPosition() -> Double {
        guard let c = cued else { return 0 }
        guard let since = c.since else { return c.at }
        let now = c.at + max(0, Date().timeIntervalSince(since))
        return c.track.durationSec.map { $0 > 1 ? min(now, $0 - 1) : now } ?? now
    }

    /// Where the song is, loaded or only shown.
    private var place: Double { hasCuedSong ? cuedPosition() : currentPosition() }

    // MARK: - Transport core

    /// The one way playback starts: user play/resume, lock-screen play/toggle,
    /// and (via `resumeAfterInterruption`) a system resume.
    /// `viaWeb`: a song that is only shown (cued) is started by the web app when it listens.
    private func userPlay(_ why: String, viaWeb: Bool = true) {
        webPlayFallback?.cancel()
        webPlayFallback = nil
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
        } else if item == nil, let c = cued {
            if viaWeb, webHasQueue, hasListeners("remoteCommand") {
                // The web app starts it (where it left off) and keeps the store in step.
                diag("\(why): starting the cued song \(c.track.id) through the web app")
                askWebToPlay(["command": "play", "cued": true], why: why)
                return
            }
            let at = cuedPosition()
            cued = nil
            diag(String(format: "%@: starting the cued song %@ at %.0fs", why, c.track.id, at))
            retriesLeft = retryBudget
            load(url: c.track.url, on: activeDeck, songId: c.track.id, at: at > 0.5 ? at : nil)
            activeDeck.volume = 1.0
            offerList()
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

    /// The page is there but not its queue yet (slow internet): it takes the one playing here.
    private func offerList() {
        guard !webHasQueue, hasListeners("queueReplaced"), let list = listDict() else { return }
        diag("the page has no queue yet: it gets this one")
        notifyListeners("queueReplaced", data: list)
    }

    /// Ask the web app to start playback. It may be suspended (locked phone): the event then
    /// waits until it wakes, so if nothing has started shortly, native plays its own song.
    private func askWebToPlay(_ command: [String: Any], why: String) {
        webPlayFallback?.cancel()
        activateSession(why)
        let done = stayAwake("aidj-play")
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.diag("\(why): the web app didn't answer, playing \(self.currentSongId ?? "-") here")
            self.playedWithoutWeb = self.currentSongId
            self.userPlay(why, viaWeb: false)
        }
        webPlayFallback = work
        notifyListeners("remoteCommand", data: command)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            if !work.isCancelled { work.perform() }
            done()
        }
    }

    /// Without music iOS stops a locked phone's app within seconds: not before what this returns is called.
    private func stayAwake(_ name: String) -> () -> Void {
        var task = UIBackgroundTaskIdentifier.invalid
        let done = {
            guard task != .invalid else { return }
            UIApplication.shared.endBackgroundTask(task)
            task = .invalid
        }
        task = UIApplication.shared.beginBackgroundTask(withName: name) { done() }
        return done
    }

    private func userPause(_ why: String) {
        webPlayFallback?.cancel()
        webPlayFallback = nil
        playedWithoutWeb = nil
        wantsToPlay = false
        retryWork?.cancel()
        stuckTimer?.invalidate()
        isRecovering = false
        cancelFade(promoteIncoming: true)
        activeDeck.pause()
        pausedAt = Date()
        placeAt = pausedAt
        if !webAppActive { saveQueue(leaving: true) } // iOS stops the app soon
        refreshNowPlaying()
        emitStateIfChanged(force: true)
    }

    private func seek(to sec: Double) {
        placeAt = Date()
        queueChanged()
        if hasCuedSong, let c = cued {
            cued = (c.track, sec, c.since == nil ? nil : Date())
            refreshNowPlaying()
            return
        }
        if let item = activeDeck.currentItem, pendingSeek[ObjectIdentifier(item)] != nil {
            // Still on its way to where it starts: it starts here instead. A seek of its own would
            // be undone once the song is ready.
            diag(String(format: "seek to %.0fs while loading: it starts there", sec))
            pendingSeek[ObjectIdentifier(item)] = sec
            seekToStart(item, on: activeDeck)
            refreshNowPlaying()
            return
        }
        let target = CMTime(seconds: sec, preferredTimescale: 1000)
        if let item = activeDeck.currentItem { guessesPlace(item) }
        activeDeck.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            DispatchQueue.main.async { self?.refreshNowPlaying() }
        }
    }

    private func load(url: URL, on deck: AVPlayer, songId: String?, at position: Double?) {
        // A stored song plays from its file (#616); otherwise stream it while it downloads.
        var source = url
        if let songId, let hit = trackCache.file(for: songId) {
            source = hit.url
            diag("cache: playing \(songId) from the phone (\(hit.version))")
        } else {
            if url.isFileURL, let t = currentTrack, t.id == songId { source = t.url } // stored file was removed
            if let songId { diag("cache: streaming \(songId) (not stored yet)") }
        }
        // The app's sign-in goes with it: the web view's cookie gets to the player when iOS sees fit.
        let own = source.isFileURL ? nil : signIn?.cookie
        openedWith = own?.value
        // A stored one is looked through first, which takes a few milliseconds. Without that the
        // player guesses its places in most FLACs and many MP3s: after a jump its clock is off by
        // up to half a second and more, for the lyrics and the visualizers as well.
        let options: [String: Any]? = source.isFileURL ? [AVURLAssetPreferPreciseDurationAndTimingKey: true] : own.map { [AVURLAssetHTTPCookiesKey: [$0]] }
        let item = AVPlayerItem(asset: AVURLAsset(url: source, options: options))
        // A new item can reuse a freed one's address: forget any failure recorded under it.
        if failedItems.count > 64 { failedItems.removeAll() }
        failedItems.remove(ObjectIdentifier(item))
        if guessed.count > 64 { guessed.removeAll() }
        guessed.remove(ObjectIdentifier(item))
        pendingSeek.removeValue(forKey: ObjectIdentifier(item))
        if deck === activeDeck { startedAt = nil }
        let further = (position ?? 0) > 0.5
        if further {
            // Seek after the item is ready; an immediate seek right after
            // replaceCurrentItem is known to wedge some streaming items. Silent until
            // it's there: the song's first moment was heard, and then the jump.
            pendingSeek[ObjectIdentifier(item)] = position
            deck.isMuted = true
        }
        deck.replaceCurrentItem(with: item)
        if !further { deck.isMuted = false }
        if deck === activeDeck { reachedEnd = false }
        observe(item: item, on: deck, songId: songId)
    }

    /// Takes a song that is ready to where it starts, and lets it be heard there.
    private func seekToStart(_ item: AVPlayerItem, on deck: AVPlayer) {
        guard item.status == .readyToPlay, let pos = pendingSeek[ObjectIdentifier(item)] else { return }
        guessesPlace(item)
        deck.seek(to: CMTime(seconds: pos, preferredTimescale: 1000),
                  toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak item, weak deck] _ in
            DispatchQueue.main.async {
                // Moved again meanwhile: that seek ends it.
                guard let self, let item, let deck, self.pendingSeek[ObjectIdentifier(item)] == pos else { return }
                self.pendingSeek.removeValue(forKey: ObjectIdentifier(item))
                if deck.currentItem === item { deck.isMuted = false }
                self.refreshNowPlaying()
            }
        }
    }

    /// Streams that were jumped in. The player works out where that is from the file's size:
    /// from then on its clock can be off by half a second. A stored song's never is (see `load`).
    private var guessed: Set<ObjectIdentifier> = []
    private func guessesPlace(_ item: AVPlayerItem) {
        if (item.asset as? AVURLAsset)?.url.isFileURL != true { guessed.insert(ObjectIdentifier(item)) }
    }

    /// The sign-in the last song loaded was asked for with.
    private var openedWith: String?
    /// Items on their way to where they start (seconds), silent until then.
    private var pendingSeek: [ObjectIdentifier: Double] = [:]
    /// Seconds the active deck has played silently (see checkMuted).
    private var mutedTicks = 0
    /// Where the web app's last play() started the song, until its next seek.
    private var startedAt: Double?

    private func observe(item: AVPlayerItem, on deck: AVPlayer, songId: String?) {
        let key = ObjectIdentifier(deck)
        if let old = endObservers[key] { NotificationCenter.default.removeObserver(old) }
        endObservers[key] = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            guard let self, deck === self.activeDeck else { return }
            self.stuckTimer?.invalidate()
            self.retryWork?.cancel()
            if self.handleEndNatively(songId: songId) { return }
            let dur = self.currentDuration() ?? self.currentMeta.durationSec ?? 0
            self.reachedEnd = true
            self.over = (Date(), self.songOver(songId ?? "", position: dur, duration: dur, reason: "ended"))
            // The page sleeps: the AI DJ's answer goes on, or that was it.
            self.refillIfNeeded(atOnce: true)
            if !self.refilling { self.listEnded() }
            self.emitStateIfChanged(force: true)
        }
        itemStatusKVO[key]?.invalidate()
        itemStatusKVO[key] = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            DispatchQueue.main.async { self?.onItemStatus(item, deck: deck) }
        }
    }

    /// The last song is over, and nothing comes from here: the page may know what's next.
    private func listEnded() {
        guard let over else { return }
        self.over = nil
        if !hasListeners("trackEnded") || !webHasQueue {
            // No web app to say so, or none that knows the queue: that was it, so don't keep showing "playing".
            wantsToPlay = false
            pausedAt = Date()
            refreshNowPlaying()
        }
        // `at`: a sleeping page hears of it when it wakes, and must not start music then.
        notifyListeners("trackEnded", data: ["songId": currentSongId ?? "", "counted": over.counted, "at": over.at.timeIntervalSince1970 * 1000])
    }

    private func onItemStatus(_ item: AVPlayerItem, deck: AVPlayer) {
        switch item.status {
        case .readyToPlay:
            seekToStart(item, on: deck)
            if deck === activeDeck { refreshNowPlaying() }
            if vizLikely { attachViz(item, on: deck) }
        case .failed:
            guard deck === activeDeck, item === activeDeck.currentItem,
                  failedItems.insert(ObjectIdentifier(item)).inserted else { return }
            let err = item.error as NSError?
            diag("item failed: \(err?.domain ?? "?") \(err?.code ?? 0) \(err?.localizedDescription ?? "")\(Self.errorLogSummary(item))")
            if #available(iOS 15.0, *), Self.isRefused(err) { return songRefused(item) }
            let fromFile = discardStoredFileIfPlaying(item, why: "item failed")
            scheduleRecovery(reason: "item failed", transient: fromFile || Self.isTransient(err))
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
            if let id = currentSongId { cantOpen.insert(id) }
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
            if #available(iOS 15.0, *), Self.isRefused(err) { return self.songRefused(item) }
            let fromFile = self.discardStoredFileIfPlaying(item, why: "failed to play to end")
            self.scheduleRecovery(reason: "failed to play to end", transient: fromFile || Self.isTransient(err))
        }
    }

    /// HTTP 401: the server doesn't take the sign-in the song was asked for with.
    private static func isRefused(_ err: NSError?) -> Bool {
        [err, err?.userInfo[NSUnderlyingErrorKey] as? NSError].contains { $0?.domain == NSURLErrorDomain && $0?.code == NSURLErrorUserAuthenticationRequired }
    }

    /// The page may have a newer sign-in: then the song is asked for again. Without one it isn't the
    /// song's fault, and the next one would be refused too: only stored songs play until somebody signs in.
    @available(iOS 15.0, *)
    private func songRefused(_ item: AVPlayerItem) {
        let with = openedWith
        Task { @MainActor in
            await settleSignIn()
            guard wantsToPlay, item === activeDeck.currentItem else { return }
            if let now = signIn?.cookie?.value, now != with {
                diag("signed in again, asking for the song once more")
                rebuildActiveItem(reason: "signed in again")
                activeDeck.play()
                armStuckTimer()
            } else if needsSignIn {
                NativeShell.tabs?.nowModel.flash("You're not signed in. Only songs on this iPhone can play.", seconds: 5)
                if skipFailedTrack(why: "not signed in") { return }
                userPause("not signed in")
                emitRemote("pause")
            } else { // signed in, and refused all the same
                scheduleRecovery(reason: "refused", transient: false)
            }
        }
    }

    private func onPath(_ up: Bool) {
        let wasUp = networkUp
        networkUp = up
        if up != wasUp { diag("network \(up ? "up" : "down")") } // it reports every change of signal too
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
        let nextTrack = track.flatMap { Track($0) }

        DispatchQueue.main.async {
            self.startCrossfade(url: url, id: nextId, track: nextTrack, meta: meta, durationMs: durationMs)
            call.resolve()
        }
    }

    private func startCrossfade(url: URL, id nextId: String?, track nextTrack: Track?,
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
            self.pushBehind(self.currentTrack)
            self.currentSongId = nextId
            self.currentTrack = nextTrack
            self.rememberArtwork(nextTrack)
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
        if case .endOfSong = sleepTimer { return } // it pauses at the end instead
        guard wantsToPlay, !isInterrupted, !reachedEnd, fade == nil, !repeatOne,
              crossfadeSec > 0, !upcoming.isEmpty,
              let current = currentSongId, autoAdvancedFrom != current,
              activeDeck.timeControlStatus == .playing,
              let duration = currentDuration() else { return }
        let pos = currentPosition()
        let remaining = duration - pos
        guard remaining <= crossfadeSec, remaining > 0.5, storedSongFirst(),
              let next = upcoming.first else { return }
        autoAdvancedFrom = current
        upcoming.removeFirst()
        diag(String(format: "auto crossfade %.1fs → %@", remaining, next.id))
        startCrossfade(url: next.url, id: next.id, track: next,
                       meta: (next.title, next.artist, next.album, next.durationSec),
                       durationMs: remaining * 1000)
        emitTrackChanged(to: next.id, from: current, position: pos, duration: duration, reason: "crossfade")
    }

    /// End of the active item. Returns true when native moved on by itself.
    private func handleEndNatively(songId: String?) -> Bool {
        let dur = currentDuration() ?? currentMeta.durationSec ?? 0
        if case .endOfSong = sleepTimer, wantsToPlay {
            // Sleep timer: the next song is loaded, paused, for the morning.
            sleepTimer = nil
            diag("sleep timer: stopped at the end of the song")
            wantsToPlay = false
            emitRemote("pause") // before trackChanged, so the web app doesn't start the next song
            if !advanceToQueued(reason: "sleep", from: songId, position: dur, duration: dur, userSkip: true) {
                _ = songOver(songId ?? "", position: dur, duration: dur, reason: "sleep")
                pausedAt = Date()
                refreshNowPlaying()
                emitStateIfChanged(force: true)
            }
            return true
        }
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

    /// Cut to the next queued track on the active deck. Automatic moves only
    /// happen while playing; a user skip also moves while paused (and stays paused).
    /// `counted`: what became of the play that ends here, when it was over before.
    private func advanceToQueued(reason: String, from songId: String?, position: Double, duration: Double,
                                 userSkip: Bool = false, counted: Bool? = nil) -> Bool {
        guard wantsToPlay || userSkip else { return false }
        var wrapped = false
        // Nothing ahead, or nothing ahead that can play.
        if upcoming.isEmpty || !storedSongFirst(), repeatMode == "all", let cur = currentTrack, !behind.isEmpty {
            // Repeat all with no web app to send the next lap: start over from the top.
            // Each song once, in order (a web app's repeat-all `previous` repeats the list).
            var seen: Set<String> = [cur.id], lap: [Track] = []
            for t in behind where seen.insert(t.id).inserted { lap.append(t) }
            let rest = upcoming.filter { seen.insert($0.id).inserted } // not stored: they come round again
            let next = Array(lap.reversed()) + [cur] + rest
            // Nothing in it is on the phone either: stay here, with Back and Up next as they are.
            guard !storedOnly || next.contains(where: { trackCache.has($0.id) }) else {
                diag("repeat-all: only stored songs can play, and none of it is")
                return false
            }
            upcoming = next
            behind = []
            wrapped = true
            diag("repeat-all: from the top (\(upcoming.count) songs)")
        }
        guard storedSongFirst(), let next = upcoming.first else { return false }
        upcoming.removeFirst()
        diag("\(reason) → \(next.id)")
        // The lap's last song is already at its end: not behind the first one too.
        if !wrapped { pushBehind(currentTrack) }
        cut(to: next)
        emitTrackChanged(to: next.id, from: songId ?? "", position: position, duration: duration, reason: reason, counted: counted)
        return true
    }

    /// Load `t` on the active deck as the current track; plays if the user wants playback.
    private func cut(to t: Track) {
        // Nothing is loaded and nothing plays: the next one is shown the same way.
        if hasCuedSong, !wantsToPlay {
            placeAt = Date()
            show(t, at: 0)
            return emitStateIfChanged(force: true)
        }
        cued = nil
        cancelFade(promoteIncoming: true)
        retryWork?.cancel()
        currentSongId = t.id
        currentTrack = t
        currentMeta = (t.title, t.artist, t.album, t.durationSec)
        retriesLeft = retryBudget
        lastPlayingPosition = 0
        autoAdvancedFrom = nil
        load(url: t.url, on: activeDeck, songId: t.id, at: nil)
        activeDeck.volume = 1.0
        if wantsToPlay && !isInterrupted {
            activeDeck.play()
            armStuckTimer()
        } else {
            activeDeck.pause()
            pausedAt = Date()
        }
        refreshNowPlaying()
        emitStateIfChanged(force: true)
    }

    private func pushBehind(_ t: Track?) {
        guard let t else { return }
        behind.insert(t, at: 0)
        if behind.count > maxBehind { behind.removeLast(behind.count - maxBehind) }
    }

    // MARK: - Native Next / Back (rev 5, #577)

    /// Lock-screen Next: move to the next queued track. False = nothing queued here.
    private func skipNext() -> Bool {
        guard activeDeck.currentItem != nil || hasCuedSong else { return false }
        let pos = place
        let dur = currentDuration() ?? currentMeta.durationSec ?? 0
        // A song that is only shown wasn't heard since the app started, or on another device: no play of it.
        let shown = hasCuedSong
        if shown { playLeft() }
        return advanceToQueued(reason: "skip", from: currentSongId, position: pos, duration: dur, userSkip: true, counted: shown ? countsPlays : nil)
    }

    /// Next, and native has nothing to go to. The page knows what comes. While it sleeps the AI DJ is
    /// asked from here, and the music goes on with its first song (refilled).
    private func nextWithNothingAhead() {
        guard skipsNatively, wantsToPlay, let id = currentSongId else { return emitRemote("next") }
        refillIfNeeded(atOnce: true)
        guard refilling else { return emitRemote("next") }
        diag("next on the last song: waiting for the AI DJ")
        nextAfter = (id, Date())
    }

    /// Lock-screen Back: restart the song past its first seconds, else go back a song.
    private func skipBack() -> Bool {
        guard activeDeck.currentItem != nil || hasCuedSong else { return false }
        let pos = place
        if pos > restartThresholdSec {
            diag("remote previous: restart")
            autoAdvancedFrom = nil
            seek(to: 0)
            notifyListeners("remoteCommand", data: ["command": "seek", "positionSec": 0])
            return true
        }
        // Not to one the phone can't open (a WMA file): it only bounces forward again.
        while let b = behind.first, cantOpen.contains(b.id) { behind.removeFirst() }
        if storedOnly {
            while let b = behind.first, !trackCache.has(b.id) { behind.removeFirst() }
        }
        guard let prev = behind.first, let cur = currentTrack else {
            // The first song: Back starts it again (nothing before it to go to).
            diag("previous: first song, restarting it")
            autoAdvancedFrom = nil
            seek(to: 0)
            notifyListeners("remoteCommand", data: ["command": "seek", "positionSec": 0])
            return true
        }
        let dur = currentDuration() ?? currentMeta.durationSec ?? 0
        behind.removeFirst()
        upcoming.insert(cur, at: 0)
        diag("previous → \(prev.id)")
        cut(to: prev)
        emitTrackChanged(to: prev.id, from: cur.id, position: pos, duration: dur, reason: "previous")
        return true
    }

    // MARK: - Like (#617)

    private func setLikedFromJS(_ id: String, _ liked: Bool) {
        // A tap that isn't saved yet wins over what JS last knew.
        guard outbox.waitingLike(id) == nil else { return }
        likedById[id] = liked
        if id == currentSongId { refreshLikeCommand() }
    }

    private func onRemoteLike() -> MPRemoteCommandHandlerStatus {
        guard let id = currentSongId, !id.isEmpty else { return .noActionableNowPlayingItem }
        setLike(id, liked: !(isLiked(id) ?? false), title: currentMeta.title, artist: currentMeta.artist)
        return .success
    }

    /// Lock screen and native screens. The web app saves it (and acks) when it is there; the
    /// Outbox keeps it until then, and sends it itself when no page does. The caller says which
    /// state it wants: native doesn't know the liked state of songs it never queued.
    func setLike(_ id: String, liked: Bool, title: String, artist: String) {
        likedById[id] = liked
        if id == currentSongId { refreshLikeCommand() }
        let seq = outbox.add(liked ? .star(songId: id) : .unstar(songId: id))
        if hasListeners("remoteLike") {
            let p = PendingLike(seq: seq, songId: id, liked: liked, title: title, artist: artist)
            pendingLikes.removeAll { $0.songId == id }
            pendingLikes.append(p)
            if pendingLikes.count > 50 { pendingLikes.removeFirst(pendingLikes.count - 50) }
            diag("\(liked ? "like" : "unlike") \(id) (#\(p.seq))")
            notifyListeners("remoteLike", data: p.dict)
        } else {
            diag("\(liked ? "like" : "unlike") \(id) saved to send later (\(outbox.items.count) waiting)")
            flushOutbox()
        }
    }

    private func refreshLikeCommand() {
        MPRemoteCommandCenter.shared().likeCommand.isActive = currentSongId.flatMap { isLiked($0) } ?? false
    }

    /// What the web app or a tap said last, else the user's Liked songs list.
    private func isLiked(_ id: String) -> Bool? {
        likedById[id] ?? userLiked.map { $0.contains(id) }
    }

    func knownLikes(_ ids: [String]) {
        userLiked = Set(ids)
        refreshLikeCommand()
    }

    /// Keep the liked map to songs native can still reach.
    private func trimLiked() {
        guard likedById.count > 500 else { return }
        var keep = Set(upcoming.map(\.id) + behind.map(\.id) + pendingLikes.map(\.songId))
        if let id = currentSongId { keep.insert(id) }
        likedById = likedById.filter { keep.contains($0.key) }
    }

    /// AVPlayer's last access-error entry (HTTP status, host), for diagnostics.
    private static func errorLogSummary(_ item: AVPlayerItem) -> String {
        guard let e = item.errorLog()?.events.last else { return "" }
        let host = e.uri.flatMap { URL(string: $0)?.host } ?? "?"
        return " [http=\(e.errorStatusCode) \(e.errorDomain) \(e.errorComment ?? "") host=\(host)]"
    }

    private func emitTrackChanged(to: String, from: String, position: Double, duration: Double, reason: String, counted: Bool? = nil) {
        let counted = counted ?? songOver(from, position: position, duration: duration, reason: reason)
        changedAt = Date()
        // A song played on (not Back, not an error): counts toward the AI DJ's drip.
        if reason != "previous", reason != "error", reason != "repeat" { playedSinceDrip += 1 }
        defer { refillIfNeeded(); dripIfNeeded() }
        notifyListeners("trackChanged", data: [
            "songId": to,
            "previousSongId": from,
            "previousPositionSec": position,
            "previousDurationSec": duration,
            "reason": reason,
            // Native counts this song for the AI DJ's drip: the web app, catching up later,
            // must not count it again and drip a second pick.
            "nativeDrips": !webAppActive,
            "counted": counted,
        ])
    }

    // MARK: - Plays

    /// Native counts the plays and the outbox sends them. Not the web page: on a locked phone it
    /// sleeps, or is killed with what it hadn't read yet, and without signal its requests are lost.
    private var countsPlays: Bool {
        guard #available(iOS 15.0, *) else { return false } // no sign-in of its own there, to send them with
        return !(pageCounts && hasListeners("trackChanged"))
    }

    /// `over`: why it ended, when it has.
    private func listen(_ t: Track, position: Double, duration: Double, over reason: String? = nil) -> Outbox.Listen {
        // Heard to its end it always counts: a crossfade starts before that, and a stream may not know its length.
        let toItsEnd = reason != nil && reason != "skip"
        let counts = toItsEnd || PlayRule.counts(positionSec: position, durationSec: duration,
                                                 thresholdPercent: AIDJPreferences.onThisPhone?[.countAfter] ?? 50)
        return Outbox.Listen(songId: t.id, title: t.title, artist: t.artist, album: t.album, positionSec: position,
                             durationSec: duration, counts: counts, skipped: reason == "skip", genre: t.genre, source: t.source)
    }

    /// Every second: from the moment it counts, the song playing is kept as a play, however it ends.
    private func notePlaying() {
        guard countsPlays, activeDeck.timeControlStatus == .playing, let t = currentTrack else { return }
        outbox.playing(listen(t, position: currentPosition(), duration: currentDuration() ?? t.durationSec ?? 0))
    }

    /// Something else was picked. The song that played counts if it had got that far.
    private func playLeft() {
        outbox.playOver()
        flushOutbox()
    }

    /// Song `id` is over, `position` seconds in. True: the play is taken care of here, the web page
    /// must not record it too.
    private func songOver(_ id: String, position: Double, duration: Double, reason: String) -> Bool {
        guard countsPlays else { return false }
        // An error, or Back in the first seconds: nothing was heard, unless it had counted already.
        guard reason != "error", reason != "previous",
              let t = ([currentTrack].compactMap { $0 } + behind + upcoming).first(where: { $0.id == id }) else {
            playLeft()
            return true
        }
        outbox.played(listen(t, position: position, duration: duration, over: reason))
        diag("play: \(id) \(Int(position))s of \(Int(duration))s, \(reason) (\(outbox.items.count) to send)")
        flushOutbox()
        return true
    }

    /// Next in the web page. It starts another song with play(), so it says first that this one was
    /// skipped. `counted` false: the page has to record it itself.
    @objc func songSkipped(_ call: CAPPluginCall) {
        let id = call.getString("songId") ?? ""
        DispatchQueue.main.async {
            guard !id.isEmpty, id == self.currentSongId, self.activeDeck.currentItem != nil else {
                // Native had just moved on from it by itself, and counted it then.
                return call.resolve(["counted": self.countsPlays && !id.isEmpty && self.behind.first?.id == id && self.activeDeck.currentItem != nil])
            }
            let duration = self.currentDuration() ?? self.currentMeta.durationSec ?? 0
            call.resolve(["counted": self.songOver(id, position: self.currentPosition(), duration: duration, reason: "skip")])
        }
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
                self.saveQueue(leaving: true) // iOS may stop the app before it ends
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
            if self.wantsToPlay { self.activateSession("media services reset") }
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
            if let self, self.djRemote("play") { return .success }
            guard let self else { return .commandFailed }
            if self.takeOver() { return .success }
            // A cued song is started by its own command: a plain play first would load it twice.
            if !self.hasCuedSong { self.emitRemote("play") }
            self.userPlay("remote play"); return .success
        }
        c.pauseCommand.isEnabled = true
        c.pauseCommand.addTarget { [weak self] _ in
            if let self, self.djRemote("pause") { return .success }
            self?.emitRemote("pause"); self?.userPause("remote pause"); return .success
        }
        c.togglePlayPauseCommand.isEnabled = true
        c.togglePlayPauseCommand.addTarget { [weak self] _ in
            if let self, self.djRemote("toggle") { return .success }
            guard let self else { return .commandFailed }
            if self.wantsToPlay {
                self.emitRemote("pause"); self.userPause("remote toggle")
            } else if !self.takeOver() {
                if !self.hasCuedSong { self.emitRemote("play") }
                self.userPlay("remote toggle")
            }
            return .success
        }
        // Next/Back run natively (JS is suspended while locked) and are reported as
        // trackChanged; JS gets the plain command when native has nowhere to go.
        c.nextTrackCommand.isEnabled = true
        c.nextTrackCommand.addTarget { [weak self] _ in
            if let self, self.djRemote("next") { return .success }
            guard let self else { return .commandFailed }
            if !(self.skipsNatively && self.skipNext()) { self.nextWithNothingAhead() }
            return .success
        }
        c.previousTrackCommand.isEnabled = true
        c.previousTrackCommand.addTarget { [weak self] _ in
            if let self, self.djRemote("previous") { return .success }
            guard let self else { return .commandFailed }
            if !(self.skipsNatively && self.skipBack()) { self.emitRemote("previous") }
            return .success
        }
        c.likeCommand.isEnabled = true
        c.likeCommand.localizedTitle = "Like"
        c.likeCommand.localizedShortTitle = "Like"
        c.likeCommand.addTarget { [weak self] _ in
            if let self, self.djRemote("like") { return .commandFailed }
            return self?.onRemoteLike() ?? .commandFailed
        }
        c.changePlaybackPositionCommand.isEnabled = true
        c.changePlaybackPositionCommand.addTarget { [weak self] e in
            guard let self, let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            if self.djRemote("seek") { return .commandFailed }
            self.seek(to: e.positionTime)
            self.notifyListeners("remoteCommand", data: ["command": "seek", "positionSec": e.positionTime])
            return .success
        }
    }

    /// Full rewrite each time (cheap): elapsed + rate let the lock screen run its
    /// own scrubber and show the right play/pause button between updates.
    private func refreshNowPlaying() {
        if djController != nil { return } // the DJ screen owns Now Playing while it's open
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: currentMeta.title,
            MPMediaItemPropertyArtist: currentMeta.artist,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: place,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyPlaybackRate: activeDeck.timeControlStatus == .playing ? 1.0 : 0.0,
        ]
        if let album = currentMeta.album { info[MPMediaItemPropertyAlbumTitle] = album }
        if let d = currentDuration() ?? currentMeta.durationSec { info[MPMediaItemPropertyPlaybackDuration] = d }
        if let art = artworkItem(for: currentSongId) { info[MPMediaItemPropertyArtwork] = art }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = wantsToPlay && !isInterrupted ? .playing : .paused
        refreshLikeCommand()
        // The next song's cover too, so a locked crossfade shows it straight away.
        rememberArtwork(upcoming.first)
        loadArtwork(upcoming.first?.id)
    }

    // MARK: - Song cache (rev 8)

    /// Tell the downloader what plays now and next (cheap; it replans only on change).
    private func refreshCache() {
        let item = { (t: Track) in
            NativeTrackCache.Item(id: t.id, url: t.url, durationSec: t.durationSec, title: t.title, artist: t.artist,
                                  album: t.album, artworkUrl: t.artworkUrl)
        }
        // While a streamed song starts or buffers, downloads wait (they'd compete for bandwidth).
        // Set before the update, so its replan already sees it.
        let streaming = (activeDeck.currentItem?.asset as? AVURLAsset).map { !$0.url.isFileURL } ?? false
        trackCache.setHeld(streaming && wantsToPlay && (activeDeck.timeControlStatus != .playing || currentPosition() < 8))
        trackCache.update(current: currentTrack.map(item), upcoming: upcoming.prefix(6).map(item))
    }

    /// The active item played from a stored file and failed: delete the file so the
    /// recovery streams the song instead. True when that happened.
    private func discardStoredFileIfPlaying(_ item: AVPlayerItem, why: String) -> Bool {
        guard let url = (item.asset as? AVURLAsset)?.url, url.isFileURL, let id = currentSongId else { return false }
        trackCache.discard(id, why: why)
        return true
    }

    private func pushCacheConditions() {
        for cache in ServerChoice.demo == nil ? [homeCache] : [homeCache, demoCache] {
            cache.setConditions(.init(network: networkKind, lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled))
        }
    }

    @objc private func onPowerStateChange(_ n: Notification) {
        DispatchQueue.main.async { self.pushCacheConditions() }
    }

    /// Downloads use the session's cookie, like the stream requests: the app's own, or until it is
    /// signed in the web view's.
    /// `then` runs on the main thread once the cookie is handed to the downloader.
    private func refreshCookies(then: @escaping () -> Void = {}) {
        if let own = signIn?.cookie {
            let header = HTTPCookie.requestHeaderFields(with: [own])["Cookie"]
            lastCookieHeader = header
            trackCache.setCookieHeader(header)
            return DispatchQueue.main.async(execute: then)
        }
        // Before anything is queued (the native tab at launch) the app's own server is the host.
        // A stored song's URL is a file (no host): use the first web URL, else the app's own server.
        let web = ([currentTrack?.url] + upcoming.prefix(5).map { Optional($0.url) } + [ServerChoice.start])
            .compactMap { $0 }.first { !$0.isFileURL && $0.host != nil }
        guard let host = web?.host else { return then() }
        let matches = { (c: HTTPCookie) -> Bool in
            let d = c.domain.hasPrefix(".") ? String(c.domain.dropFirst()) : c.domain
            return host == d || host.hasSuffix("." + d)
        }
        let apply = { [weak self] (cookies: [HTTPCookie]) in
            var mine = cookies.filter(matches)
            if mine.isEmpty { mine = (HTTPCookieStorage.shared.cookies ?? []).filter(matches) }
            let header = HTTPCookie.requestHeaderFields(with: mine)["Cookie"]
            self?.lastCookieHeader = header
            self?.trackCache.setCookieHeader(header)
            DispatchQueue.main.async(execute: then)
        }
        if let store = bridge?.webView?.configuration.websiteDataStore.httpCookieStore {
            store.getAllCookies(apply)
        } else {
            apply([])
        }
    }

    /// The server doesn't take the app's sign-in any more: somebody has to sign in again.
    private var needsSignIn: Bool { if case .needsSignIn? = signIn?.state { return true }; return false }
    /// Only stored songs can play.
    private var storedOnly: Bool { networkKind == .offline || needsSignIn }

    /// About to move on while only stored songs can play: bring the first one to the front. The ones it
    /// passes stay queued behind it, for when the signal is back. False when nothing ahead can play.
    private func storedSongFirst() -> Bool {
        guard storedOnly, !upcoming.isEmpty else { return true }
        guard let i = upcoming.firstIndex(where: { trackCache.has($0.id) }) else { return false }
        if i > 0 {
            upcoming.insert(upcoming.remove(at: i), at: 0)
            listAt = Date() // in the old order the ones passed over would count as played
            diag("\(networkKind == .offline ? "offline" : "not signed in"): passed over \(i) songs not stored")
        }
        return true
    }

    // MARK: - Offline mode (rev 9)

    private var offlineController: UIViewController?

    /// `auto`: the page's stand-in asks as it loads, not somebody who taps its button.
    @objc func openOffline(_ call: CAPPluginCall) {
        let auto = call.getBool("auto") ?? false
        Task { @MainActor in
            // Offline the error page can ask before the shell is installed: give it a moment.
            if #available(iOS 15.0, *) {
                for _ in 0..<10 where NativeShell.tabs == nil {
                    try? await Task.sleep(nanoseconds: 200_000_000)
                }
            }
            guard #available(iOS 15.0, *) else { return call.reject("Offline mode needs iOS 15") }
            // In the native shell the stored songs are a tab.
            if let tabs = NativeShell.tabs {
                if Connection.shared.showSongsOnce() || !auto {
                    tabs.showSongsOnPhone(byItself: auto)
                    self.diag("offline: showing stored songs (\(self.trackCache.totals().count))")
                }
                return call.resolve()
            }
            guard self.offlineController == nil, let host = self.bridge?.viewController else { return call.resolve() }
            let cache = self.trackCache
            let model = OfflineModel(now: NowModel(player: self), load: { cache.storedSongs() }, totals: { cache.totals() })
            model.player = self
            let vc = OfflineHostingController(model: model)
            model.onRetry = { [weak self, weak vc, weak model] in
                model?.shutdown()
                vc?.dismiss(animated: true)
                self?.offlineController = nil
                self?.diag("offline: back to the app")
                self?.reloadServerPage()
            }
            self.offlineController = vc
            host.present(vc, animated: true)
            self.diag("offline: opened (\(model.totals.count) songs stored)")
            call.resolve()
        }
    }

    /// "Try again" on offline.html.
    @objc func reloadApp(_ call: CAPPluginCall) {
        Task { @MainActor in
            if #available(iOS 15.0, *) { Connection.shared.tryAgain() } else { self.reloadServerPage() }
            call.resolve()
        }
    }

    /// Load the server's page again.
    func reloadWebApp() {
        guard #available(iOS 15.0, *) else { return reloadServerPage() }
        Task { @MainActor in Connection.shared.loadPage() }
    }

    func storedSongs() -> [NativeTrackCache.StoredSong] { trackCache.storedSongs() }

    func storedTotals() -> TrackStore.Totals { trackCache.totals() }

    private func reloadServerPage() {
        guard let url = ServerChoice.start else { return }
        bridge?.webView?.load(URLRequest(url: url))
    }

    // MARK: - Logs while no page listens (rev 9)

    /// Diagnostics sent while no page was listening (offline, or before the page loaded).
    private var pendingDiagnostics: [(at: Date, message: String, position: Double, songId: String)] = []

    public override func addListener(_ call: CAPPluginCall) {
        super.addListener(call)
        guard call.getString("eventName") == "diagnostic" else { return }
        // Capacitor calls this off the main thread; the buffer belongs to the main thread.
        DispatchQueue.main.async {
            let pending = self.pendingDiagnostics
            self.pendingDiagnostics.removeAll()
            let f = DateFormatter()
            f.dateFormat = "HH:mm:ss"
            for d in pending {
                self.notifyListeners("diagnostic", data: ["message": "[earlier \(f.string(from: d.at))] \(d.message)",
                                                          "positionSec": d.position, "songId": d.songId])
            }
        }
    }

    // MARK: - Visualizer (rev 7)

    @objc func setVisualizer(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        let fps = min(max(call.getDouble("fps") ?? 60, 10), 60)
        let offsetMs = call.getDouble("offsetMs")
        DispatchQueue.main.async {
            if let offsetMs { self.vizOffsetSec = max(-0.5, min(1, offsetMs / 1000)) }
            self.vizWeb = enabled
            self.vizFps = fps
            self.applyViz()
            self.diag("visualizer \(enabled ? "on" : "off") fps=\(Int(fps)) offset=\(Int(self.vizOffsetSec * 1000))ms " +
                      "latency=\(Int(AVAudioSession.sharedInstance().outputLatency * 1000))ms frames=\(self.vizFramesSent)")
            call.resolve()
        }
    }

    /// The sound for a visualizer scene; nil stops it (only for the one that asked last).
    func setSceneFeed(_ owner: AnyObject, _ feed: ((SceneSound) -> Void)?) {
        let id = ObjectIdentifier(owner)
        if let feed { vizScene = (id, feed) } else if vizScene?.owner == id { vizScene = nil } else { return }
        vizRingA.forgetPlace()
        vizRingB.forgetPlace()
        applyViz()
    }

    /// What there is for a scene right now.
    private func sceneSound(delay: Double) -> SceneSound {
        // While songs blend, the one that is heard is the louder one, not yet the new one.
        let sounding = [deckA, deckB].filter { $0.timeControlStatus == .playing }.max { $0.volume < $1.volume }
        let deck = sounding ?? activeDeck
        guard wantsToPlay, sounding != nil, let item = deck.currentItem else {
            return SceneSound(song: deck.currentItem.map(ObjectIdentifier.init), position: currentPosition(), playing: false)
        }
        let own = deck === activeDeck, at = own ? currentPosition() : item.currentTime().seconds
        var s = SceneSound(song: ObjectIdentifier(item), position: at.isFinite ? at : 0, playing: true, isShown: own)
        s.file = { [weak self, weak item] in
            if let url = (item?.asset as? AVURLAsset)?.url, url.isFileURL { return url }
            // Streamed so far, and on the phone by now. Where the player only guesses its place,
            // listening in on it is more exact, but over AirPlay that isn't possible.
            guard own, let self, let item, !self.guessed.contains(ObjectIdentifier(item)) || Self.onAirPlay else { return nil }
            return self.currentSongId.flatMap { self.trackCache.file(for: $0)?.url }
        }
        s.tap = { [weak self] in
            guard let self else { return nil }
            let ring = deck === self.deckA ? self.vizRingA : self.vizRingB
            return ring.hear(2048, at: at, delaySec: delay).map { ($0.window, $0.fresh, ring.sampleRate) }
        }
        return s
    }

    /// How the tap and the speaker lie apart, for the log.
    func tapReport() -> String {
        let session = AVAudioSession.sharedInstance()
        let to = session.currentRoute.outputs.first?.portType.rawValue ?? "?"
        return "tap \((activeDeck === deckA ? vizRingA : vizRingB).aheadReport), iOS says \(Int(session.outputLatency * 1000)) + \(Int(session.ioBufferDuration * 1000)) ms to \(to)"
    }

    /// The file of a song that is on the phone.
    func storedFile(_ id: String) -> URL? { trackCache.file(for: id)?.url }

    /// One line for the log, from a native screen.
    func note(_ text: String) { diag(text) }

    /// Runs the tap and the frame timer while the web or a native visualizer wants it.
    private func applyViz() {
        vizTimer?.invalidate()
        vizTimer = nil
        let native = vizNative != nil || vizScene != nil
        let was = vizEnabled
        vizEnabled = vizWeb || native
        vizRingA.wanted = vizEnabled
        vizRingB.wanted = vizEnabled
        if vizEnabled != was {
            diag("visualizer \(vizEnabled ? "on (\(vizNative != nil ? "paint" : vizScene != nil ? "scene" : "web"))" : "off")")
        }
        guard vizEnabled else { return }
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.vizUsedKey)
        // A tap stays on its item until the item is replaced; new items get one only while enabled.
        for deck in [deckA, deckB] {
            if let item = deck.currentItem, item.status == .readyToPlay { attachViz(item, on: deck) }
        }
        let t = Timer(timeInterval: 1 / (native ? 60 : vizFps), repeats: true) { [weak self] _ in self?.emitVizFrame() }
        RunLoop.main.add(t, forMode: .common)
        vizTimer = t
    }

    private static var onAirPlay: Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .airPlay }
    }

    private func attachViz(_ item: AVPlayerItem, on deck: AVPlayer) {
        guard item.audioMix == nil else { return }
        // AirPlay plays on the receiver: there is no sound to hand out here.
        guard !Self.onAirPlay || vizEnabled else { return }
        let ring = deck === deckA ? vizRingA : vizRingB
        guard let mix = VizTap.audioMix(for: item, ring: ring) else {
            diag("visualizer: no audio track to tap")
            return
        }
        let at = CMTimeGetSeconds(item.currentTime())
        let sounding = deck.timeControlStatus == .playing && at > 0.3
        let clock = item.timebase
        let t0 = CACurrentMediaTime(), m0 = clock.map { CMTimeGetSeconds(CMTimebaseGetTime($0)) } ?? 0
        item.audioMix = mix
        guard sounding, let clock else { return }
        // Mid-song: note how much the song's clock slipped and how long the tap took to get
        // sound, so a click someone hears can be told from the log.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self, weak item, weak deck] in
            guard let self, let item, let deck, deck.currentItem === item, deck.timeControlStatus == .playing else { return }
            let slip = (CACurrentMediaTime() - t0) - (CMTimeGetSeconds(CMTimebaseGetTime(clock)) - m0)
            let first = ring.firstSound.map { Int(($0 - t0) * 1000) }
            self.diag(String(format: "visualizer: joined the song at %.1fs, clock slipped %.0f ms, first sound after %@", at, slip * 1000,
                             first.map { "\($0) ms" } ?? "nothing yet"))
        }
    }

    private func emitVizFrame() {
        // hasListeners: a reloaded page has no listener until its visualizer opens again.
        let toWeb = vizWeb && hasListeners("audioFrame")
        guard vizEnabled, toWeb || vizNative != nil || vizScene != nil,
              UIApplication.shared.applicationState == .active else { return }
        // Paused: the native screen still gets silence, so its shapes settle.
        guard wantsToPlay else {
            vizNative?([], 0)
            vizScene?.feed(sceneSound(delay: 0))
            return
        }
        let session = AVAudioSession.sharedInstance()
        let delay = session.outputLatency + session.ioBufferDuration + vizOffsetSec
        for i in 0..<vizWindow.count { vizWindow[i] = 0 }
        var sampleRate = 0.0
        for (deck, ring) in [(deckA, vizRingA), (deckB, vizRingB)] where deck.timeControlStatus == .playing {
            if ring.mix(into: &vizWindow, gain: deck.volume, delaySec: delay) {
                sampleRate = max(sampleRate, ring.sampleRate)
            }
        }
        vizNative?(sampleRate > 0 ? vizWindow : [], sampleRate)
        if let scene = vizScene { scene.feed(sceneSound(delay: delay)) }
        guard sampleRate > 0, toWeb else { return }
        vizFramesSent += 1
        notifyListeners("audioFrame", data: ["sr": sampleRate, "pcm": VizTap.encode(vizWindow)])
    }

    // MARK: - Native DJ (proof of concept)

    /// The DJ screen while it's open; lock-screen commands go to it, not the AVPlayer.
    private var djController: UIViewController?
    private var djHandler: ((String) -> Void)?

    /// While the DJ is open the lock screen shows only what works there: play/pause
    /// and Next (mix to the other deck). Like, Back and seeking come back on close.
    private func showDJCommands(_ open: Bool) {
        let c = MPRemoteCommandCenter.shared()
        c.likeCommand.isEnabled = !open
        c.previousTrackCommand.isEnabled = !open
        c.changePlaybackPositionCommand.isEnabled = !open
        diag(open ? "lock screen: DJ controls (play, pause, mix)" : "lock screen: player controls")
    }

    /// Hands a lock-screen command to the DJ screen. True when the DJ took it.
    private func djRemote(_ command: String) -> Bool {
        guard let h = djHandler else { return false }
        h(command)
        return true
    }

    @objc func openDJ(_ call: CAPPluginCall) {
        guard let origin = call.getString("origin").flatMap(URL.init(string:)) else {
            return call.reject("missing/invalid origin")
        }
        Task { @MainActor in
            guard #available(iOS 15.0, *) else { return call.reject("Native DJ needs iOS 15") }
            guard self.djController == nil, let host = self.bridge?.viewController else { return call.resolve() }
            if self.wantsToPlay {
                self.userPause("dj opened")
                self.emitRemote("pause")
            }
            let model = DJModel(origin: origin, webView: self.bridge?.webView)
            let vc = DJHostingController(model: model)
            model.onClose = { [weak self, weak vc, weak model] in
                model?.shutdown()
                vc?.dismiss(animated: true)
                guard let self else { return }
                self.djHandler = nil
                self.djController = nil
                self.diag("dj closed")
                self.showDJCommands(false)
                self.refreshNowPlaying()
            }
            self.djHandler = { [weak model] cmd in
                Task { @MainActor in _ = model?.remote(cmd) }
            }
            self.djController = vc
            self.showDJCommands(true)
            host.present(vc, animated: true)
            self.diag("dj opened")
            call.resolve()
        }
    }

    /// The DJ Lab, from the Library. The music goes on until a set begins.
    @available(iOS 15.0, *)
    @MainActor
    func openLab() {
        guard djController == nil, let origin = serverOrigin, let host = NativeShell.tabs ?? bridge?.viewController, host.presentedViewController == nil else { return }
        let model = LabModel(origin: origin) { [weak self] in self?.diag($0) }
        let vc = model.screen()
        model.onBegin = { [weak self, weak vc, weak model] in
            guard let self, self.djController == nil else { return }
            if self.wantsToPlay {
                self.userPause("lab set")
                self.emitRemote("pause")
            }
            self.djHandler = { cmd in Task { @MainActor in model?.remote(cmd) } }
            self.djController = vc
            self.showDJCommands(true)
        }
        model.onClose = { [weak self, weak vc, weak model] in
            model?.shutdown()
            // From below: over it there is still the question whether to end the set.
            vc?.presentingViewController?.dismiss(animated: true)
            guard let self, self.djController != nil else { return }
            self.djHandler = nil
            self.djController = nil
            self.showDJCommands(false)
            self.refreshNowPlaying()
        }
        host.present(vc, animated: true)
    }

    var isOnCellular: Bool { networkKind == .cellular }

    /// The song's own file, when it is on the phone: not a smaller copy of it.
    func storedOriginal(_ id: String) -> URL? { trackCache.file(for: id).flatMap { $0.version == "original" ? $0.url : nil } }

    // MARK: - Artwork (#621)

    /// Cover-art URL per song id, from the tracks JS sends (play, setQueue, crossfadeTo).
    private var artworkUrlById: [String: URL] = [:]
    private let artworkCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 20
        return c
    }()
    private var artworkLoading = Set<String>()
    /// Failed once this session: don't ask again (missing art, or the image didn't decode).
    private var artworkFailed = Set<String>()
    /// The MPMediaItemArtwork for the current song, reused across Now Playing rewrites.
    private var currentArtwork: (id: String, item: MPMediaItemArtwork)?

    private func rememberArtwork(_ t: Track?) {
        guard let t, let url = t.artworkUrl else { return }
        artworkUrlById[t.id] = url
        if artworkUrlById.count > 800 {
            var keep = Set(upcoming.map(\.id) + behind.map(\.id))
            if let id = currentSongId { keep.insert(id) }
            keep.insert(t.id)
            artworkUrlById = artworkUrlById.filter { keep.contains($0.key) }
        }
    }

    private func artworkItem(for id: String?) -> MPMediaItemArtwork? {
        guard let id, !id.isEmpty else { return nil }
        if let c = currentArtwork, c.id == id { return c.item }
        guard let img = artworkCache.object(forKey: id as NSString) else {
            loadArtwork(id)
            return nil
        }
        let item = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
        currentArtwork = (id, item)
        return item
    }

    /// Fetch a cover off the main thread (session cookies come from the shared store,
    /// like the streams). Never blocks playback or Now Playing.
    private func loadArtwork(_ id: String?) {
        guard let id, let url = artworkUrlById[id], !artworkLoading.contains(id), !artworkFailed.contains(id),
              artworkCache.object(forKey: id as NSString) == nil else { return }
        artworkLoading.insert(id)
        URLSession.shared.dataTask(with: url) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let ok = url.isFileURL || (200..<300).contains(status) // offline mode uses stored covers
            let image = ok ? data.flatMap { UIImage(data: $0) } : nil
            DispatchQueue.main.async {
                guard let self else { return }
                self.artworkLoading.remove(id)
                guard let image else {
                    if error == nil { self.artworkFailed.insert(id) } // no connection: asked again later
                    self.diag("artwork unavailable for \(id) (http \(status)\(error.map { ", \($0.localizedDescription)" } ?? ""))")
                    return
                }
                self.artworkCache.setObject(image, forKey: id as NSString)
                if id == self.currentSongId { self.refreshNowPlaying() }
            }
        }.resume()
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
            if let t = self.sleepTimer, t.due(now: Date()) {
                self.sleepTimer = nil
                if self.wantsToPlay {
                    self.diag("sleep timer: paused")
                    self.userPause("sleep timer")
                    self.emitRemote("pause")
                }
            }
            self.notePlaying()
            self.checkAutoAdvance()
            // A short list, and the phone was locked before the page had seen to more: nothing else asks
            // before the next song, and there is none. (The page asks as it goes: its answer may still come.)
            self.asleepFor = self.webAppActive ? 0 : self.asleepFor + 1
            if self.asleepFor >= 10, self.wantsToPlay, self.lastRefillAsk.map({ Date().timeIntervalSince($0) > 60 }) ?? true { self.refillIfNeeded() }
            // The place in the song, in case the app doesn't get to say goodbye.
            if self.wantsToPlay, Date().timeIntervalSince(self.queueSavedAt) > 60 { self.queueChanged() }
            self.checkMuted()
            self.refreshCache()
            self.notifyListeners("positionChange", data: self.stateDict())
            self.emitStateIfChanged(force: false)
        }
    }

    /// A song is silent only until it is where it starts. Should that never be reported, it is
    /// heard after 3 seconds all the same.
    private func checkMuted() {
        guard activeDeck.isMuted, activeDeck.timeControlStatus == .playing else { mutedTicks = 0; return }
        mutedTicks += 1
        guard mutedTicks >= 3 else { return }
        mutedTicks = 0
        activeDeck.isMuted = false
        if let item = activeDeck.currentItem { pendingSeek.removeValue(forKey: ObjectIdentifier(item)) }
        diag("start position not confirmed after 3s, sound back on")
    }

    private func currentPosition() -> Double {
        if let item = activeDeck.currentItem, let at = pendingSeek[ObjectIdentifier(item)] { return at } // on its way there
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
            "countsPlays": countsPlays,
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

    /// `at`: a sleeping page hears of it only when it wakes, and Next would skip another song then.
    private func emitRemote(_ command: String) {
        // Without its queue the page can't, and would take the part of it that is here for all of it.
        if !webHasQueue, command == "next" || command == "previous" { return }
        notifyListeners("remoteCommand", data: ["command": command, "at": Date().timeIntervalSince1970 * 1000])
    }

    private func diag(_ message: String) {
        NSLog("[NativeAudio] %@", message)
        let line = "\(Self.logClock.string(from: Date())) \(message)"
        if Thread.isMainThread { keepLog(line) } else { DispatchQueue.main.async { self.keepLog(line) } }
        guard hasListeners("diagnostic") else {
            pendingDiagnostics.append((Date(), message, currentPosition(), currentSongId ?? ""))
            if pendingDiagnostics.count > 300 { pendingDiagnostics.removeFirst(pendingDiagnostics.count - 300) }
            return
        }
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

// MARK: - Offline mode controls

extension NativeAudioPlugin: OfflinePlayer {
    func nativePlay(_ songs: [NativeSong], from index: Int) {
        playingFrom = nil
        playingFromIds = Set(songs.map(\.id))
        guard songs.indices.contains(index) else { return }
        let tracks = songs.compactMap(track(for:))
        guard tracks.count == songs.count else { return diag("native play: no server address for streamed songs") }
        for s in songs { if let l = s.liked { setLikedFromJS(s.id, l) } }
        webPlayFallback?.cancel()
        webPlayFallback = nil
        playedWithoutWeb = nil
        cued = nil
        playLeft()
        remoteDevice = nil // picked here: this phone is the player now
        remoteSong = nil
        cancelFade(promoteIncoming: false)
        inactiveDeck.pause()
        inactiveDeck.replaceCurrentItem(with: nil)
        behind = Array(tracks[..<index].reversed())
        upcoming = Array(tracks[(index + 1)...])
        moreAhead = 0
        lapAhead = nil
        undoLabel = nil // edits to the list before this one
        redoLabel = nil
        queueGeneration += 1
        shuffleOn = false
        unshuffledOrder = []
        skipsNatively = true
        tracks.forEach { rememberArtwork($0) }
        wantsToPlay = true
        listChanged()
        playingSince = changedAt
        isInterrupted = false
        activateSession("offline play")
        cut(to: tracks[index])
        startPositionTimer()
        refreshCookies { [weak self] in self?.refreshCache() }
        // The web app follows native's queue (its player bar, AI DJ, scrobbles). When its page
        // isn't there yet (a song tapped as the app opens) it asks for the list once it is.
        webList = hasListeners("queueReplaced") ? .told : .missed
        if webList == .told {
            notifyListeners("queueReplaced", data: [
                "index": index,
                "songs": songs.map { s -> [String: Any] in
                    var o: [String: Any] = ["id": s.id, "title": s.title, "artist": s.artist]
                    if let a = s.album { o["album"] = a }
                    if let d = s.durationSec { o["durationSec"] = d }
                    if let a = s.albumId { o["albumId"] = a }
                    return o
                },
            ])
        }
        diag("native play: \(tracks[index].id) (\(tracks.count) songs queued\(webList == .told ? "" : ", web app not loaded yet"))")
    }

    func isStored(_ songId: String) -> Bool { trackCache.has(songId) }

    private func track(for s: NativeSong) -> Track? {
        let origin = serverOrigin
        // The stream URL even for stored songs: load() plays the stored file when there is
        // one, and streams if it was removed meanwhile.
        guard let url = origin.map({ streamURL(origin: $0, songId: s.id) }) ?? s.file else { return nil }
        let art = s.art ?? (origin.flatMap { o in s.albumId.map { coverURL(origin: o, albumId: $0) } })
        return Track(id: s.id, url: url, title: s.title, artist: s.artist, album: s.album,
                     durationSec: s.durationSec, liked: s.liked, artworkUrl: art, source: s.source)
    }

    /// A queued song as the web app takes it, with where it came from.
    private static func trackDict(_ t: Track) -> [String: Any] {
        var o: [String: Any] = ["id": t.id, "title": t.title, "artist": t.artist]
        if let a = t.album { o["album"] = a }
        if let d = t.durationSec { o["durationSec"] = d }
        if let s = t.source { o["source"] = s }
        if let id = albumId(t) { o["albumId"] = id }
        return o
    }

    /// The cover's address has it.
    private static func albumId(_ t: Track) -> String? {
        t.artworkUrl.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "id" }?.value }
    }

    private static func songDict(_ s: NativeSong) -> [String: Any] {
        var o: [String: Any] = ["id": s.id, "title": s.title, "artist": s.artist]
        if let a = s.album { o["album"] = a }
        if let d = s.durationSec { o["durationSec"] = d }
        if let a = s.albumId { o["albumId"] = a }
        return o
    }

    // MARK: AI DJ (keep playing, radio)

    /// The AI DJ switch, the same one as the AIDJ tab's (your account's setting): it
    /// drips a pick in every few songs and keeps Up next from running out. The web
    /// app tells native its state with every queue; flipping it here tells the web
    /// app, or saves it to your account when the AIDJ tab isn't running.
    var keepPlaying: Bool {
        get { UserDefaults.standard.object(forKey: "aidj.webAIDJ") as? Bool ?? true }
        set {
            UserDefaults.standard.set(newValue, forKey: "aidj.webAIDJ")
            diag("ai dj: switched \(newValue ? "on" : "off") on this iPhone")
            if hasListeners("queueCommand") {
                notifyListeners("queueCommand", data: ["op": "aidj", "on": newValue])
            } else {
                Task {
                    do { _ = try await apiSend("POST", "api/preferences", ["recommendationSettings": ["aiDJEnabled": newValue]]) }
                    catch { diag("ai dj: saving the switch failed: \(error.localizedDescription)") }
                }
            }
            if newValue { refillIfNeeded() }
        }
    }

    /// The Settings page read or changed your settings: the web app reads them again, or its next
    /// queue would bring the old ones back.
    func settingsChanged() {
        if hasListeners("queueCommand") { notifyListeners("queueCommand", data: ["op": "settings"]) }
    }

    private var dripEvery: Int { min(20, max(0, UserDefaults.standard.object(forKey: "aidj.dripEvery") as? Int ?? 3)) }

    /// The AI DJ's drip while the web app can't run it (locked phone): one pick every few
    /// songs, placed after your Play next songs, like the app does.
    func dripIfNeeded() {
        let webCanRefill = webAppActive
        if webCanRefill { playedSinceDrip = 0; return } // the web app drips (its own count)
        guard Radio.shouldDrip(enabled: keepPlaying && repeatMode == "off", played: playedSinceDrip, every: dripEvery,
                               online: networkKind != .offline, webCanRefill: webCanRefill,
                               lastAskedAgo: lastDripAsk.map { Date().timeIntervalSince($0) }),
              lastRefillAsk.map({ Date().timeIntervalSince($0) >= 15 }) ?? true, // a top-up just went out
              let cur = currentTrack else { return }
        lastDripAsk = Date()
        let exclude = Array(Set([cur.id] + upcoming.map(\.id) + behind.prefix(50).map(\.id)))
        let body: [String: Any] = [
            "currentSong": ["id": cur.id, "name": cur.title, "title": cur.title, "artist": cur.artist,
                            "album": cur.album ?? "", "duration": cur.durationSec ?? 0],
            "batchSize": 1,
            "excludeSongIds": exclude,
            "queueSongIds": exclude,
            "excludeArtists": [cur.artist].filter { !$0.isEmpty },
            "useFeedbackForPersonalization": true,
            "djMatchingEnabled": AIDJPreferences.onThisPhone?[.matchMix] ?? true,
            "useProfileBased": true,
            "skipAutoRefresh": true,
        ]
        diag("ai dj: drip after \(playedSinceDrip) songs (every \(dripEvery)), asking for 1 after \(cur.id)")
        let asked = queueGeneration
        Task {
            do {
                let data = try await apiPost("api/ai-dj/recommendations", body)
                let songs = Radio.songs(data).filter { s in !exclude.contains(s.id) }
                await MainActor.run { if self.stillFollows(cur.id, asked: asked) { self.insertDrip(songs.prefix(1).map(NativeSong.init)) } }
            } catch {
                diag("ai dj: drip failed: \(error.localizedDescription)")
            }
        }
    }

    /// The web app runs (listening, with its queue, app in front), so it tends the queue itself.
    private var webAppActive: Bool {
        hasListeners("trackChanged") && webHasQueue && UIApplication.shared.applicationState == .active
    }

    /// AI DJ picks were asked for after song `id`, of the queue that was generation `asked`: use
    /// them only while the AI DJ is on, nothing new was started and the queue wasn't cleared, and
    /// that song is still the one playing or just behind.
    private func stillFollows(_ id: String, asked: Int) -> Bool {
        let ok = keepPlaying && asked == queueGeneration && (currentSongId == id || behind.prefix(5).contains { $0.id == id })
        if !ok { diag("ai dj: picks for \(id) dropped, the queue changed meanwhile") }
        return ok
    }

    private func insertDrip(_ songs: [NativeSong]) {
        guard keepPlaying else { return diag("ai dj: switched off, drip dropped") }
        guard let t = songs.compactMap(track(for:)).first.map({ (x: Track) -> Track in var y = x; y.source = "drip"; return y }),
              !upcoming.contains(where: { $0.id == t.id }) else { return diag("ai dj: drip found nothing") }
        let at = Radio.dripIndex(sources: upcoming.map(\.source))
        upcoming.insert(t, at: at)
        changedAt = Date() // not listChanged: a pick doesn't undo what you did to the list on another device
        playedSinceDrip = 0
        rememberArtwork(t)
        aiPicked.insert(t.id)
        diag("ai dj: dripped \(t.id) at \(at + 1) in Up next")
        // The web app puts it in the same place (after the song before it), as a drip pick.
        if hasListeners("queueCommand") {
            notifyListeners("queueCommand", data: ["op": "drip", "after": at == 0 ? (currentSongId ?? "") : upcoming[at - 1].id,
                                                   "songs": songs.prefix(1).map(Self.songDict)])
        }
        refreshCache()
    }

    /// The web app tops up its own queue while it runs; native does it when there's no
    /// web app, or it's paused in the background (a locked phone) and the queue is
    /// about to run out. `atOnce`: nothing is left, and somebody pressed Next.
    func refillIfNeeded(atOnce: Bool = false) {
        guard !refilling else { return }
        let webCanRefill = webAppActive
        // Repeat plays the list again instead.
        guard Radio.shouldRefill(enabled: keepPlaying && repeatMode == "off", upcoming: upcoming.count, at: refillAt,
                                 online: networkKind != .offline,
                                 webCanRefill: webCanRefill,
                                 lastAskedAgo: atOnce ? nil : lastRefillAsk.map { Date().timeIntervalSince($0) }),
              let cur = currentTrack else { return }
        lastRefillAsk = Date()
        refilling = true
        let exclude = Array(Set([cur.id] + upcoming.map(\.id) + behind.prefix(50).map(\.id)))
        let body: [String: Any] = [
            "currentSong": ["id": cur.id, "name": cur.title, "title": cur.title, "artist": cur.artist,
                            "album": cur.album ?? "", "duration": cur.durationSec ?? 0],
            "batchSize": refillBatch,
            "excludeSongIds": exclude,
            "queueSongIds": exclude,
            "excludeArtists": [cur.artist].filter { !$0.isEmpty },
            "useFeedbackForPersonalization": true,
            "djMatchingEnabled": AIDJPreferences.onThisPhone?[.matchMix] ?? true,
            "skipAutoRefresh": true,
        ]
        diag("ai dj: asking for \(refillBatch) songs after \(cur.id) (\(upcoming.count) left, tops up at \(refillAt))")
        let asked = queueGeneration
        let done = stayAwake("aidj-refill")
        Task { @MainActor in
            defer { done() }
            do {
                let data = try await apiPost("api/ai-dj/recommendations", body)
                let songs = Radio.songs(data).filter { s in !exclude.contains(s.id) }
                if stillFollows(cur.id, asked: asked) { appendAIDJ(songs.map(NativeSong.init)) }
            } catch {
                diag("ai dj: \(error.localizedDescription)")
            }
            refilled(after: cur.id)
        }
    }

    /// The AI DJ has answered. The last song was left with Next, or has ended meanwhile: on with what came.
    private func refilled(after asked: String) {
        refilling = false
        let next = nextAfter?.id == currentSongId ? nextAfter : nil
        guard wantsToPlay, let id = currentSongId, let since = over?.at ?? next?.at else { return nextAfter = nil }
        if upcoming.isEmpty, id != asked { // that was for the song before it
            refillIfNeeded(atOnce: true)
            if refilling { return }
        }
        nextAfter = nil
        // After a minute (iOS had stopped the app) nobody expects music any more.
        guard Date().timeIntervalSince(since) < 60 else { return listEnded() }
        let end = currentDuration() ?? currentMeta.durationSec ?? 0
        let went = reachedEnd ? advanceToQueued(reason: "ended", from: id, position: end, duration: end, counted: over?.counted ?? countsPlays) : skipNext()
        if !went { listEnded() }
    }

    private func appendAIDJ(_ found: [NativeSong]) {
        // You may have added one of them meanwhile: not a second time.
        let songs = found.filter { s in s.id != currentSongId && !upcoming.contains { $0.id == s.id } }
        let t = songs.compactMap(track(for:)).map { var x = $0; x.source = "ai"; return x }
        guard !t.isEmpty else { return diag("ai dj: no songs") }
        let after = upcoming.last?.id ?? currentSongId ?? ""
        upcoming.append(contentsOf: t)
        changedAt = Date() // as for a drip
        t.forEach { rememberArtwork($0); aiPicked.insert($0.id) }
        diag("ai dj: added \(t.count) (\(upcoming.count) ahead): \(t.map(\.id).joined(separator: ","))")
        // The web app keeps them as AI DJ picks, not songs you queued.
        if hasListeners("queueCommand") {
            notifyListeners("queueCommand", data: ["op": "ai", "after": after, "songs": songs.map(Self.songDict)])
        }
        refreshCache()
    }

    /// How adventurous a radio is: low / medium / high (the server's variety).
    var radioVariety: String {
        get { UserDefaults.standard.string(forKey: "aidj.radioVariety") ?? "medium" }
        set { UserDefaults.standard.set(newValue, forKey: "aidj.radioVariety") }
    }

    /// Songs the AI DJ adds each time Up next runs low: the app's AI DJ batch size,
    /// sent with each queue (aiDJBatch).
    var refillBatch: Int {
        get { (UserDefaults.standard.object(forKey: "aidj.refillBatch") as? Int).map { max(1, min(10, $0)) } ?? 3 }
        set { UserDefaults.standard.set(newValue, forKey: "aidj.refillBatch") }
    }

    /// Top up once this many songs or fewer are left: the app's AI DJ queue
    /// threshold, sent with each queue (aiDJTopUpAt).
    var refillAt: Int {
        (UserDefaults.standard.object(forKey: "aidj.refillAt") as? Int).map { max(0, min(10, $0)) } ?? 2
    }

    // MARK: Shuffle, repeat, sleep, feedback, downloads (rev24)

    /// With the web app there, it shuffles (its store keeps the order to go back to) and
    /// sends the new queue; without it, native shuffles Up next itself.
    /// `original`: the list was just played already shuffled from this order: only mark it.
    func setShuffle(_ on: Bool, original: [String]?) {
        let web = hasListeners("queueCommand") && (webHasQueue || original != nil)
        if let original, on {
            shuffleOn = true
            unshuffledOrder = original
            if web { notifyListeners("queueCommand", data: ["op": "shuffle", "on": true, "original": original]) }
            return
        }
        guard on != shuffleOn else { return }
        shuffleOn = on
        if web {
            notifyListeners("queueCommand", data: ["op": "shuffle", "on": on])
        } else if on {
            unshuffledOrder = upcoming.map(\.id)
            upcoming.shuffle()
            listChanged() // a page that loads later takes this order, not the server's
        } else {
            upcoming = QueueOrder.unshuffle(upcoming, id: { $0.id }, original: unshuffledOrder)
            unshuffledOrder = []
            listChanged()
        }
        diag("shuffle \(on ? "on" : "off")\(web ? " (web app reorders)" : "")")
        refreshCache()
    }

    func setRepeat(_ mode: String) {
        guard ["off", "all", "one"].contains(mode) else { return }
        repeatMode = mode
        if hasListeners("queueCommand") { notifyListeners("queueCommand", data: ["op": "repeat", "mode": mode]) }
        diag("repeat \(mode)")
    }

    /// Tell the AI DJ not to pick this song again (thumbs down); skips it if it plays,
    /// and takes it out of Up next.
    func dislike(_ songId: String, title: String, artist: String) async throws {
        let artistTitle = artist.isEmpty ? title : "\(artist) - \(title)"
        // Never "library": the server reads a library thumbs-down as an unlike (unstars it).
        let source = await MainActor.run { aiPicked.contains(songId) ? "ai_dj" : "recommendation" }
        do {
            _ = try await apiPost("api/recommendations/feedback",
                                  ["songId": songId, "songArtistTitle": artistTitle, "feedbackType": "thumbs_down", "source": source])
        } catch SubsonicError.failed(let m) where m.contains("409") {
            // Already disliked.
        }
        await MainActor.run {
            diag("not for me: \(songId) (\(source))")
            while let i = upcoming.firstIndex(where: { $0.id == songId }) { editQueue(.remove(at: i)) }
            if currentSongId == songId { _ = skipNext() }
        }
    }

    /// Keep these songs on the phone (never dropped for space); they download one at a
    /// time after the songs about to play.
    func download(_ songs: [NativeSong]) {
        let items = songs.compactMap(track(for:)).map { t in
            NativeTrackCache.Item(id: t.id, url: t.url, durationSec: t.durationSec, title: t.title, artist: t.artist,
                                  album: t.album, artworkUrl: t.artworkUrl)
        }
        refreshCookies { [weak self] in self?.trackCache.keep(items) }
    }

    func downloadsWaiting() -> Int { trackCache.keepWaiting() }

    func cancelDownloads() { trackCache.cancelKeeps() }

    /// Start a radio from a song, album, artist or playlist: the server picks the list.
    func startRadio(kind: String, id: String) async throws -> Int {
        let key = ["song": "songId", "album": "albumId", "artist": "artistId", "playlist": "playlistId"][kind] ?? "songId"
        let asked = await MainActor.run { self.queueGeneration }
        let data = try await apiPost("api/radio/seeded", ["seed": ["kind": kind, key: id], "variety": radioVariety])
        let songs = Radio.songs(data)
        guard !songs.isEmpty else { return 0 }
        return await MainActor.run {
            guard asked == self.queueGeneration else {
                self.diag("radio: \(kind) \(id) dropped, something else was started meanwhile")
                return -1
            }
            self.diag("radio: \(kind) \(id) → \(songs.count) songs")
            self.nativePlay(songs.map { var n = NativeSong($0); n.source = "radio"; return n }, from: 0)
            return songs.count
        }
    }

    // MARK: Queue edits (Play next, Add to queue, Up next)

    // LATER: a live jukebox on the local network (asked for 2026-12-21). Other people on the same
    // Wi-Fi who have the app see live what this phone plays and what's next, and add songs to it.
    // Only if the owner allows it, with two switches that start off: "Others can see what's
    // playing" and "Others can add songs". How it would fit in:
    //  - Finding it: while the first switch is on, this phone announces itself with Bonjour
    //    (NWListener, `_aidj._tcp`) and other phones look for it (NWBrowser). That needs
    //    NSLocalNetworkUsageDescription and NSBonjourServices in Info.plist (mobile/build-ios.sh).
    //    Announce a name and a one-time code only: everyone on the Wi-Fi can read it.
    //  - Seeing it: the playback socket reaches one account's own devices
    //    (src/lib/services/playback-websocket.ts). Guests need a room of their own there, opened
    //    with the code: song, position and Up next as title, artist and cover. Never stream
    //    addresses, likes, history or the queue edits below.
    //  - Adding to it: the server checks the switch and a limit per guest, then the song comes in
    //    here as `.addToQueue` with a new source `guest` and who added it, so Up next shows it
    //    and the owner can remove or undo it like their own.
    //  - Switched off, or the music taken to another device: the room closes, the code is dead.
    // The DJ screen's shared HUD (#406) and song requests (#407) want the same room and rules.

    /// Applied here at once (and alone when there's no web app); the web app gets the same
    /// edit as `queueCommand` so its store, and the AI DJ, know what you queued. Its next
    /// setQueue then matches native's.
    func editQueue(_ edit: QueueEdit) {
        let web = hasListeners("queueCommand") && webHasQueue
        switch edit {
        case .undo, .redo:
            // The web app keeps the history; its next setQueue brings the songs back.
            if web { notifyListeners("queueCommand", data: ["op": edit.isUndo ? "undo" : "redo"]) }
            return
        case .playNext(let songs):
            let t = songs.compactMap(track(for:)).map { var x = $0; x.source = "next"; return x }
            upcoming.insert(contentsOf: t, at: 0)
            lapAhead = lapAhead.map { $0 + t.count }
            t.forEach { rememberArtwork($0) }
            if web { notifyListeners("queueCommand", data: ["op": "next", "songs": songs.map(Self.songDict)]) }
            diag("queue: \(t.count) to play next")
        case .addToQueue(let songs):
            let t = songs.compactMap(track(for:)).map { var x = $0; x.source = "queue"; return x }
            upcoming.append(contentsOf: t)
            if !web { lapAhead = lapAhead.map { $0 + t.count } } // one lap is all there is; the page's are several
            t.forEach { rememberArtwork($0) }
            if web { notifyListeners("queueCommand", data: ["op": "end", "songs": songs.map(Self.songDict)]) }
            diag("queue: \(t.count) added at the end")
        case .remove(let at):
            guard upcoming.indices.contains(at) else { return }
            let id = upcoming.remove(at: at).id
            lapAhead = lapAhead.map { max(0, $0 - 1) }
            if web { notifyListeners("queueCommand", data: ["op": "remove", "songId": id, "position": at]) }
        case .move(let from, let to):
            guard upcoming.indices.contains(from), to >= 0, to < upcoming.count, from != to else { return }
            let t = upcoming.remove(at: from)
            upcoming.insert(t, at: to)
            if web { notifyListeners("queueCommand", data: ["op": "move", "songId": t.id, "from": from, "to": to]) }
        case .clear:
            queueGeneration += 1
            upcoming.removeAll()
            lapAhead = nil
            if web { notifyListeners("queueCommand", data: ["op": "clear"]) }
            diag("queue: cleared")
        case .jump(let at):
            guard upcoming.indices.contains(at) else { return }
            if web {
                // The web app picks it; its normal play path moves native there.
                notifyListeners("queueCommand", data: ["op": "jump", "songId": upcoming[at].id, "position": at])
            } else {
                // Only songs on the phone can play now, and from there on there is none.
                guard !storedOnly || upcoming[at...].contains(where: { trackCache.has($0.id) }) else {
                    if #available(iOS 15.0, *) { Task { @MainActor in NativeShell.tabs?.nowModel.flash("Not on this iPhone") } }
                    return
                }
                let skipped = Array(upcoming.prefix(at))
                upcoming.removeFirst(at)
                if !wantsToPlay {
                    wantsToPlay = true
                    activateSession("queue jump")
                    startPositionTimer()
                }
                _ = skipNext()
                behind.insert(contentsOf: skipped.reversed(), at: 0) // behind the song that played, as in the list
                offerList()
            }
            changedAt = Date()
            return refreshCache()
        }
        listChanged()
        refreshCache()
        // Clear means stop after this song: no AI DJ songs straight back in.
        if case .clear = edit { lastRefillAsk = Date() } else { refillIfNeeded() }
    }

    /// More like the song playing, added to Up next by the web app (it knows what you've heard
    /// and how many to add). It says what came of it with `notice`. False when it isn't there.
    func moreLikeThis() -> Bool {
        guard hasListeners("queueCommand"), webHasQueue, currentSongId != nil else { return false }
        diag("more like this: \(currentSongId ?? "-")")
        notifyListeners("queueCommand", data: ["op": "more"])
        return true
    }

    /// The whole queue, the song playing first, each song once. Native may hold only the next
    /// 200, so the web app is asked for the rest; without an answer, what native has.
    func fullQueue() async -> [LibrarySong] {
        await withCheckedContinuation { (c: CheckedContinuation<[LibrarySong], Never>) in
            DispatchQueue.main.async {
                let mine = Self.eachOnce(([self.currentTrack].compactMap { $0 } + self.upcoming).map {
                    LibrarySong(id: $0.id, title: $0.title, artist: $0.artist, album: $0.album, durationSec: $0.durationSec)
                } + self.knownRest())
                guard self.moreAhead > 0, self.webHasQueue, self.hasListeners("queueCommand") else { return c.resume(returning: mine) }
                self.askPageForQueue { songs in
                    let all = Self.eachOnce(songs ?? [])
                    self.diag("whole queue: \(all.count) songs from the web app, \(mine.count) here")
                    c.resume(returning: all.count > mine.count ? all : mine)
                }
            }
        }
    }

    /// The web app's queue from the song playing on; nil when it doesn't answer in 2 s.
    private func askPageForQueue(_ answer: @escaping ([LibrarySong]?) -> Void) {
        queueReplies.append(answer)
        guard queueReplies.count == 1 else { return } // it is being asked already
        queueAsks += 1
        let ask = queueAsks
        notifyListeners("queueCommand", data: ["op": "list"])
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            if self?.queueAsks == ask { self?.answerQueue(nil) }
        }
    }

    private func answerQueue(_ songs: [LibrarySong]?) {
        queueAsks += 1
        let waiting = queueReplies
        queueReplies = []
        waiting.forEach { $0(songs) }
    }

    private static func eachOnce(_ songs: [LibrarySong]) -> [LibrarySong] {
        var seen = Set<String>()
        return songs.filter { seen.insert($0.id).inserted }
    }

    /// The server the app was opened from, e.g. https://aidj.example.com/
    var serverOrigin: URL? {
        guard let start = ServerChoice.start,
              var c = URLComponents(url: start, resolvingAgainstBaseURL: false) else { return nil }
        c.path = "/"; c.query = nil; c.fragment = nil
        return c.url
    }

    private func streamURL(origin: URL, songId: String) -> URL {
        let id = songId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? songId
        return URL(string: "api/navidrome/stream/\(id)", relativeTo: origin)!.absoluteURL
    }

    private func coverURL(origin: URL, albumId: String) -> URL {
        var c = URLComponents(url: origin.appendingPathComponent("api/navidrome/rest/getCoverArt"), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "id", value: albumId), URLQueryItem(name: "size", value: "600")]
        return c.url!
    }

    func libraryGet(_ endpoint: String, _ params: [String: String]) async throws -> Data {
        var p = params
        p["f"] = "json"
        return try await apiGet("api/navidrome/rest/\(endpoint)", p)
    }

    /// GET one of the app's routes (e.g. api/lyrics), signed in.
    func apiGet(_ path: String, _ params: [String: String]) async throws -> Data {
        guard let origin = serverOrigin else { throw SubsonicError.failed("no server address") }
        var c = URLComponents(url: origin.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        c.queryItems = params.map { URLQueryItem(name: $0.key, value: $0.value) }
        return try await send(URLRequest(url: c.url!, timeoutInterval: 20))
    }

    /// POST JSON to one of the app's routes, signed in.
    func apiPost(_ path: String, _ body: [String: Any]) async throws -> Data {
        guard let origin = serverOrigin else { throw SubsonicError.failed("no server address") }
        var req = URLRequest(url: origin.appendingPathComponent(path), timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await send(req)
    }

    /// PUT or DELETE one of the app's routes (JSON body when given).
    func apiSend(_ method: String, _ path: String, _ body: [String: Any]?) async throws -> Data {
        guard let origin = serverOrigin else { throw SubsonicError.failed("no server address") }
        var req = URLRequest(url: origin.appendingPathComponent(path), timeoutInterval: 20)
        req.httpMethod = method
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return try await send(req)
    }

    private func send(_ request: URLRequest, again: Bool = true) async throws -> Data {
        var req = request
        let who = signIn?.credential
        if let who { who.sign(&req) } else {
            let cookie: String? = await withCheckedContinuation { cont in
                DispatchQueue.main.async { self.refreshCookies { cont.resume(returning: self.lastCookieHeader) } }
            }
            if let cookie { req.setValue(cookie, forHTTPHeaderField: "Cookie") }
        }
        let (data, resp): (Data, URLResponse)
        do { (data, resp) = try await requests.data(for: req) } catch {
            if #available(iOS 15.0, *), Self.isTransient(error as NSError) { await Connection.shared.noAnswer() }
            throw error
        }
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if code >= 502, #available(iOS 15.0, *) { await Connection.shared.noAnswer() } // a proxy: the server is down
        if code == 401 {
            // The page may have a newer sign-in, or the server ended this one.
            if #available(iOS 15.0, *) { await settleSignIn() }
            if again, let now = signIn?.credential, now != who { return try await send(request, again: false) }
            throw SubsonicError.failed("you're not signed in")
        }
        guard (200..<300).contains(code) else { throw SubsonicError.failed("server answered \(code)") }
        return data
    }

    /// The server can be reached again.
    func serverIsBack() {
        flushOutbox()
        refreshNowPlaying() // the song's cover, if it is missing
    }

    /// Send what waits in the outbox, each thing as the account it belongs to.
    func flushOutbox() {
        guard !flushingOutbox else { flushAgain = true; return }
        guard networkKind != .offline, !outbox.items.isEmpty, let who = signIn?.credential, let origin = serverOrigin else { return }
        flushingOutbox = true
        Task { @MainActor in
            defer {
                self.flushingOutbox = false
                if self.flushAgain { self.flushAgain = false; self.flushOutbox() }
            }
            var sent = 0, plays = 0, refused = false
            self.outbox.startSending(leaving: self.hasListeners("remoteLike") ? Set(self.pendingLikes.map(\.seq)) : [])
            while let r = self.outbox.next() {
                var req = r.urlRequest(origin: origin)
                who.sign(&req)
                let answer: Outbox.Answer
                do {
                    let (data, resp) = try await self.requests.data(for: req)
                    answer = Outbox.answer(status: (resp as? HTTPURLResponse)?.statusCode ?? 0, data: data)
                } catch { answer = Outbox.answer(error: error) }
                if case .saved = answer { sent += 1; plays += r.body == nil ? 0 : 1 }
                if answer == .signedOut { refused = true }
                if let line = self.outbox.answered(r, answer) { self.diag("outbox: \(line)") }
            }
            if sent > 0 { self.diag("outbox: sent \(sent) (\(self.outbox.items.count) waiting)") }
            if plays > 0 { self.notifyListeners("playsSaved", data: ["count": plays]) }
            // With another sign-in than this one, what is left goes out (signInChanged).
            if refused, #available(iOS 15.0, *) { await self.settleSignIn() }
        }
    }

    /// Play/Pause on a native screen. The web app hears it like a lock-screen press: a store
    /// left on "paused" would stop the music at the next song.
    func offlineToggle() {
        if playOnTakes(nil) { return } // something else has the music: this is its remote
        if wantsToPlay { emitRemote("pause"); return userPause("offline pause") }
        if takeOver() { return }
        if !hasCuedSong { emitRemote("play") }
        userPlay("offline play")
    }

    /// Play while another device plays: take over instead of resuming ours. The web app
    /// plays that device's song where it was, and that device pauses. False when this
    /// phone is the player, or the web app isn't listening (then play ours as before).
    func takeOver() -> Bool {
        guard let device = remoteDevice, hasListeners("remoteCommand") else { return false }
        diag("play here: taking over from \(device)")
        remoteDevice = nil // until the web app says otherwise: a second tap plays ours
        remoteSong = nil
        askWebToPlay(["command": "takeover"], why: "play here")
        return true
    }

    /// Next/Back belong to the web app while native has nothing loaded (relaunched) or while
    /// another device plays: it moves the queue, or that device, and native shows the result.
    private var webSkips: Bool {
        hasListeners("remoteCommand") && webHasQueue && !wantsToPlay && (activeDeck.currentItem == nil || remoteDevice != nil)
    }

    func offlineNext() {
        if playOnTakes(.next) { return }
        if webSkips { emitRemote("next") } else if !skipNext() { nextWithNothingAhead() }
    }

    func offlinePrevious() { if playOnTakes(.back) { return }; if webSkips { emitRemote("previous") } else { _ = skipBack() } }

    func offlineSeek(_ sec: Double) {
        seek(to: sec)
        notifyListeners("remoteCommand", data: ["command": "seek", "positionSec": sec])
    }

    func offlineNowPlaying() -> NowInfo {
        var n = NowInfo()
        n.id = currentSongId
        n.title = currentMeta.title
        n.artist = currentMeta.artist
        n.album = currentMeta.album
        if let id = currentSongId {
            n.art = trackCache.storedArt(id)
            n.image = artworkCache.object(forKey: id as NSString)
        }
        n.playing = wantsToPlay
        n.upNextTotal = shownAhead == 0 ? 0 : shownAhead + moreAhead
        n.undo = undoLabel
        n.redo = redoLabel
        n.shuffle = shuffleOn
        n.repeatMode = repeatMode
        n.sleep = sleepTimer
        n.quality = storedQuality()
        n.playingFrom = playingFrom
        n.playingOn = remoteDevice
        n.playingOnSong = remoteSong
        n.liked = currentSongId.flatMap { isLiked($0) }
        n.position = place
        n.duration = currentDuration() ?? currentMeta.durationSec ?? 0
        return n
    }

    /// Format and real bitrate of the stored file playing (size × 8 ÷ length); nil when streaming.
    private func storedQuality() -> String? {
        guard let url = (activeDeck.currentItem?.asset as? AVURLAsset)?.url, url.isFileURL else { return nil }
        if let q = qualityCache, q.file == url { return q.text }
        let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.doubleValue ?? 0
        guard let dur = currentDuration() ?? currentMeta.durationSec, dur > 1, bytes > 0 else { return nil }
        let kbps = Int((bytes * 8 / dur / 1000).rounded())
        let text = "\(url.pathExtension.uppercased()) · \(kbps) kbps · on this iPhone"
        qualityCache = (url, text)
        return text
    }

    func offlineRemove(_ songIds: Set<String>) {
        trackCache.remove(songIds)
    }

    func offlineFillInfo(done: @escaping (Int) -> Void) {
        guard let start = ServerChoice.start,
              var c = URLComponents(url: start, resolvingAgainstBaseURL: false) else { return done(0) }
        c.path = "/"; c.query = nil; c.fragment = nil
        guard let origin = c.url else { return done(0) }
        refreshCookies { [weak self] in self?.trackCache.fillMissingInfo(origin: origin, done: done) }
    }

    func offlineUpNext() -> [QueuedSong] {
        upcoming.prefix(min(100, shownAhead)).map { QueuedSong(id: $0.id, title: $0.title, artist: $0.artist, source: $0.source) }
    }
}

// MARK: - The queue on the phone

/// The queue, the song and the place in it stay on the phone (PlayQueueStore), so the app opens where it
/// was closed: at once, also when its page is slow to load or doesn't come at all. Until PlayQueue itself is
/// the queue here (#628), it only carries the player's own list to the file and back.
extension NativeAudioPlugin {
    /// Something that is kept has changed: saved a second later, since changes come several at a time.
    private func queueChanged() {
        guard queueRead, !queueSaveDue else { return }
        queueSaveDue = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            if self?.queueSaveDue == true { self?.saveQueue() }
        }
    }

    /// Writes something the phone keeps. Nothing here waits for the disk: a busy one can take seconds, and an app
    /// that blocks as it leaves the screen is killed. iOS may stop the app right after: it is asked for the time.
    private func toDisk(_ work: @escaping () -> Void) {
        let done = stayAwake("aidj-disk")
        disk.async {
            work()
            DispatchQueue.main.async(execute: done)
        }
    }

    /// `leaving`: the page may sleep by now, so it isn't asked for anything.
    private func saveQueue(leaving: Bool = false) {
        guard queueRead else { return }
        queueSaveDue = false
        queueSavedAt = Date()
        // On repeat all the songs of the lap that aren't ahead are behind: they come round again.
        let before = behind.prefix(repeatMode == "all" ? max(0, (lapAhead ?? .max) - shownAhead - moreAhead) : 50).reversed()
        let ahead = Array(upcoming.prefix(min(shownAhead, 2000)))
        let after = ahead.count == shownAhead ? knownRest() : [], more = shownAhead + moreAhead - ahead.count - after.count
        let song = currentTrack, original = shuffleOn ? unshuffledOrder : nil, mode = PlayQueue.Repeat(rawValue: repeatMode) ?? .off
        let seconds = place
        let moves = wantsToPlay || cued?.since != nil
        let takenAt = moves ? queueSavedAt : placeAt ?? changedAt
        let (changed, list, owner) = (changedAt, listAt, signIn?.account?.id)
        let work = { [queueStore] in
            func entry(_ t: Track) -> (song: LibrarySong, source: PlayQueue.Source?) {
                (LibrarySong(id: t.id, title: t.title, artist: t.artist, album: t.album, albumId: Self.albumId(t), durationSec: t.durationSec, genre: t.genre),
                 t.source.flatMap(PlayQueue.Source.init))
            }
            var songs = before.map(entry)
            if let song { songs += [entry(song)] + ahead.map(entry) + after.map { ($0, nil) } }
            let queue = PlayQueue(song == nil ? [] : songs, at: before.count, original: original, repeatMode: mode)
            let place = queue.current.map { PlayQueueStore.Position(entry: $0.id, seconds: seconds, takenAt: takenAt, wasPlaying: moves) }
            let began = Date()
            queueStore.save(.init(queue: queue, position: place, changedAt: changed, listAt: list, owner: owner, more: more > 0 ? more : nil))
            let took = Date().timeIntervalSince(began)
            if took > 1 { queueStore.log(String(format: "queue: saving it took %.1fs", took)) }
        }
        toDisk(work)
        if more > 0, more == moreAhead, more <= 1000, !leaving { askForRest() }
    }

    /// The songs after `upcoming`, when they are known. As the page's 200 move on, so do these.
    private func knownRest() -> [LibrarySong] {
        let last = upcoming.last?.id
        if rest.after != last, let i = rest.songs.firstIndex(where: { $0.id == last }), rest.songs.count - i - 1 == moreAhead {
            rest = (last, Array(rest.songs.dropFirst(i + 1)))
        }
        return rest.after == last && rest.songs.count == moreAhead ? rest.songs : []
    }

    private func listChanged() {
        changedAt = Date()
        listAt = changedAt
    }

    /// The page sends the next 200 songs and how many more there are. Those are asked for once, so the
    /// queue kept here is the whole one.
    private func askForRest() {
        guard webHasQueue, webAppActive else { return } // asleep, it would answer all of them when it wakes
        askPageForQueue { [weak self] songs in
            // From the song playing to the end: 200 we have, and then those.
            guard let self, let songs, songs.count == 1 + self.upcoming.count + self.moreAhead,
                  songs[self.upcoming.count].id == self.upcoming.last?.id else { return }
            self.rest = (self.upcoming.last?.id, Array(songs.suffix(self.moreAhead)))
            self.saveQueue()
        }
    }

    /// Before the page loads, and without one: the queue as it was, paused. Music never starts by itself.
    private func restoreQueue() {
        // Not before it is known who is signed in (signInChanged): after a restart of the phone neither can
        // be read until it is unlocked once.
        guard !queueRead, signIn?.account != nil else { return }
        let saved = queueStore.load(), q = saved.queue
        defer { queueRead = true }
        guard currentSongId == nil, saved.owner == signIn?.account?.id, let song = q.current.flatMap(track(_:)) else { return }
        behind = q.before(limit: maxBehind).compactMap(track(_:))
        upcoming = q.upNext().compactMap(track(_:))
        moreAhead = saved.more ?? 0
        lapAhead = q.repeatMode == .all ? upcoming.count : nil
        repeatMode = q.repeatMode.rawValue
        shuffleOn = q.isShuffled
        unshuffledOrder = q.original?.map(\.song.id) ?? []
        aiPicked = Set((behind + [song] + upcoming).filter { $0.source == "ai" || $0.source == "drip" }.map(\.id))
        wantsToPlay = false
        changedAt = saved.changedAt ?? .distantPast
        listAt = saved.listAt ?? .distantPast
        skipsNatively = true
        (behind.prefix(20) + upcoming.prefix(200)).forEach { rememberArtwork($0) }
        let at = saved.position?.seconds ?? 0, length = song.durationSec ?? 0
        show(song, at: length > 1 && at >= length - 1 ? 0 : at) // at its end it starts again
        placeAt = saved.position?.takenAt
        diag(String(format: "queue: as it was, %@ at %.0fs, %d before and %d after it", song.id, at, behind.count, upcoming.count + moreAhead))
    }

    private func track(_ e: PlayQueue.Entry) -> Track? {
        var t = track(for: NativeSong(e.song))
        t?.source = e.source?.rawValue
        t?.genre = e.song.genre
        return t
    }

    @objc private func onLeaving() {
        saveQueue(leaving: true)
        // From here on the web app doesn't look after the queue. A short one is topped up while its song plays, not
        // at the end of it: by then iOS may have put the app to sleep. What the web app has just asked for may still come.
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
            if let self, self.wantsToPlay, !self.webAppActive { self.refillIfNeeded() }
        }
    }

    /// The app ends when this returns.
    @objc private func onTerminate() {
        saveQueue()
        let saved = DispatchSemaphore(value: 0)
        disk.async { saved.signal() }
        _ = saved.wait(timeout: .now() + 2)
    }
}

// MARK: - Signing in

@available(iOS 15.0, *)
extension NativeAudioPlugin {
    @MainActor private var webCookies: NativeSignIn.WebCookies? { bridge?.webView.map { NativeSignIn.WebCookies($0) } }

    /// Before the page loads, and without one.
    private func setUpSignIn() {
        followSignIn()
        for name in [UIApplication.willEnterForegroundNotification, UIApplication.protectedDataDidBecomeAvailableNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { await self?.settleSignIn() }
            }
        }
        // After each page load, the first one too: signing in and out there end with one. Not before
        // it: the web view's cookies may not be there yet.
        guard let web = bridge?.webView else { return }
        kvo.append(web.observe(\.isLoading) { [weak self] web, _ in
            // Loading (again): the page that had the queue is gone. Its listeners stay, so they can't tell.
            if web.isLoading { self?.webHasQueue = false } else { Task { await self?.settleSignIn() } }
        })
    }

    /// Of the server the app is at.
    private func followSignIn() {
        guard let signIn else { return }
        signIn.log = { [weak self] in self?.diag($0) }
        signIn.online = networkKind != .offline
        signIn.join("player") { [weak self] in if $0.from != nil { self?.forgetPerson() } }
        signIn.onChange { [weak self, weak signIn] _ in if let signIn, signIn === self?.signIn { self?.signInChanged() } }
        signInChanged() // signed in since an earlier start: that is no change
    }

    // MARK: The demo

    /// To the demo and back. The queue here goes, as with somebody else's sign-in; the sign-in and the songs
    /// stored on the phone stay with their server.
    @MainActor private func move(toDemo: Bool) {
        guard toDemo != ServerChoice.inDemo, ServerChoice.demo != nil, ServerChoice.home != nil else { return }
        diag("server: \(toDemo ? "to the demo" : "back from the demo")")
        forgetPerson()
        ServerChoice.inDemo = toDemo
        signIn = serverOrigin.map(Self.session)
        pushCacheConditions()
        followSignIn()
        if let server = serverOrigin { Connection.shared.move(to: server) }
        NativeShell.tabs?.deviceModel.reload()
    }

    /// One tap, no account: as the guest this iPhone already is there, or else a new one. Throws SignInClient.Failure,
    /// and then the app is still where it was.
    @MainActor func startDemo() async throws {
        guard let demo = ServerChoice.demo else { return }
        let kept = ServerChoice.inDemo ? signIn : Self.session(at: demo)
        var guest: SignInClient.Session?
        if let token = kept?.credential?.token { guest = try await SignInClient(server: demo).session(token) }
        let session: SignInClient.Session
        if let guest { session = guest } else { session = try await SignInClient(server: demo).guest() }
        try Task.checkCancellation()
        move(toDemo: true)
        await goOn(with: session)
        await NativeShell.tabs?.libraryModel.load()
    }

    /// Home, signed in as before. The guest stays for the next time.
    @MainActor func leaveDemo() async {
        move(toDemo: false)
        reloadWebApp()
        await NativeShell.tabs?.libraryModel.load()
    }

    /// Signed in, out, or online again.
    private func signInChanged() {
        outbox.account = signIn?.credential?.account
        guard let cookie = signIn?.cookie else { return }
        HTTPCookieStorage.shared.setCookie(cookie) // covers take it from there
        refreshCookies()
        restoreQueue()
        flushOutbox()
        Task { @MainActor in NativeShell.tabs?.libraryModel.loadIfNeeded() }
    }

    /// Make the app's sign-in and the page's the same (AIDJSession.settle).
    @MainActor private func settleSignIn() async {
        guard let signIn, await signIn.settle(web: webCookies) == .pageChanged else { return }
        // Should the web view not keep the cookie, it would be loaded over and over.
        guard Date().timeIntervalSince(signedPageInAt) > 30 else { return diag("sign-in: the page doesn't keep it") }
        signedPageInAt = Date()
        diag("sign-in: the page has the app's now, loading it again")
        reloadWebApp()
    }

    /// The page is signed in as the person whose queue and likes are kept here. Without an answer
    /// from the server in 3 s it isn't: the page's player waits for this.
    @MainActor private func pageIsTheirs() async -> Bool {
        guard let signIn, let web = webCookies else { return true }
        if await signIn.isShared(with: web) { return true }
        var settled = false
        Task { await settleSignIn(); settled = true }
        for _ in 0..<30 where !settled { try? await Task.sleep(nanoseconds: 100_000_000) }
        return await signIn.isShared(with: web)
    }

    /// Something in the account ended the app's session and began this one.
    @MainActor func goOn(with session: SignInClient.Session) async {
        await signIn?.signedIn(session, web: webCookies)
        reloadWebApp()
    }

    /// Here and on the page. The queue and the likes kept here go with it (forgetPerson).
    @MainActor func signOut() async {
        await signIn?.signOut(web: webCookies)
        reloadWebApp()
        await NativeShell.tabs?.libraryModel.load() // it says that nobody is signed in, and has the button for it
    }

    /// The next sign-in on this iPhone takes a code again.
    @MainActor func forgetTrust() async { await signIn?.forgetTrust(web: webCookies) }

    /// The sign-in sheet, over whatever is showing.
    @MainActor func showSignIn() {
        guard let signIn, var top: UIViewController = NativeShell.tabs ?? bridge?.viewController else { return }
        while let p = top.presentedViewController { top = p }
        top.present(NativeSignIn.sheet(signIn, web: webCookies) { [weak self] in self?.reloadWebApp() }, animated: true)
    }

    /// Somebody else signs in: nothing of the last one stays in the player. Their plays and likes
    /// wait in the outbox, for them; the songs stored are the server's, the same for everyone.
    private func forgetPerson() {
        diag("sign-in: somebody else, the queue, likes and settings kept here are cleared")
        outbox.playOver()
        webPlayFallback?.cancel()
        webPlayFallback = nil
        playedWithoutWeb = nil
        for t in [positionTimer, stuckTimer] { t?.invalidate() }
        retryWork?.cancel()
        isRecovering = false
        cancelFade(promoteIncoming: false)
        wantsToPlay = false
        for deck in [deckA, deckB] { deck.pause(); deck.replaceCurrentItem(with: nil) }
        (currentSongId, currentTrack, cued, currentMeta) = (nil, nil, nil, ("", "", nil, nil))
        (reachedEnd, pausedAt, startedAt, autoAdvancedFrom, lastPlayingPosition) = (false, nil, nil, nil, 0)
        queueGeneration += 1 // songs asked for the last one don't come in any more
        (upcoming, behind, moreAhead, lapAhead) = ([], [], 0, nil)
        (undoLabel, redoLabel, shuffleOn, unshuffledOrder, repeatMode) = (nil, nil, false, [], "off")
        (playingFrom, playingFromIds, aiPicked, playedSinceDrip) = (nil, [], [], 0)
        (remoteDevice, remoteSong, skipsNatively, sleepTimer) = (nil, nil, false, nil)
        (webList, changedAt, playingSince) = (.has, .distantPast, .distantPast)
        (pendingLikes, likedById, userLiked) = ([], [:], nil)
        AIDJPreferences.onThisPhone = nil
        for key in ["webAIDJ", "crossfadeSec", "dripEvery", "refillAt", "refillBatch"] { UserDefaults.standard.removeObject(forKey: "aidj." + key) }
        URLCache.shared.removeAllCachedResponses()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        (rest, listAt, placeAt, queueRead) = ((nil, []), .distantPast, nil, true)
        saveQueue(leaving: true) // empty
        refreshCache()
        emitStateIfChanged(force: true)
        Task { @MainActor in
            PlayOnModel.shared.forget()
            NativeShell.tabs?.libraryModel.forget()
        }
    }
}
