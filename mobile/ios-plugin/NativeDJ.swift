import AVFoundation
import Foundation
import MediaPlayer
import SwiftUI
import UIKit
import WebKit

/*
 * Native DJ (proof of concept): two decks on AVAudioEngine, opened from the
 * DJ page with NativeAudio.openDJ({ origin }).
 *
 *   deck: AVAudioPlayerNode → TimePitch (sync) → EQ (low / mid / high + filter) → mixer
 *   decks → main mixer, equal-power crossfader
 *
 * Tracks come from a Navidrome playlist (or Liked songs) through the app's own
 * API with the web view's session cookies; each song is downloaded whole to
 * Caches before it loads (AVAudioFile needs a local file). Beat grids from
 * /api/dj/grids (the Lab's analysis) give BPM, downbeats, drop and mix-out
 * cues, beat-snapped hot cues, bar-aligned starts and bar-long mixes.
 *
 * Swift owns everything here, so it keeps mixing with the phone locked.
 */

// MARK: - Data

struct DJTrack: Identifiable, Hashable {
    let id: String
    let title: String
    let artist: String
    let album: String?
    let albumId: String?
    let duration: Double
    let suffix: String
    let bpmTag: Double?
}

struct DJPlaylist: Identifiable, Hashable {
    let id: String
    let name: String
    let count: Int
    static let liked = DJPlaylist(id: "__starred", name: "Liked songs", count: 0)
}

/// The Lab's beat grid for a song (see /api/dj/grids).
struct DJGrid {
    let bpm: Double
    let bar0: Double
    let barLen: Double
    let nBars: Int
    let first: Int?
    let last: Int?
    let drop: Int?
    /// Mean full-band level in dB, a rough energy figure.
    let energy: Double?

    var beatLen: Double { barLen / 4 }
    func barTime(_ n: Int) -> Double { bar0 + Double(n) * barLen }

    /// Suggested cues: first downbeat, the drop, and 16 bars before the last bar.
    var autoCues: [(label: String, sec: Double)] {
        var out: [(String, Double)] = [("Start", barTime(first ?? 0))]
        if let d = drop, d > (first ?? 0) { out.append(("Drop", barTime(d))) }
        let lastBar = last ?? (nBars - 1)
        let mixOut = max((first ?? 0) + 8, lastBar - 16)
        if mixOut < lastBar { out.append(("Mix out", barTime(mixOut))) }
        return out
    }

    func snapToBeat(_ t: Double) -> Double {
        guard beatLen > 0 else { return t }
        return max(0, bar0 + ((t - bar0) / beatLen).rounded() * beatLen)
    }

    /// The first bar start at or after `t`.
    func nextBar(after t: Double) -> Double {
        guard barLen > 0 else { return t }
        return bar0 + ((t - bar0) / barLen).rounded(.up) * barLen
    }

    init?(_ a: [String: Any]) {
        guard let bpm = a["bpm"] as? Double, let bar0 = a["bar0"] as? Double,
              let barLen = a["barLen"] as? Double, bpm > 0, barLen > 0 else { return nil }
        self.bpm = bpm
        self.bar0 = bar0
        self.barLen = barLen
        nBars = (a["nBars"] as? Int) ?? 0
        first = a["first"] as? Int
        last = a["last"] as? Int
        drop = a["drop"] as? Int
        if let ef = a["ef"] as? [Double], !ef.isEmpty {
            energy = ef.reduce(0, +) / Double(ef.count)
        } else {
            energy = nil
        }
    }
}

// MARK: - Server

