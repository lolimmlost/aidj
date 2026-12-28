import Combine
import Foundation
import SwiftUI
import UIKit

/**
 * Offline mode (Phase 1.5): the songs stored on the phone, playable with no
 * network. Opened by mobile/www/offline.html, the page Capacitor shows when the
 * server can't be reached (server.errorPath). Playback goes through the normal
 * native player, so crossfades and the lock screen work as usual.
 *
 * Function first: a searchable list, sort, play / shuffle, a now-playing bar,
 * and a way back to the full app once the network returns.
 */
/// What the native player is playing, for the native screens.
struct NowInfo {
    /// Songs up next in the whole queue (the list shows only the next ones).
    var upNextTotal = 0
    /// What undo / redo in Up next would do ("removing “Title”"); nil when there's nothing.
    var undo: String?
    var redo: String?
    var id: String?
    var title = ""
    var artist = ""
    var album: String?
    /// Stored cover file, when the song is on the phone.
    var art: URL?
    /// Cover the lock screen already loaded (streamed songs).
    var image: UIImage?
    var playing = false
    var position: Double = 0
    var duration: Double = 0
    /// Starred, when known.
    var liked: Bool?
    var shuffle = false
    var repeatMode = "off"
    var sleep: SleepTimer?
    /// "FLAC · 1011 kbps · on this iPhone", measured from the stored file; nil while streaming.
    var quality: String?
    /// "Liked songs", "Blue Train", "Coltrane radio"…: what the screen that started it named.
    var playingFrom: String?
    /// Another device is playing: its name, and its song as "Title · Artist".
    var playingOn: String?
    var playingOnSong: String?
    /// This phone only shows that device's song (set by NowModel).
    var following = false
}

/// A page a native screen opens over whatever is showing (set up by the tab bar).
enum LibraryPage {
    case artist(LibraryArtist)
    case album(LibraryAlbum)
    /// Pick a playlist to add these songs to (or make a new one).
    case addToPlaylist([LibrarySong])
    case settings
}

/// A song in Up next.
struct QueuedSong: Equatable {
    let id: String
    let title: String
    let artist: String
    /// next, queue, drip, ai, autoplay, radio; nil = the list you played.
    var source: String?

    /// For Go to album / artist: the ids are looked up from the song id.
    var librarySong: LibrarySong { LibrarySong(id: id, title: title, artist: artist, album: nil) }

    /// How Up next names and colours it.
    var origin: (label: String, color: Color)? {
        switch source {
        case "next": return ("Play next", .orange)
        case "queue": return ("Queued by you", .blue)
        case "drip": return ("AI DJ · drip", .pink)
        case "ai": return ("AI DJ", .purple)
        case "autoplay": return ("Autoplay", Color(UIColor.systemTeal))
        case "radio": return ("Radio", .green)
        default: return nil
        }
    }
}

/// An edit to what plays after the current song (positions count from the next song).
enum QueueEdit {
    case playNext([NativeSong])
    case addToQueue([NativeSong])
    case remove(at: Int)
    case move(from: Int, to: Int)
    case clear
    case jump(to: Int)
    /// The last edit, taken back or done again.
    case undo
    case redo

    var isUndo: Bool { if case .undo = self { return true } else { return false } }
}

/// A song a native screen asks the player to play: stored (file) or streamed.
struct NativeSong {
    let id: String
    let title: String
    let artist: String
    let album: String?
    let albumId: String?
    let durationSec: Double?
    /// Stored copy, if any (the player finds it anyway when it's stored).
    var file: URL?
    /// Stored cover, if any.
    var art: URL?
    var liked: Bool?
    /// Where it came from (see QueuedSong.source).
    var source: String?

    init(_ s: NativeTrackCache.StoredSong) {
        id = s.id; title = s.title; artist = s.artist; album = s.album; albumId = s.albumId
        durationSec = s.durationSec; file = s.file; art = s.art; liked = nil
    }

