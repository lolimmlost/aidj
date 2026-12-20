import Foundation
import SwiftUI
import UIKit
import Network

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
}

/// A song in Up next.
struct QueuedSong: Equatable {
    let id: String
    let title: String
    let artist: String
}

/// An edit to what plays after the current song (positions count from the next song).
enum QueueEdit {
    case playNext([NativeSong])
    case addToQueue([NativeSong])
    case remove(at: Int)
    case move(from: Int, to: Int)
    case clear
    case jump(to: Int)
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

    init(_ s: NativeTrackCache.StoredSong) {
        id = s.id; title = s.title; artist = s.artist; album = s.album; albumId = s.albumId
        durationSec = s.durationSec; file = s.file; art = s.art; liked = nil
    }

    init(_ s: LibrarySong) {
        id = s.id; title = s.title; artist = s.artist; album = s.album; albumId = s.albumId
        durationSec = s.durationSec; file = nil; art = nil; liked = s.starred
    }
}

protocol OfflinePlayer: AnyObject {
    /// Play this list from `index`; native owns the queue, and the web app follows.
    func nativePlay(_ songs: [NativeSong], from index: Int)
    /// Like or unlike. Sent through the web app, or saved to send later.
    func setLike(_ songId: String, liked: Bool, title: String, artist: String)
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
    private let monitor = NWPathMonitor()

    init(now: NowModel, load: @escaping () -> [NativeTrackCache.StoredSong], totals: @escaping () -> TrackStore.Totals) {
        nowModel = now
        self.load = load
        self.loadTotals = totals
        reload()
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                guard let self else { return }
                self.online = path.status == .satisfied
                self.fillInfoOnce()
            }
        }
        monitor.start(queue: .global(qos: .utility))
    }

    func shutdown() {
        nowModel.shutdown()
        monitor.cancel()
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

    /// Once per screen while online: fetch info the server has for songs stored without it.
    private func fillInfoOnce() {
        guard online, !askedForInfo, !noInfo.isEmpty else { return }
        askedForInfo = true
        player?.offlineFillInfo { [weak self] n in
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
        nowModel.tick()
    }

    func shuffle() {
        let list = visible.shuffled()
        guard !list.isEmpty else { return }
        player?.nativePlay(list.map(NativeSong.init), from: 0)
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
        now = p.offlineNowPlaying()
        // Only on change: a list being dragged must not be replaced under the finger.
        if showNow { let u = p.offlineUpNext(); if u != upNext { upNext = u } }
        if now.id != before, let id = now.id { songChanged(id) }
    }

    // MARK: Details and lyrics of what is playing

    /// Everything the server knows about the playing song (year, genre, format, plays).
    @Published var details: LibrarySong?
    @Published var lyrics: Lyrics?
    @Published var lyricsState: LyricsState = .none
    enum LyricsState { case none, loading, loaded, missing, offline }

    private var detailsCache: [String: LibrarySong] = [:]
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

    /// Edit Up next; the list on screen follows at once.
    func edit(_ e: QueueEdit) {
        guard let p = player else { return }
        p.editQueue(e)
        upNext = p.offlineUpNext()
        tick()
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
        if now.now.id != nil {
            VStack(spacing: 6) {
                ProgressView(value: now.duration > 0 ? min(1, now.position / now.duration) : 0)
                HStack(spacing: 18) {
                    Button { now.openNow() } label: {
                        HStack {
                            NowArt(url: now.now.art, image: now.now.image, size: 40)
                            VStack(alignment: .leading) {
                                Text(now.now.title).font(.subheadline.bold()).lineLimit(1)
                                Text(now.now.artist).font(.caption).foregroundColor(.secondary).lineLimit(1)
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
    @State private var confirmNoInfo = false

    init(model: OfflineModel) {
        self.model = model
        self.now = model.nowModel
    }

    var body: some View {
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
                    Section {
                        HStack {
                            // Not a Label: in a List its icon takes the accent colour, blue on blue.
                            Button { model.shuffle() } label: {
                                HStack(spacing: 6) { Image(systemName: "shuffle"); Text("Shuffle") }
                                    .foregroundColor(.white)
                            }
                            .buttonStyle(.borderedProminent)
                            Spacer()
                            Picker("Sort", selection: $model.sort) {
                                ForEach(OfflineModel.Sort.allCases) { Text($0.rawValue).tag($0) }
                            }
                            .pickerStyle(.menu)
                        }
                    } footer: {
                        Text("\(model.totals.count) songs on this iPhone · \(ByteCountFormatter.string(fromByteCount: model.totals.bytes, countStyle: .file))")
                    }
                    Section {
                        if model.visible.isEmpty {
                            Text(model.songs.isEmpty
                                 ? "No songs stored yet. Songs you play while online are saved for offline listening."
                                 : "No matches.")
                                .foregroundColor(.secondary)
                        }
                        ForEach(model.visible) { song in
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
                .searchable(text: $model.query, prompt: "Search stored songs")
                .refreshable { model.reload() }
                NowBar(now: now)
            }
            .navigationTitle(model.online ? "On this iPhone" : "Offline")
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    if !model.online { Button("Try again") { model.onRetry?() } }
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