@available(iOS 15.0, *)
final class DJServer {
    let origin: URL
    private var cookieHeader: String?
    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.httpShouldSetCookies = false // we send the web view's cookies ourselves
        c.timeoutIntervalForRequest = 30
        return URLSession(configuration: c)
    }()

    init(origin: URL) { self.origin = origin }

    /// Copy the signed-in session from the web view's cookie store.
    @MainActor
    func loadCookies(from webView: WKWebView?) async {
        guard let store = webView?.configuration.websiteDataStore.httpCookieStore else { return }
        let host = origin.host ?? ""
        let cookies: [HTTPCookie] = await withCheckedContinuation { cont in
            store.getAllCookies { cont.resume(returning: $0) }
        }
        let mine = cookies.filter { c in
            let d = c.domain.hasPrefix(".") ? String(c.domain.dropFirst()) : c.domain
            return host == d || host.hasSuffix("." + d)
        }
        cookieHeader = HTTPCookie.requestHeaderFields(with: mine)["Cookie"]
    }

    private func request(_ path: String) -> URLRequest {
        var r = URLRequest(url: URL(string: path, relativeTo: origin)!.absoluteURL)
        if let c = cookieHeader { r.setValue(c, forHTTPHeaderField: "Cookie") }
        return r
    }

    private func json(_ path: String) async throws -> [String: Any] {
        let (data, resp) = try await session.data(for: request(path))
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw DJError.http(code, path) }
        guard let o = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw DJError.badData(path) }
        return o
    }

    private func subsonic(_ method: String) async throws -> [String: Any] {
        let o = try await json("/api/navidrome/rest/\(method)")
        guard let r = o["subsonic-response"] as? [String: Any] else { throw DJError.badData(method) }
        if (r["status"] as? String) == "failed" {
            let msg = (r["error"] as? [String: Any])?["message"] as? String ?? "failed"
            throw DJError.server(msg)
        }
        return r
    }

    func playlists() async throws -> [DJPlaylist] {
        let r = try await subsonic("getPlaylists")
        let list = ((r["playlists"] as? [String: Any])?["playlist"] as? [[String: Any]]) ?? []
        return list.compactMap { p in
            guard let id = p["id"] as? String else { return nil }
            return DJPlaylist(id: id, name: p["name"] as? String ?? "Playlist", count: p["songCount"] as? Int ?? 0)
        }
    }

    func tracks(of playlist: DJPlaylist) async throws -> [DJTrack] {
        let songs: [[String: Any]]
        if playlist.id == DJPlaylist.liked.id {
            let r = try await subsonic("getStarred2")
            songs = ((r["starred2"] as? [String: Any])?["song"] as? [[String: Any]]) ?? []
        } else {
            let id = playlist.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? playlist.id
            let r = try await subsonic("getPlaylist?id=\(id)")
            songs = ((r["playlist"] as? [String: Any])?["entry"] as? [[String: Any]]) ?? []
        }
        return songs.compactMap { s in
            guard let id = s["id"] as? String else { return nil }
            let bpm = (s["bpm"] as? Double) ?? (s["bpm"] as? Int).map(Double.init)
            return DJTrack(id: id, title: s["title"] as? String ?? "Unknown", artist: s["artist"] as? String ?? "",
                           album: s["album"] as? String, albumId: s["albumId"] as? String,
                           duration: (s["duration"] as? Double) ?? Double(s["duration"] as? Int ?? 0),
                           suffix: (s["suffix"] as? String) ?? "mp3", bpmTag: (bpm ?? 0) > 0 ? bpm : nil)
        }
    }

    func grid(_ id: String) async -> DJGrid? {
        let q = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? id
        guard let o = try? await json("/api/dj/grids?id=\(q)"),
              let d = o["data"] as? [String: Any], let a = d["analysis"] as? [String: Any] else { return nil }
        return DJGrid(a)
    }

    func artwork(_ albumId: String) async -> UIImage? {
        let q = albumId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? albumId
        guard let (data, resp) = try? await session.data(for: request("/api/navidrome/rest/getCoverArt?id=\(q)&size=300")),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return UIImage(data: data)
    }

    /// The whole file in Caches (reused next time). Keeps the 24 newest.
    func download(_ t: DJTrack) async throws -> URL {
        let fm = FileManager.default
        let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("aidj-dj", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let safe = t.id.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        let dest = dir.appendingPathComponent("\(safe).\(t.suffix.lowercased())")
        if fm.fileExists(atPath: dest.path) {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: dest.path)
            return dest
        }
        let id = t.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? t.id
        var r = request("/api/navidrome/stream/\(id)")
        r.timeoutInterval = 120
        let (tmp, resp) = try await session.download(for: r)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw DJError.http(code, "stream") }
        try? fm.removeItem(at: dest)
        try fm.moveItem(at: tmp, to: dest)
        prune(dir, keep: 24)
        return dest
    }

    private func prune(_ dir: URL, keep: Int) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        let dated = files.map { ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast) }
        for (url, _) in dated.sorted(by: { $0.1 > $1.1 }).dropFirst(keep) { try? fm.removeItem(at: url) }
    }
}

enum DJError: LocalizedError {
    case http(Int, String), badData(String), server(String)
    var errorDescription: String? {
        switch self {
        case let .http(c, p): return c == 401 ? "Signed out? (401 on \(p))" : "HTTP \(c) on \(p)"
        case let .badData(p): return "Unexpected reply from \(p)"
        case let .server(m): return m
        }
    }
}

// MARK: - Deck

@available(iOS 15.0, *)
@MainActor
final class DJDeck: ObservableObject, Identifiable {
    let id: Int
    var name: String { id == 0 ? "A" : "B" }

    let player = AVAudioPlayerNode()
    let timePitch = AVAudioUnitTimePitch()
    let eq = AVAudioUnitEQ(numberOfBands: 4)
    let out = AVAudioMixerNode()

    @Published var track: DJTrack?
    @Published var grid: DJGrid?
    @Published var art: UIImage?
    @Published var loading: String?
    @Published var error: String?
    @Published var isPlaying = false
    @Published var position: Double = 0
    @Published var duration: Double = 0
    /// Hot cues 1–4 (seconds).
    @Published var cues: [Double?] = [nil, nil, nil, nil]
    /// Main cue: where CUE returns to.
    @Published var mainCue: Double = 0

    @Published var low: Float = 0 { didSet { eq.bands[0].gain = low } }
    @Published var mid: Float = 0 { didSet { eq.bands[1].gain = mid } }
    @Published var high: Float = 0 { didSet { eq.bands[2].gain = high } }
    /// -1 … 0 … 1: low-pass left, off in the middle, high-pass right.
    @Published var filter: Float = 0 { didSet { applyFilter() } }
    @Published var rate: Float = 1 { didSet { timePitch.rate = rate } }
    /// Channel fader 0…1 (times the crossfader).
    @Published var fader: Float = 1 { didSet { applyGain() } }
    var xfGain: Float = 1 { didSet { applyGain() } }