    init(_ s: LibrarySong) {
        id = s.id; title = s.title; artist = s.artist; album = s.album; albumId = s.albumId
        // Not s.starred: album and search results are read with the shared admin account,
        // so their flag is the admin's like. The player asks the user's own Liked songs.
        durationSec = s.durationSec; file = nil; art = nil; liked = nil
    }
}

protocol OfflinePlayer: AnyObject {
    /// Play this list from `index`; native owns the queue, and the web app follows.
    func nativePlay(_ songs: [NativeSong], from index: Int)
    var playingFrom: String? { get set }
    /// Like or unlike. Sent through the web app, or saved to send later.
    func setLike(_ songId: String, liked: Bool, title: String, artist: String)
    /// The signed-in user's liked song ids (their Liked songs list, fresh from the server).
    func knownLikes(_ ids: [String])
    /// GET the app's Subsonic proxy: /api/navidrome/rest/<endpoint>?f=json&…
    func libraryGet(_ endpoint: String, _ params: [String: String]) async throws -> Data
    /// GET one of the app's own routes, e.g. "api/lyrics".
    func apiGet(_ path: String, _ params: [String: String]) async throws -> Data
    func isStored(_ songId: String) -> Bool
    func offlineToggle()
    func offlineNext()
    func offlinePrevious()
    func offlineSeek(_ sec: Double)
    func offlineNowPlaying() -> NowInfo
    func offlineUpNext() -> [QueuedSong]
    func editQueue(_ edit: QueueEdit)
    /// Add songs like the one playing to Up next. False when the web app isn't there to do it.
    func moreLikeThis() -> Bool
    /// The whole queue, the song playing first.
    func fullQueue() async -> [LibrarySong]
    /// POST one of the app's own routes.
    func apiPost(_ path: String, _ body: [String: Any]) async throws -> Data
    /// Play a radio the server builds from this song/album/artist/playlist; the song count.
    func startRadio(kind: String, id: String) async throws -> Int
    var keepPlaying: Bool { get set }
    var radioVariety: String { get set }
    var refillBatch: Int { get set }
    var sleepTimer: SleepTimer? { get set }
    /// PUT or DELETE one of the app's own routes.
    func apiSend(_ method: String, _ path: String, _ body: [String: Any]?) async throws -> Data
    func setShuffle(_ on: Bool, original: [String]?)
    func setRepeat(_ mode: String)
    func dislike(_ songId: String, title: String, artist: String) async throws
    /// Keep these songs on the phone.
    func download(_ songs: [NativeSong])
    func downloadsWaiting() -> Int
    /// Delete these stored songs from the phone.
    func offlineRemove(_ songIds: Set<String>)
    /// Ask the server for title, artist and cover of stored songs that have none; `done` on main.
    func offlineFillInfo(done: @escaping (Int) -> Void)
}

@available(iOS 15.0, *)
@MainActor
final class OfflineModel: ObservableObject {
    enum Sort: String, CaseIterable, Identifiable {
        case recent = "Recent", artist = "Artist", album = "Album", title = "Title"
        var id: String { rawValue }
    }

    @Published var songs: [NativeTrackCache.StoredSong] = []
    @Published var query = ""
    @Published var sort: Sort = .recent
    let nowModel: NowModel
    var nowId: String? { nowModel.now.id }
    @Published var online = false
    /// The banner is for the offline launch; in the tab bar the AIDJ tab is right there.
    var showOnlineBanner: Bool { online && NativeShell.tabs == nil }
    @Published var totals = TrackStore.Totals()

    weak var player: OfflinePlayer?
    var onRetry: (() -> Void)?
    private let load: () -> [NativeTrackCache.StoredSong]
    private let loadTotals: () -> TrackStore.Totals
    private var watch: AnyCancellable?

    init(now: NowModel, load: @escaping () -> [NativeTrackCache.StoredSong], totals: @escaping () -> TrackStore.Totals) {
        nowModel = now
        self.load = load
        self.loadTotals = totals
        reload()
        watch = Connection.shared.$isAway.sink { [weak self] away in
            self?.online = !away
            if away { self?.askedForInfo = false } // it got none
            self?.fillInfoOnce()
        }
    }