    private(set) var file: AVAudioFile?
    private var segmentStart: AVAudioFramePosition = 0
    private var generation = 0
    var onEnded: ((DJDeck) -> Void)?

    static let killDb: Float = -40

    init(id: Int) {
        self.id = id
        let b = eq.bands
        b[0].filterType = .lowShelf; b[0].frequency = 120
        b[1].filterType = .parametric; b[1].frequency = 1000; b[1].bandwidth = 2
        b[2].filterType = .highShelf; b[2].frequency = 7000
        for i in 0..<3 { b[i].gain = 0; b[i].bypass = false }
        b[3].filterType = .resonantLowPass; b[3].bandwidth = 0.7; b[3].bypass = true
        timePitch.rate = 1
    }

    var effectiveBpm: Double? { grid.map { $0.bpm * Double(rate) } ?? track?.bpmTag.map { $0 * Double(rate) } }

    private func applyGain() { out.outputVolume = fader * xfGain }

    private func applyFilter() {
        let band = eq.bands[3]
        if abs(filter) < 0.03 { band.bypass = true; return }
        band.bypass = false
        if filter < 0 {
            band.filterType = .resonantLowPass
            band.frequency = Float(20000 * pow(150.0 / 20000.0, Double(-filter)))
        } else {
            band.filterType = .resonantHighPass
            band.frequency = Float(25 * pow(6000.0 / 25.0, Double(filter)))
        }
    }

    func resetMixer() {
        low = 0; mid = 0; high = 0; filter = 0
    }

    func attach(to engine: AVAudioEngine) {
        [player, timePitch, eq, out].forEach { engine.attach($0) }
        engine.connect(timePitch, to: eq, format: nil)
        engine.connect(eq, to: out, format: nil)
        engine.connect(out, to: engine.mainMixerNode, format: nil)
    }

    func load(_ f: AVAudioFile, track t: DJTrack, grid g: DJGrid?, engine: AVAudioEngine) {
        generation += 1
        player.stop()
        engine.disconnectNodeOutput(player)
        engine.connect(player, to: timePitch, format: f.processingFormat)
        file = f
        track = t
        grid = g
        duration = Double(f.length) / f.processingFormat.sampleRate
        isPlaying = false
        rate = 1
        resetMixer()
        cues = [nil, nil, nil, nil]
        for (i, c) in (g?.autoCues ?? []).prefix(3).enumerated() { cues[i] = c.sec }
        mainCue = g?.autoCues.first?.sec ?? 0
        cue(to: mainCue, play: false)
    }

    /// Current position in track seconds.
    func currentPosition() -> Double {
        guard let f = file else { return 0 }
        let sr = f.processingFormat.sampleRate
        if isPlaying, let nt = player.lastRenderTime, nt.isSampleTimeValid,
           let pt = player.playerTime(forNodeTime: nt), pt.isSampleTimeValid {
            return max(0, Double(segmentStart + max(0, pt.sampleTime)) / sr)
        }
        return Double(segmentStart) / sr
    }

    func tick() {
        let p = currentPosition()
        if abs(p - position) > 0.02 { position = p }
    }

    /// Jump to `sec`; `play` = start (now, or at a host time for bar-aligned starts).
    func cue(to sec: Double, play: Bool, at when: AVAudioTime? = nil) {
        guard let f = file else { return }
        let sr = f.processingFormat.sampleRate
        let frame = AVAudioFramePosition(max(0, min(sec, duration - 0.05)) * sr)
        generation += 1
        let gen = generation
        player.stop()
        segmentStart = frame
        let count = AVAudioFrameCount(max(0, f.length - frame))
        guard count > 0 else { isPlaying = false; return }
        player.scheduleSegment(f, startingFrame: frame, frameCount: count, at: nil,
                               completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == gen else { return }
                self.isPlaying = false
                self.segmentStart = f.length
                self.onEnded?(self)
            }
        }
        position = Double(frame) / sr
        if play {
            player.play(at: when)
            isPlaying = true
        } else {
            isPlaying = false
        }
    }

    func togglePlay() {
        if isPlaying { pause() } else { cue(to: currentPosition(), play: true) }
    }

    func pause() {
        guard isPlaying else { return }
        let p = currentPosition()
        cue(to: p, play: false)
    }

    /// CUE button: playing → back to the cue and stop; stopped → set the cue here (beat-snapped).
    func cueButton() {
        if isPlaying {
            cue(to: mainCue, play: false)
        } else {
            mainCue = snap(currentPosition())
            cue(to: mainCue, play: false)
        }
    }

    func snap(_ t: Double) -> Double { grid?.snapToBeat(t) ?? t }

    func hotCue(_ i: Int) {
        if let c = cues[i] {
            cue(to: c, play: isPlaying)
        } else {
            cues[i] = snap(currentPosition())
        }
    }

    func clearCue(_ i: Int) { cues[i] = nil }

    /// Jump by whole beats (or seconds without a grid), staying in phase.
    func jump(beats: Double) {
        let step = (grid?.beatLen ?? 0.5) * beats
        cue(to: max(0, currentPosition() + step), play: isPlaying)
    }

    func stop() {
        generation += 1
        player.stop()
        isPlaying = false
    }
}

// MARK: - Model

@available(iOS 15.0, *)
@MainActor
final class DJModel: ObservableObject {
    let server: DJServer
    weak var webView: WKWebView?
    let engine = AVAudioEngine()
    let decks = [DJDeck(id: 0), DJDeck(id: 1)]

    @Published var playlists: [DJPlaylist] = [DJPlaylist.liked]
    @Published var playlist: DJPlaylist?
    @Published var tracks: [DJTrack] = []
    @Published var grids: [String: DJGrid] = [:]
    @Published var gridsDone = 0
    @Published var status: String?
    @Published var played = Set<String>()
    /// 0 = all A, 1 = all B.
    @Published var crossfader: Float = 0 { didSet { applyCrossfader() } }
    @Published var mixBars = 16
    @Published var mixing: (from: Int, to: Int, progress: Double)?
    @Published var autoPilot = false

    private var timer: Timer?
    private var gridTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var mixStart: CFTimeInterval = 0
    private var mixLength: Double = 0
    var onClose: (() -> Void)?

    init(origin: URL, webView: WKWebView?) {
        server = DJServer(origin: origin)
        self.webView = webView
        for d in decks {
            d.attach(to: engine)
            d.onEnded = { [weak self] deck in self?.deckEnded(deck) }
        }
        applyCrossfader()
        startEngine()
        timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            Task { @MainActor in
                // Route change (headphones, car): the engine stopped and the players with it.
                self?.decks.forEach { $0.pause() }
                self?.startEngine()
                self?.status = "Audio route changed: press play"
            }
        })
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            Task { @MainActor in
                guard let self, let raw, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
                if type == .began { self.decks.forEach { $0.pause() } } else { self.startEngine() }
            }
        })
    }

    private func startEngine() {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
            try AVAudioSession.sharedInstance().setActive(true)
            if !engine.isRunning { try engine.start() }
        } catch {
            status = "Audio engine: \(error.localizedDescription)"
        }
    }

    func start() async {
        await server.loadCookies(from: webView)
        do {
            playlists = [DJPlaylist.liked] + (try await server.playlists())
        } catch {
            status = error.localizedDescription
        }
        if playlist == nil { await choose(DJPlaylist.liked) }
    }

    func choose(_ p: DJPlaylist) async {
        playlist = p
        tracks = []
        status = "Loading \(p.name)…"
        do {
            tracks = try await server.tracks(of: p)
            status = tracks.isEmpty ? "\(p.name) is empty" : nil
        } catch {
            status = error.localizedDescription
        }
        loadGrids()
    }

    /// Beat grids for the list, a few at a time (the first 200 songs).
    private func loadGrids() {
        gridTask?.cancel()
        gridsDone = 0
        let ids = tracks.prefix(200).map(\.id).filter { grids[$0] == nil }
        let server = server
        gridTask = Task { [weak self] in
            // Six at a time
            var i = 0
            while i < ids.count {
                if Task.isCancelled { return }
                let batch = Array(ids[i..<min(ids.count, i + 6)])
                i += batch.count
                let found: [(String, DJGrid?)] = await withTaskGroup(of: (String, DJGrid?).self) { group in
                    for id in batch { group.addTask { (id, await server.grid(id)) } }
                    var out: [(String, DJGrid?)] = []
                    for await r in group { out.append(r) }
                    return out
                }
                guard let self, !Task.isCancelled else { return }
                for (id, g) in found { if let g { self.grids[id] = g } }
                self.gridsDone += found.count
            }
        }
    }

    func load(_ t: DJTrack, on deck: DJDeck) {
        if deck.isPlaying && master === deck && other(deck).isPlaying == false {
            status = "Deck \(deck.name) is live: load the other deck"
            return
        }
        deck.loading = "Downloading…"
        deck.error = nil
        Task {
            do {
                let server = server
                let cached = grids[t.id]
                let gridFetch = Task { () -> DJGrid? in
                    if let cached { return cached }
                    return await server.grid(t.id)
                }
                let url = try await server.download(t)
                deck.loading = "Opening…"
                let f = try AVAudioFile(forReading: url)
                let g = await gridFetch.value
                if let g { grids[t.id] = g }
                deck.load(f, track: t, grid: g, engine: engine)
                deck.loading = nil
                deck.art = nil
                if let a = t.albumId { deck.art = await server.artwork(a) }
                updateNowPlaying()
            } catch {
                deck.loading = nil
                deck.error = error.localizedDescription
            }
        }
    }

    func other(_ d: DJDeck) -> DJDeck { decks[1 - d.id] }

    /// The deck the crowd hears most.
    var master: DJDeck {
        let a = decks[0], b = decks[1]
        if a.isPlaying != b.isPlaying { return a.isPlaying ? a : b }
        return crossfader <= 0.5 ? a : b
    }

    private func applyCrossfader() {
        let x = Double(crossfader)
        decks[0].xfGain = Float(cos(x * .pi / 2))
        decks[1].xfGain = Float(sin(x * .pi / 2))
    }

    func play(_ d: DJDeck) {
        if d.isPlaying { d.pause(); played.insert(d.track?.id ?? ""); updateNowPlaying(); return }
        d.togglePlay()
        if let id = d.track?.id { played.insert(id) }
        updateNowPlaying()
    }

    /// Match `d`'s tempo to the other deck (half/double-time aware, ±12%).
    @discardableResult
    func sync(_ d: DJDeck) -> Bool {
        let o = other(d)
        guard let mine = d.grid?.bpm ?? d.track?.bpmTag, let target = o.effectiveBpm else {
            status = "Sync needs BPM on both decks"
            return false
        }
        guard let r = DJModel.syncRatio(from: mine, to: target) else {
            status = String(format: "%.0f → %.0f BPM is too far to sync", mine, target)
            return false
        }
        d.rate = Float(r)
        return true
    }

    nonisolated static func syncRatio(from bpm: Double, to target: Double) -> Double? {
        let options = [target / bpm, target * 2 / bpm, target / 2 / bpm]
        guard let best = options.min(by: { abs($0 - 1) < abs($1 - 1) }), abs(best - 1) <= 0.12 else { return nil }
        return best
    }

    // MARK: Auto mix

    /// Mix from the live deck into the other: sync, start it from its cue on the
    /// next bar, then over `mixBars` bars: fade in, swap the bass halfway, and
    /// sweep a high-pass out of the old track.
    func mix() {
        guard mixing == nil else { cancelMix(); return }
        let from = master, to = other(from)
        guard to.file != nil else { status = "Load deck \(to.name) first"; return }
        if !from.isPlaying { // nothing live: just start the other deck
            crossfader = to.id == 0 ? 0 : 1
            to.cue(to: to.mainCue, play: true)
            if let id = to.track?.id { played.insert(id) }
            updateNowPlaying()
            return
        }
        let synced = sync(to)
        if !synced { to.rate = 1 }
        // Start on the outgoing deck's next bar (at least 0.25 s away).
        let pos = from.currentPosition()
        var delay = 0.05
        if let g = from.grid {
            var bar = g.nextBar(after: pos + 0.25 * Double(from.rate))
            if bar > from.duration { bar = pos }
            delay = max(0.05, (bar - pos) / Double(from.rate))
        }
        to.low = DJDeck.killDb
        to.filter = 0
        crossfader = from.id == 0 ? 0 : 1
        let hostDelay = AVAudioTime.hostTime(forSeconds: delay)
        to.cue(to: to.mainCue, play: true, at: AVAudioTime(hostTime: mach_absolute_time() + hostDelay))
        if let id = to.track?.id { played.insert(id) }
        let barSec = (from.grid?.barLen ?? 2.0) / Double(from.rate)
        mixLength = barSec * Double(mixBars)
        mixStart = CACurrentMediaTime() + delay
        mixing = (from.id, to.id, 0)
        updateNowPlaying()
    }

    func cancelMix() {
        guard let m = mixing else { return }
        mixing = nil
        decks[m.to].low = 0
        decks[m.from].filter = 0
        decks[m.from].low = 0
    }

    private func stepMix() {
        guard let m = mixing else { return }
        let from = decks[m.from], to = decks[m.to]
        let p = min(1, max(0, (CACurrentMediaTime() - mixStart) / max(0.1, mixLength)))
        mixing = (m.from, m.to, p)
        // Crossfader: smoothstep across the mix.
        let s = p * p * (3 - 2 * p)
        crossfader = Float(m.to == 1 ? s : 1 - s)
        // Bass swap over a short window around the middle.
        let swap = min(1, max(0, (p - 0.45) / 0.1))
        to.low = DJDeck.killDb * Float(1 - swap)
        from.low = DJDeck.killDb * Float(swap)
        // High-pass the old track out over the second half.
        from.filter = Float(max(0, (p - 0.5) / 0.5) * 0.75)
        if p >= 1 {
            mixing = nil
            from.stop()
            from.resetMixer()
            to.low = 0
            updateNowPlaying()
            if autoPilot { autoLoadNext(into: from) }
        }
    }

    private func deckEnded(_ d: DJDeck) {
        updateNowPlaying()
        guard autoPilot, !other(d).isPlaying, other(d).file != nil else { return }
        crossfader = other(d).id == 0 ? 0 : 1
        other(d).cue(to: other(d).mainCue, play: true)
    }

    /// Auto pilot: load the best pick into the idle deck and mix at its mix-out cue.
    private func autoLoadNext(into deck: DJDeck) {
        guard let pick = suggestions(limit: 1).first else { return }
        load(pick.track, on: deck)
    }

    // MARK: Smart picks

    struct Pick: Identifiable {
        let track: DJTrack
        let score: Double
        let why: String
        var id: String { track.id }
    }

    /// Songs that mix well out of the live deck: close tempo (half/double too),
    /// similar or a bit more energy, not played yet, not the same artist.
    func suggestions(limit: Int = 100) -> [Pick] {
        let ref = master
        let refTrack = ref.track
        let refBpm = ref.effectiveBpm
        let refEnergy = ref.grid?.energy
        var out: [Pick] = []
        for t in tracks {
            if t.id == refTrack?.id || t.id == other(ref).track?.id { continue }
            let g = grids[t.id]
            let bpm = g?.bpm ?? t.bpmTag
            var score = 0.0
            var why: [String] = []
            if let bpm, let refBpm {
                let r = DJModel.syncRatio(from: bpm, to: refBpm) ?? (refBpm / bpm)
                let off = abs(r - 1)
                let s = max(0, 1 - off / 0.08)
                score += 0.55 * s
                if off < 0.03 { why.append("tempo match") } else if s > 0 { why.append(String(format: "%+.0f%%", (r - 1) * 100)) }
            } else if bpm != nil {
                score += 0.3
            }
            if let e = g?.energy, let re = refEnergy {
                let lift = e - re // a small lift keeps the set building
                score += 0.3 * max(0, 1 - abs(lift - 1) / 6)
                if lift > 1.5 { why.append("energy up") } else if lift < -2 { why.append("calmer") }
            } else {
                score += 0.1
            }
            if g != nil { score += 0.15 } else { why.append("no grid") }
            if played.contains(t.id) { score -= 1; why.append("played") }
            if let ra = refTrack?.artist, !ra.isEmpty, ra == t.artist { score -= 0.25; why.append("same artist") }
            out.append(Pick(track: t, score: score, why: why.joined(separator: " · ")))
        }
        return Array(out.sorted { $0.score > $1.score }.prefix(limit))
    }

    // MARK: Loop

    private func tick() {
        decks.forEach { $0.tick() }
        stepMix()
        if autoPilot, mixing == nil {
            let m = master, o = other(m)
            if m.isPlaying, o.file != nil, !o.isPlaying, o.loading == nil,
               let out = m.grid?.autoCues.first(where: { $0.label == "Mix out" })?.sec ?? (m.duration > 40 ? m.duration - 30 : nil),
               m.position >= out {
                mix()
            }
        }
        nowPlayingTick += 1
        if nowPlayingTick % 30 == 0 { updateNowPlaying() }
    }
    private var nowPlayingTick = 0

    // MARK: Lock screen

    func updateNowPlaying() {
        let m = master
        guard let t = m.track else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: t.title,
            MPMediaItemPropertyArtist: "DJ · \(t.artist)",
            MPNowPlayingInfoPropertyElapsedPlaybackTime: m.currentPosition(),
            MPMediaItemPropertyPlaybackDuration: m.duration,
            MPNowPlayingInfoPropertyPlaybackRate: m.isPlaying ? Double(m.rate) : 0,
        ]
        if let img = m.art { info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img } }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = m.isPlaying ? .playing : .paused
    }

    /// Lock-screen commands while the DJ is open.
    func remote(_ command: String) -> MPRemoteCommandHandlerStatus {
        switch command {
        case "play": if !master.isPlaying { play(master) }
        case "pause": decks.forEach { $0.pause() }
        case "toggle": if master.isPlaying { decks.forEach { $0.pause() } } else { play(master) }
        case "next": mix()
        default: return .commandFailed
        }
        updateNowPlaying()
        return .success
    }

    func shutdown() {
        timer?.invalidate()
        gridTask?.cancel()
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        decks.forEach { $0.stop() }
        engine.stop()
    }
}