    func shutdown() {
        nowModel.shutdown()
        watch = nil
    }

    func reload() {
        songs = load()
        totals = loadTotals()
        fillInfoOnce()
    }

    /// Songs stored before their info was saved (rev10–11) show as "Unknown song".
    var noInfo: [NativeTrackCache.StoredSong] { songs.filter { !$0.hasInfo } }

    func remove(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        player?.offlineRemove(ids)
        songs.removeAll { ids.contains($0.id) }
        totals = loadTotals()
    }

    private var askedForInfo = false

    /// Once while online: fetch info the server has for songs stored without it.
    private func fillInfoOnce() {
        guard online, !askedForInfo, !noInfo.isEmpty, let player else { return }
        askedForInfo = true
        player.offlineFillInfo { [weak self] n in
            if n > 0 { self?.songs = self?.load() ?? []; self?.totals = self?.loadTotals() ?? .init() }
        }
    }

    var visible: [NativeTrackCache.StoredSong] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let filtered = q.isEmpty ? songs : songs.filter {
            $0.title.lowercased().contains(q) || $0.artist.lowercased().contains(q) || ($0.album ?? "").lowercased().contains(q)
        }
        switch sort {
        case .recent: return filtered.sorted { $0.lastPlayed > $1.lastPlayed }
        // Songs with no info sort last whatever the order.
        case .artist: return filtered.sorted { ($0.hasInfo ? 0 : 1, $0.artist.lowercased(), $0.title.lowercased()) < ($1.hasInfo ? 0 : 1, $1.artist.lowercased(), $1.title.lowercased()) }
        case .album: return filtered.sorted { ($0.hasInfo ? 0 : 1, ($0.album ?? "").lowercased(), $0.title.lowercased()) < ($1.hasInfo ? 0 : 1, ($1.album ?? "").lowercased(), $1.title.lowercased()) }
        case .title: return filtered.sorted { ($0.hasInfo ? 0 : 1, $0.title.lowercased()) < ($1.hasInfo ? 0 : 1, $1.title.lowercased()) }
        }
    }

    var nowSong: NativeTrackCache.StoredSong? { songs.first { $0.id == nowId } }

    func play(_ song: NativeTrackCache.StoredSong) {
        let list = visible
        guard let i = list.firstIndex(where: { $0.id == song.id }) else { return }
        player?.nativePlay(list.map(NativeSong.init), from: i)
        player?.playingFrom = "On this iPhone"
        nowModel.tick()
    }

    func shuffle() {
        let list = visible.shuffled()
        guard !list.isEmpty else { return }
        player?.nativePlay(list.map(NativeSong.init), from: 0)
        player?.playingFrom = "On this iPhone"
        nowModel.tick()
    }
}

/// What is playing, for every native screen (one per app, shared by the tabs).
@available(iOS 15.0, *)
@MainActor
final class NowModel: ObservableObject {
    @Published var now = NowInfo()
    @Published var upNext: [QueuedSong] = []
    @Published var showNow = false
    var playing: Bool { now.playing }
    var position: Double { now.position }
    var duration: Double { now.duration }

    weak var player: OfflinePlayer?
    /// Shows Now Playing (set by the tab bar, so one sheet serves every tab). Without it,
    /// the bar presents the sheet itself (offline screen shown on its own).
    var presenter: (() -> Void)?
    /// Opens a page over whatever is on screen (set by the tab bar).
    var opener: ((LibraryPage) -> Void)?

    func open(_ page: LibraryPage) { opener?(page) }

    /// Go to the playing song's artist.
    func openArtist() {
        guard let id = now.id else { return }
        goTo(artist: true, song: details?.id == id ? details! : LibrarySong(id: id, title: now.title, artist: now.artist, album: now.album))
    }