// MARK: - Views

@available(iOS 15.0, *)
struct DJView: View {
    @ObservedObject var model: DJModel

    var body: some View {
        VStack(spacing: 8) {
            header
            DeckView(deck: model.decks[0], model: model)
            MixerView(model: model)
            DeckView(deck: model.decks[1], model: model)
            TrackListView(model: model)
        }
        .padding(.horizontal, 10)
        .padding(.top, 6)
        .background(Color.black.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .task { await model.start() }
    }

    private var header: some View {
        HStack {
            Button { model.onClose?() } label: { Image(systemName: "xmark").font(.headline) }
            Menu {
                ForEach(model.playlists) { p in
                    Button(p.count > 0 ? "\(p.name) (\(p.count))" : p.name) { Task { await model.choose(p) } }
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "music.note.list")
                    Text(model.playlist?.name ?? "Playlist").lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption2)
                }
            }
            Spacer()
            Toggle(isOn: $model.autoPilot) { Text("Auto").font(.caption) }
                .toggleStyle(.button).tint(.purple)
        }
        .overlay(alignment: .bottom) {
            if let s = model.status {
                Text(s).font(.caption2).foregroundColor(.orange).offset(y: 14)
            }
        }
    }
}

@available(iOS 15.0, *)
struct DeckView: View {
    @ObservedObject var deck: DJDeck
    @ObservedObject var model: DJModel
    private var accent: Color { deck.id == 0 ? .cyan : .pink }

    var body: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                artwork
                VStack(alignment: .leading, spacing: 1) {
                    Text(deck.track?.title ?? "Deck \(deck.name): pick a song below").font(.subheadline.bold()).lineLimit(1)
                    Text(deck.loading ?? deck.error ?? deck.track?.artist ?? " ")
                        .font(.caption).foregroundColor(deck.error != nil ? .red : .secondary).lineLimit(1)
                }
                Spacer(minLength: 4)
                VStack(alignment: .trailing, spacing: 1) {
                    Text(deck.effectiveBpm.map { String(format: "%.1f", $0) } ?? "—").font(.headline.monospacedDigit())
                    Text(deck.rate == 1 ? "BPM" : String(format: "%+.1f%%", (deck.rate - 1) * 100))
                        .font(.caption2.monospacedDigit()).foregroundColor(deck.rate == 1 ? .secondary : accent)
                }
            }
            TimelineBar(deck: deck, accent: accent)
            HStack(spacing: 6) {
                Button { model.play(deck) } label: {
                    Image(systemName: deck.isPlaying ? "pause.fill" : "play.fill").frame(width: 38, height: 32)
                }.buttonStyle(.borderedProminent).tint(accent)
                Button("CUE") { deck.cueButton() }.buttonStyle(.bordered).font(.caption.bold())
                ForEach(0..<4, id: \.self) { i in
                    Button { deck.hotCue(i) } label: {
                        Text("\(i + 1)").font(.caption.bold()).frame(minWidth: 18)
                    }
                    .buttonStyle(.bordered)
                    .tint(deck.cues[i] == nil ? .gray : accent)
                    .contextMenu { if deck.cues[i] != nil { Button("Clear cue \(i + 1)", role: .destructive) { deck.clearCue(i) } } }
                }
                Spacer(minLength: 0)
                Menu {
                    Button("Sync to deck \(model.other(deck).name)") { model.sync(deck) }
                    Button("Reset tempo") { deck.rate = 1 }
                    Button("Back 1 beat") { deck.jump(beats: -1) }
                    Button("Forward 1 beat") { deck.jump(beats: 1) }
                    Button("Back 4 bars") { deck.jump(beats: -16) }
                    Button("Forward 4 bars") { deck.jump(beats: 16) }
                } label: { Image(systemName: "metronome").frame(width: 28, height: 32) }
                    .buttonStyle(.bordered)
            }
            HStack(spacing: 10) {
                Knob(label: "LO", value: $deck.low, range: DJDeck.killDb...6, accent: accent)
                Knob(label: "MID", value: $deck.mid, range: DJDeck.killDb...6, accent: accent)
                Knob(label: "HI", value: $deck.high, range: DJDeck.killDb...6, accent: accent)
                Knob(label: "FILTER", value: $deck.filter, range: -1...1, accent: .yellow)
                Knob(label: "VOL", value: $deck.fader, range: 0...1, accent: .white, neutral: 1)
            }
        }
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.white.opacity(0.06)))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(model.master === deck && deck.isPlaying ? accent : .clear, lineWidth: 1.5))
    }

    private var artwork: some View {
        Group {
            if let a = deck.art { Image(uiImage: a).resizable().scaledToFill() } else { Color.white.opacity(0.1) }
        }
        .frame(width: 38, height: 38).clipShape(RoundedRectangle(cornerRadius: 6))
    }
}