    /// Go to the playing song's album.
    func openAlbum() {
        guard let id = now.id else { return }
        goTo(artist: false, song: details?.id == id ? details! : LibrarySong(id: id, title: now.title, artist: now.artist, album: now.album))
    }

    /// A song's artist or album page. Songs that came without the ids (history,
    /// stored songs) are looked up first.
    func goTo(artist: Bool, song: LibrarySong) {
        let show: (LibrarySong) -> Void = { [weak self] s in
            if artist, let id = s.artistId {
                self?.open(.artist(LibraryArtist(id: id, name: s.artist)))
            } else if !artist, let id = s.albumId {
                self?.open(.album(LibraryAlbum(id: id, name: s.album ?? "Album", artist: s.artist, songCount: nil,
                                               year: s.year, artistId: s.artistId)))
            } else {
                self?.flash(artist ? "Artist not known" : "Album not known")
            }
        }
        if (artist ? song.artistId : song.albumId) != nil { show(song); return }
        Task { @MainActor in
            if let p = player, let data = try? await p.libraryGet("getSong", ["id": song.id]),
               let full = try? Subsonic.oneSong(data) {
                detailsCache[song.id] = full
                show(full)
            } else {
                flash("Can't reach the server")
            }
        }
    }

    /// A short line above the now-playing bar.
    func flash(_ text: String, seconds: Double = 2) {
        radioMessage = text
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            if radioMessage == text { radioMessage = nil }
        }
    }

    /// The playing song as a library song (for menus).
    var nowSong: LibrarySong? {
        guard let id = now.id else { return nil }
        if let d = details, d.id == id { return d }
        return LibrarySong(id: id, title: now.title, artist: now.artist, album: now.album)
    }

    // MARK: Shuffle, repeat, sleep, feedback, downloads

    func toggleShuffle() {
        player?.setShuffle(!now.shuffle, original: nil)
        tick()
        upNext = player?.offlineUpNext() ?? []
    }

    func cycleRepeat() {
        let next = ["off": "all", "all": "one", "one": "off"][now.repeatMode] ?? "off"
        player?.setRepeat(next)
        tick()
    }

    /// Minutes, or 0 for the end of this song; nil turns it off.
    func setSleep(minutes: Int?) {
        guard let p = player else { return }
        switch minutes {
        case nil: p.sleepTimer = nil; flash("Sleep timer off")
        case 0?: if let id = now.id { p.sleepTimer = .endOfSong(id); flash("Stops after this song") }
        case let m?: p.sleepTimer = .at(Date().addingTimeInterval(Double(m) * 60)); flash("Stops in \(m) min")
        }
        tick()
    }

    func dislike(_ song: LibrarySong) {
        guard let p = player else { return }
        Task { @MainActor in
            do {
                try await p.dislike(song.id, title: song.title, artist: song.artist)
                flash("Got it: the AI DJ won't pick \(song.title) again")
                tick()
                upNext = p.offlineUpNext()
            } catch {
                flash("Couldn't save that: \(error.localizedDescription)", seconds: 3)
            }
        }
    }

    func download(_ songs: [LibrarySong]) {
        guard let p = player, !songs.isEmpty else { return }
        let todo = songs.filter { !p.isStored($0.id) }
        p.download(songs.map(NativeSong.init))
        flash(todo.isEmpty ? "Already on this iPhone (kept)" : "Downloading \(todo.count) song\(todo.count == 1 ? "" : "s")", seconds: 3)
    }
    private var timer: Timer?

    init(player: OfflinePlayer?) {
        self.player = player
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    func shutdown() { timer?.invalidate() }

    func tick() {
        guard let p = player else { return }
        let before = now.id
        var n = p.offlineNowPlaying()
        // With no web app nobody says what the other device does, and Play plays ours (see takeOver).
        n.following = n.playingOn != nil && !n.playing && NativeAudioPlugin.shared?.hasListeners("remoteCommand") == true
        if PlayOnModel.shared.show(in: &n) { n.following = true } else if n.following { n.position = countedOn(n) } else { heard = nil }
        now = n
        // Only on change: a list being dragged must not be replaced under the finger.
        if showNow { let u = p.offlineUpNext(); if u != upNext { upNext = u } }
        if now.id != before, let id = now.id { songChanged(id) }
    }

    /// Where the other device's song was when we last heard, and when that was.
    private var heard: (id: String?, position: Double, at: Date)?

    /// Its position arrives only now and then: count on from there, to the end of the song.
    private func countedOn(_ n: NowInfo) -> Double {
        if heard?.id != n.id || heard?.position != n.position { heard = (n.id, n.position, Date()) }
        let at = n.position + max(0, Date().timeIntervalSince(heard?.at ?? Date()))
        return n.duration > 0 ? min(at, n.duration) : at
    }

    /// Jump within the song. It can't reach another device: it would only move this phone's copy.
    func seek(_ sec: Double) {
        if now.following { PlayOnModel.shared.press(.seek(sec)); return }
        player?.offlineSeek(sec)
    }

    // MARK: Details and lyrics of what is playing

    /// Everything the server knows about the playing song (year, genre, format, plays).
    @Published var details: LibrarySong?
    @Published var lyrics: Lyrics?
    @Published var lyricsState: LyricsState = .none
    enum LyricsState { case none, loading, loaded, missing, offline }

    var detailsCache: [String: LibrarySong] = [:]
    private var lyricsTask: Task<Void, Never>?

    private func songChanged(_ id: String) {
        details = detailsCache[id]
        lyrics = nil
        lyricsState = .loading
        lyricsTask?.cancel()
        let info = now
        lyricsTask = Task { [weak self] in
            await self?.loadDetails(id)
            await self?.loadLyrics(id, info)
        }
    }

    /// The server can be reached again: what the playing song has to do without so far.
    func loadMissing() {
        if let id = now.id, details == nil || lyricsState == .offline { songChanged(id) }
    }

    private func loadDetails(_ id: String) async {
        guard detailsCache[id] == nil, let p = player,
              let data = try? await p.libraryGet("getSong", ["id": id]),
              let song = try? Subsonic.oneSong(data) else { return }
        detailsCache[id] = song
        if now.id == id { details = song }
    }

    /// Lyrics come from the phone when saved, else from the server, and are saved for
    /// offline: every song heard online keeps its lyrics.
    private func loadLyrics(_ id: String, _ info: NowInfo) async {
        if let saved = LyricsStore.load(id) {
            if now.id == id { lyrics = saved; lyricsState = saved.isEmpty ? .missing : .loaded }
            return
        }
        guard let p = player else { return }
        let title = info.title, artist = details?.artist ?? info.artist
        guard !title.isEmpty, !artist.isEmpty else { if now.id == id { lyricsState = .missing }; return }
        var params = ["songId": id, "title": title, "artist": artist]
        if let a = info.album { params["album"] = a }
        if info.duration > 0 { params["duration"] = String(Int(info.duration)) }
        do {
            let l = try Lyrics.parse(try await p.apiGet("api/lyrics", params))
            LyricsStore.save(l, id)
            guard now.id == id else { return }
            lyrics = l
            lyricsState = l.isEmpty ? .missing : .loaded
        } catch {
            if now.id == id { lyricsState = .offline }
        }
    }

    func openNow() {
        upNext = player?.offlineUpNext() ?? []
        showNow = true
        presenter?()
    }

    /// Top up Up next from the AI DJ when it runs low (when the web app can't).
    var keepPlaying: Bool {
        get { player?.keepPlaying ?? true }
        set { player?.keepPlaying = newValue; objectWillChange.send() }
    }

    @Published var radioMessage: String?

    func startRadio(kind: String, id: String, name: String) {
        guard let p = player else { return }
        radioMessage = "Starting \(name) radio…"
        Task { @MainActor in
            do {
                let n = try await p.startRadio(kind: kind, id: id)
                if n > 0 { p.playingFrom = "\(name) radio" }
                radioMessage = n < 0 ? nil : n == 0 ? "No songs found for \(name) radio" : "Playing \(name) radio · \(n) songs"
                tick()
            } catch {
                radioMessage = "Radio failed: \(error.localizedDescription)"
            }
            if let shown = radioMessage {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                if radioMessage == shown { radioMessage = nil } // not a newer message
            }
        }
    }

    /// Edit Up next; the list on screen follows at once.
    func edit(_ e: QueueEdit) {
        guard let p = player else { return }
        p.editQueue(e)
        upNext = p.offlineUpNext()
        tick()
    }

    /// Songs like the one playing, blended into Up next.
    func moreLikeThis() {
        guard let p = player, now.id != nil else { return }
        guard p.moreLikeThis() else { return flash("AIDJ isn't loaded yet: open the AIDJ tab once", seconds: 3) }
        flash("Finding songs like \(now.title)…", seconds: 25) // until the web app says what came of it
    }

    /// Pick a playlist (or make one) for the song playing and everything after it.
    func saveQueue() {
        guard let p = player else { return }
        Task { @MainActor in
            let songs = await p.fullQueue()
            if songs.isEmpty { flash("Nothing to save") } else { open(.addToPlaylist(songs)) }
        }
    }

    func toggleLike() {
        guard let p = player, let id = now.id else { return }
        let liked = !(now.liked ?? false)
        p.setLike(id, liked: liked, title: now.title, artist: now.artist)
        now.liked = liked
    }
}

/// Lyrics saved on the phone (Application Support/aidj-lyrics), so stored songs have them offline.
enum LyricsStore {
    private static let dir: URL = {
        let d = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("aidj-lyrics", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()

    private static func file(_ songId: String) -> URL {
        let safe = songId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? songId
        return dir.appendingPathComponent(safe + ".json")
    }

    static func load(_ songId: String) -> Lyrics? {
        guard let data = try? Data(contentsOf: file(songId)) else { return nil }
        return try? JSONDecoder().decode(Lyrics.self, from: data)
    }

    /// When each word is sung (`WordTimes`), for these lyrics and no others.
    private struct Words: Codable {
        /// Goes up when they are found better: those of before are looked for again.
        static let now = 2
        let version: Int, lines: [Double], times: [[Double]]
    }

    static func words(_ songId: String, for lyrics: Lyrics) -> [[Double]]? {
        guard let data = try? Data(contentsOf: file(songId + ".words")), let saved = try? JSONDecoder().decode(Words.self, from: data),
              saved.version == Words.now, saved.lines == lyrics.synced.map(\.time) else { return nil }
        return saved.times
    }

    static func save(words times: [[Double]], _ songId: String, for lyrics: Lyrics) {
        try? JSONEncoder().encode(Words(version: Words.now, lines: lyrics.synced.map(\.time), times: times)).write(to: file(songId + ".words"), options: .atomic)
    }

    /// Songs with none are saved too ("no lyrics"), so offline doesn't keep asking.
    static func save(_ lyrics: Lyrics, _ songId: String) {
        try? JSONEncoder().encode(lyrics).write(to: file(songId), options: .atomic)
    }
}

/// The bar above the tabs: what is playing, with controls; tap it for Now Playing.
@available(iOS 15.0, *)
struct NowBar: View {
    @ObservedObject var now: NowModel

    var body: some View {
        if let msg = now.radioMessage {
            Text(msg).font(.footnote).foregroundColor(.secondary)
                .frame(maxWidth: .infinity).padding(.vertical, 6).background(.bar)
        }
        if now.now.id != nil {
            VStack(spacing: 6) {
                ProgressView(value: now.duration > 0 ? min(1, now.position / now.duration) : 0)
                HStack(spacing: 18) {
                    Button { now.openNow() } label: {
                        HStack {
                            NowArt(url: now.now.art, image: now.now.image, size: 40)
                            VStack(alignment: .leading) {
                                // The whole bar opens Now Playing; the song and artist links live there.
                                Text(now.now.title).font(.subheadline.bold()).lineLimit(1)
                                if let device = now.now.playingOn {
                                    Label("Playing on \(device)", systemImage: "hifispeaker.fill")
                                        .font(.caption).foregroundColor(.green).lineLimit(1)
                                } else {
                                    Text(now.now.artist).font(.caption).foregroundColor(.secondary).lineLimit(1)
                                }
                            }
                            Spacer()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Button { now.player?.offlinePrevious() } label: { Image(systemName: "backward.fill") }
                    Button { now.player?.offlineToggle() } label: {
                        Image(systemName: now.playing ? "pause.fill" : "play.fill").font(.title2)
                    }
                    Button { now.player?.offlineNext() } label: { Image(systemName: "forward.fill") }
                }
            }
            .padding(.horizontal).padding(.vertical, 8)
            .background(.ultraThinMaterial)
            // Several bars can be on screen (tabs, pushed pages): only one may present.
            .sheet(isPresented: Binding(get: { now.showNow && now.presenter == nil },
                                        set: { if !$0 { now.showNow = false } })) { NowPlayingSheet(model: now) }
        }
    }
}

@available(iOS 15.0, *)
struct OfflineView: View {
    @ObservedObject var model: OfflineModel
    @ObservedObject var now: NowModel
    @ObservedObject private var connection = Connection.shared
    @State private var confirmNoInfo = false

    init(model: OfflineModel) {
        self.model = model
        self.now = model.nowModel
    }

    var body: some View {
        let list = model.visible // filtered and sorted: once per redraw
        NavigationView {
            VStack(spacing: 0) {
                if model.online {
                    if model.showOnlineBanner {
                        Button { model.onRetry?() } label: {
                            Label("You're back online. Open AIDJ", systemImage: "wifi")
                                .frame(maxWidth: .infinity).padding(10)
                        }
                        .background(Color.green.opacity(0.2))
                    }
                }
                List {
                    if !model.online {
                        Label("No connection to AIDJ. It comes back by itself as soon as there is one.", systemImage: "wifi.slash")
                            .font(.footnote).foregroundColor(.secondary)
                    }
                    if !model.songs.isEmpty {
                        Section {
                            // As on the other song lists: they play, and count, what the search leaves.
                            if let first = list.first {
                                PlayShuffleRow(count: list.count == 1 ? "1 song" : "\(list.count) songs",
                                               play: { model.play(first) }, shuffle: { model.shuffle() })
                            }
                            HStack {
                                Text("\(ByteCountFormatter.string(fromByteCount: model.totals.bytes, countStyle: .file)) on this iPhone")
                                    .font(.caption).foregroundColor(.secondary)
                                Spacer()
                                Text("Sort").foregroundColor(.secondary)
                                Picker("Sort", selection: $model.sort) {
                                    ForEach(OfflineModel.Sort.allCases) { Text($0.rawValue).tag($0) }
                                }
                                .pickerStyle(.menu)
                                .labelsHidden() // in a List its own label goes left, beside the size
                            }
                        }
                    }
                    Section {
                        if list.isEmpty {
                            Text(model.songs.isEmpty
                                 ? "No songs stored yet. Songs you play while online are saved for offline listening."
                                 : "No matches.")
                                .foregroundColor(.secondary)
                        }
                        ForEach(list) { song in
                            Button { model.play(song) } label: { OfflineRow(song: song, isNow: song.id == now.now.id) }
                                .buttonStyle(.plain)
                                .swipeActions {
                                    Button(role: .destructive) { model.remove([song.id]) } label: {
                                        Label("Remove", systemImage: "trash")
                                    }
                                }
                                .contextMenu {
                                    Button { now.edit(.playNext([NativeSong(song)])) } label: {
                                        Label("Play next", systemImage: "text.insert")
                                    }
                                    Button { now.edit(.addToQueue([NativeSong(song)])) } label: {
                                        Label("Add to queue", systemImage: "text.append")
                                    }
                                    if model.online {
                                        let ls = LibrarySong(id: song.id, title: song.title, artist: song.artist,
                                                             album: song.album, albumId: song.albumId)
                                        Button { now.goTo(artist: false, song: ls) } label: { Label("Go to album", systemImage: "square.stack") }
                                        Button { now.goTo(artist: true, song: ls) } label: { Label("Go to artist", systemImage: "music.mic") }
                                    }
                                    Button(role: .destructive) { model.remove([song.id]) } label: {
                                        Label("Remove from iPhone", systemImage: "trash")
                                    }
                                }
                                .swipeActions(edge: .leading) {
                                    Button { now.edit(.playNext([NativeSong(song)])) } label: {
                                        Label("Play next", systemImage: "text.insert")
                                    }
                                    .tint(.orange)
                                }
                        }
                    }
                    if !model.noInfo.isEmpty {
                        Section {
                            Button(role: .destructive) { confirmNoInfo = true } label: {
                                Label("Remove \(model.noInfo.count) songs with no info", systemImage: "trash")
                            }
                        } footer: {
                            Text(model.online
                                 ? "AIDJ asks the server for their title and cover when this screen opens. Swipe a song left to remove just that one."
                                 : "Swipe a song left to remove just that one.")
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .searchable(text: $model.query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search stored songs")
                .refreshable { model.reload() }
                NowBar(now: now)
            }
            .navigationTitle(model.online ? "On this iPhone" : "Offline")
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    if connection.isTrying { ProgressView() } else if !model.online { Button("Try again") { connection.tryAgain() } }
                }
            }
        }
        .navigationViewStyle(.stack)
        .confirmationDialog("Remove \(model.noInfo.count) songs with no info from this iPhone?",
                            isPresented: $confirmNoInfo, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { model.remove(Set(model.noInfo.map(\.id))) }
        }
    }
}

@available(iOS 15.0, *)
struct OfflineRow: View {
    let song: NativeTrackCache.StoredSong
    let isNow: Bool

    var body: some View {
        HStack(spacing: 12) {
            OfflineArt(url: song.art, size: 44)
            VStack(alignment: .leading, spacing: 2) {
                Text(song.title).font(.body).foregroundColor(isNow ? .accentColor : .primary).lineLimit(1)
                Text([song.artist, song.album ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.caption).foregroundColor(.secondary).lineLimit(1)
            }
            Spacer()
            if let d = song.durationSec {
                Text(String(format: "%d:%02d", Int(d) / 60, Int(d) % 60))
                    .font(.caption.monospacedDigit()).foregroundColor(.secondary)
            }
        }
        .contentShape(Rectangle())
    }
}

@available(iOS 15.0, *)
struct OfflineArt: View {
    let url: URL?
    let size: CGFloat

    var body: some View {
        Group {
            if let url, let img = OfflineArt.image(url) {
                Image(uiImage: img).resizable().scaledToFill()
            } else {
                ZStack {
                    Color.secondary.opacity(0.2)
                    Image(systemName: "music.note").foregroundColor(.secondary)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private static let cache: NSCache<NSURL, UIImage> = {
        let c = NSCache<NSURL, UIImage>()
        c.countLimit = 300
        return c
    }()

    static func image(_ url: URL) -> UIImage? {
        if let hit = cache.object(forKey: url as NSURL) { return hit }
        guard let img = UIImage(contentsOfFile: url.path)?.preparingThumbnail(of: CGSize(width: 120, height: 120)) else { return nil }
        cache.setObject(img, forKey: url as NSURL)
        return img
    }
}

@available(iOS 15.0, *)
final class OfflineHostingController: UIHostingController<OfflineView> {
    init(model: OfflineModel) {
        super.init(rootView: OfflineView(model: model))
        modalPresentationStyle = .fullScreen
    }

    @MainActor required dynamic init?(coder: NSCoder) { fatalError("not used") }
}