/// Position bar with bar lines (every 16 bars), cues and drag-to-seek.
@available(iOS 15.0, *)
struct TimelineBar: View {
    @ObservedObject var deck: DJDeck
    let accent: Color
    @State private var dragX: CGFloat?

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let dur = max(1, deck.duration)
            let x = { (t: Double) -> CGFloat in CGFloat(t / dur) * w }
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.12))
                Capsule().fill(accent.opacity(0.5)).frame(width: max(0, dragX ?? x(deck.position)))
                if let g = deck.grid {
                    ForEach(Array(stride(from: 0, to: max(1, g.nBars), by: 16)), id: \.self) { b in
                        Rectangle().fill(Color.white.opacity(0.25)).frame(width: 1).offset(x: x(g.barTime(b)))
                    }
                    if let d = g.drop {
                        Rectangle().fill(Color.orange).frame(width: 2).offset(x: x(g.barTime(d)))
                    }
                }
                Rectangle().fill(Color.white).frame(width: 2).offset(x: x(deck.mainCue))
                ForEach(0..<4, id: \.self) { i in
                    if let c = deck.cues[i] {
                        Text("\(i + 1)").font(.system(size: 8, weight: .bold)).foregroundColor(.black)
                            .padding(.horizontal, 2).background(accent).offset(x: x(c) - 3, y: -7)
                    }
                }
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { dragX = min(max(0, $0.location.x), w) }
                .onEnded { v in
                    let t = Double(min(max(0, v.location.x), w) / w) * dur
                    dragX = nil
                    deck.cue(to: deck.snap(t), play: deck.isPlaying)
                })
        }
        .frame(height: 14)
        .overlay(alignment: .trailing) {
            Text(timeString(deck.position) + " / " + timeString(deck.duration))
                .font(.system(size: 9).monospacedDigit()).foregroundColor(.secondary).offset(y: 12)
        }
        .padding(.bottom, 8)
    }

    private func timeString(_ t: Double) -> String {
        let s = Int(max(0, t))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// A compact vertical-drag knob; double-tap resets.
@available(iOS 15.0, *)
struct Knob: View {
    let label: String
    @Binding var value: Float
    let range: ClosedRange<Float>
    let accent: Color
    var neutral: Float = 0
    @State private var startValue: Float?

    var body: some View {
        let span = range.upperBound - range.lowerBound
        let frac = Double((value - range.lowerBound) / span)
        VStack(spacing: 2) {
            ZStack {
                Circle().stroke(Color.white.opacity(0.15), lineWidth: 4)
                Circle().trim(from: 0, to: 0.75 * frac).stroke(accent, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                    .rotationEffect(.degrees(135))
                Text(display).font(.system(size: 9).monospacedDigit())
            }
            .frame(width: 40, height: 40)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 2)
                .onChanged { g in
                    if startValue == nil { startValue = value }
                    let v = (startValue ?? value) + Float(-g.translation.height / 150) * span
                    var clamped = min(range.upperBound, max(range.lowerBound, v))
                    if abs(clamped - neutral) < span * 0.03 { clamped = neutral } // detent
                    value = clamped
                }
                .onEnded { _ in startValue = nil })
            .onTapGesture(count: 2) { value = neutral }
            Text(label).font(.system(size: 9, weight: .semibold)).foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity)
    }

    private var display: String {
        if label == "FILTER" {
            return abs(value) < 0.03 ? "off" : (value < 0 ? "LP" : "HP")
        }
        if label == "VOL" { return String(format: "%.0f", value * 100) }
        return value <= DJDeck.killDb + 0.5 ? "kill" : String(format: "%+.0f", value)
    }
}

@available(iOS 15.0, *)
struct MixerView: View {
    @ObservedObject var model: DJModel

    var body: some View {
        HStack(spacing: 8) {
            Text("A").font(.caption.bold()).foregroundColor(.cyan)
            Slider(value: $model.crossfader, in: 0...1).tint(.white).disabled(model.mixing != nil)
            Text("B").font(.caption.bold()).foregroundColor(.pink)
            Menu {
                ForEach([4, 8, 16, 32], id: \.self) { n in Button("\(n) bars") { model.mixBars = n } }
            } label: { Text("\(model.mixBars)b").font(.caption.monospacedDigit()).frame(width: 34) }
            Button {
                model.mix()
            } label: {
                if let m = model.mixing {
                    Text(String(format: "%.0f%%", m.progress * 100)).font(.caption.bold().monospacedDigit()).frame(width: 64)
                } else {
                    Label("Mix → \(model.other(model.master).name)", systemImage: "arrow.triangle.swap")
                        .font(.caption.bold()).frame(width: 64)
                }
            }
            .buttonStyle(.borderedProminent).tint(.purple)
        }
    }
}

@available(iOS 15.0, *)
struct TrackListView: View {
    @ObservedObject var model: DJModel
    @State private var filter = ""

    var body: some View {
        let picks = model.suggestions(limit: 300).filter {
            filter.isEmpty || $0.track.title.localizedCaseInsensitiveContains(filter) || $0.track.artist.localizedCaseInsensitiveContains(filter)
        }
        VStack(spacing: 4) {
            HStack {
                Image(systemName: "sparkles").foregroundColor(.purple)
                Text("Best next").font(.caption.bold())
                Text(gridStatus).font(.caption2).foregroundColor(.secondary)
                Spacer()
                TextField("Filter", text: $filter).textFieldStyle(.roundedBorder).font(.caption).frame(width: 120)
            }
            List(picks) { p in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(p.track.title).font(.footnote).lineLimit(1)
                            .foregroundColor(model.played.contains(p.track.id) ? .secondary : .primary)
                        Text([p.track.artist, p.why].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.caption2).foregroundColor(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Text((model.grids[p.track.id]?.bpm ?? p.track.bpmTag).map { String(format: "%.0f", $0) } ?? "")
                        .font(.caption2.monospacedDigit()).foregroundColor(.secondary)
                    Button("A") { model.load(p.track, on: model.decks[0]) }.buttonStyle(.bordered).tint(.cyan).font(.caption.bold())
                    Button("B") { model.load(p.track, on: model.decks[1]) }.buttonStyle(.bordered).tint(.pink).font(.caption.bold())
                }
                .listRowBackground(Color.white.opacity(0.04))
            }
            .listStyle(.plain)
        }
    }

    private var gridStatus: String {
        let n = min(model.tracks.count, 200)
        guard n > 0 else { return "" }
        return model.gridsDone < n ? "grids \(model.gridsDone)/\(n)" : "\(model.grids.count) analysed"
    }
}

// MARK: - Host

@available(iOS 15.0, *)
final class DJHostingController: UIHostingController<DJView> {
    let model: DJModel
    init(model: DJModel) {
        self.model = model
        super.init(rootView: DJView(model: model))
        modalPresentationStyle = .fullScreen
    }
    required init?(coder: NSCoder) { fatalError("not used") }
}
