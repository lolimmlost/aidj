import SwiftUI
import UIKit

/**
 * N2-lite: the native Library tab. Liked songs, playlists, recently added
 * albums, artists, and search, read through the app's Subsonic proxy with the
 * web view's sign-in cookie. Tapping a song plays the list natively from it
 * (native owns that queue; the web app follows, see NativeAudioPlugin.nativePlay).
 *
 * Plain stock SwiftUI on purpose: function first.
 */

@available(iOS 15.0, *)
@MainActor
final class LibraryModel: ObservableObject {
    @Published var liked: [LibrarySong] = []
    @Published var playlists: [LibraryPlaylist] = []
    @Published var recent: [LibraryAlbum] = []
    /// Newest plays from AIDJ's listening history.
    @Published var recentPlays: [HistoryEntry] = []
    @Published var loading = false
    @Published var error: String?
    @Published var query = ""
    @Published var results = SearchResults()
    @Published var searching = false

    let nowModel: NowModel
    weak var player: OfflinePlayer?
    private var searchTask: Task<Void, Never>?
    private var loadedOnce = false

    init(now: NowModel, player: OfflinePlayer?) {
        nowModel = now
        self.player = player
    }

    func loadIfNeeded() {
        guard !loadedOnce else { return }
        Task { await load() }
    }

    func load() async {
        guard let p = player else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            async let l = p.libraryGet("getStarred2", [:])
            async let pl = p.libraryGet("getPlaylists", [:])
            async let r = p.libraryGet("getAlbumList2", ["type": "newest", "size": "30"])
            let (ld, pld, rd) = try await (l, pl, r)
            let fresh = try Subsonic.starredSongs(ld)
            likeOverrides = likeOverrides.filter { Date().timeIntervalSince($0.value.at) < Self.overrideKeep }
            // Recent unlikes the server may not have yet stay out of the list.
            liked = fresh.filter { likeOverrides[$0.id]?.on ?? true }
            playlists = try Subsonic.playlists(pld)
            recent = try Subsonic.albumList(rd)
            loadedOnce = true
            // History is AIDJ's own (not Navidrome): a failure here doesn't hide the rest.
            if let h = try? await historyPage(before: nil, limit: 20) { recentPlays = h.entries }
        } catch {
            self.error = "Couldn't load your library: \(error)"
        }
    }

    func search(_ q: String) {
        searchTask?.cancel()
        let q = q.trimmingCharacters(in: .whitespaces)
        guard q.count >= 2, let p = player else { results = SearchResults(); searching = false; return }
        searching = true
        searchTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000) // wait for typing to pause
            guard !Task.isCancelled else { return }
            let data = try? await p.libraryGet("search3", ["query": q, "songCount": "40", "albumCount": "20", "artistCount": "10"])
            guard !Task.isCancelled else { return }
            results = data.flatMap { try? Subsonic.search($0) } ?? SearchResults()
            searching = false
        }
    }

    func play(_ list: [LibrarySong], from index: Int) {
        player?.nativePlay(list.map(NativeSong.init), from: index)
        nowModel.tick()
    }

    func shuffle(_ list: [LibrarySong]) {
        guard !list.isEmpty else { return }
        player?.nativePlay(list.shuffled().map(NativeSong.init), from: 0)
        nowModel.tick()
    }

    /// Likes changed here, over what lists loaded earlier say (they keep their own copies).
    /// Kept for a while after a reload too: the web app saves the change a moment after the
    /// tap, so the server can still answer with the old state.
    @Published private var likeOverrides: [String: (on: Bool, at: Date)] = [:]
    private static let overrideKeep: TimeInterval = 30

    /// Like or unlike; updates every list that shows the song.
    func toggleLike(_ song: LibrarySong) {
        guard let p = player else { return }
        let on = !isLiked(song)
        p.setLike(song.id, liked: on, title: song.title, artist: song.artist)
        likeOverrides[song.id] = (on, Date())
        if on {
            if !liked.contains(where: { $0.id == song.id }) { var s = song; s.starred = true; liked.insert(s, at: 0) }
        } else {
            liked.removeAll { $0.id == song.id }
        }
        results.songs = results.songs.map { var s = $0; if s.id == song.id { s.starred = on }; return s }
        objectWillChange.send()
    }

    func isLiked(_ song: LibrarySong) -> Bool {
        likeOverrides[song.id]?.on ?? (song.starred || liked.contains { $0.id == song.id })
    }

    /// The liked songs, fresh from the server (the Liked songs page refreshes with this).
    func reloadLiked() async throws -> [LibrarySong] {
        await load()
        if let error { throw SubsonicError.failed(error) }
        return liked
    }

    func songs(_ endpoint: String, id: String, parse: (Data) throws -> [LibrarySong]) async throws -> [LibrarySong] {
        guard let p = player else { return [] }
        return try parse(try await p.libraryGet(endpoint, ["id": id]))
    }

    func historyPage(before: String?, limit: Int = 50) async throws -> (entries: [HistoryEntry], next: String?) {
        guard let p = player else { return ([], nil) }
        var params = ["limit": String(limit), "days": "365"]
        if let before { params["before"] = before }
        return try History.parse(try await p.apiGet("api/listening-history/full", params))
    }

    func albums(ofArtist id: String) async throws -> [LibraryAlbum] {
        guard let p = player else { return [] }
        return try Subsonic.artistAlbums(try await p.libraryGet("getArtist", ["id": id]))
    }
}

@available(iOS 15.0, *)
struct LibraryView: View {
    @ObservedObject var model: LibraryModel

    var body: some View {
        NavigationView {
            VStack(spacing: 0) {
                List {
                    if !model.query.trimmingCharacters(in: .whitespaces).isEmpty {
                        searchSections
                    } else {
                        librarySections
                    }
                }
                .listStyle(.insetGrouped)
                .searchable(text: $model.query, prompt: "Songs, albums, artists")
                .onChange(of: model.query) { model.search($0) }
                .refreshable { await model.load() }
                .overlay { if model.loading && model.liked.isEmpty && model.playlists.isEmpty { ProgressView() } }
                NowBar(now: model.nowModel)
            }
            .navigationTitle("Library")
        }
        .navigationViewStyle(.stack)
        .onAppear { model.loadIfNeeded() }
    }

    @ViewBuilder private var librarySections: some View {
        if let e = model.error {
            Section { Text(e).foregroundColor(.secondary); Button("Try again") { Task { await model.load() } } }
        }
        Section("Liked songs") {
            if model.liked.isEmpty && !model.loading { Text("No liked songs yet.").foregroundColor(.secondary) }
            if !model.liked.isEmpty {
                NavigationLink { SongListView(title: "Liked songs", model: model, likedOnly: true, load: { try await model.reloadLiked() }) } label: {
                    Label("All \(model.liked.count) liked songs", systemImage: "heart.fill")
                }
                Button { model.shuffle(model.liked) } label: { Label("Shuffle liked songs", systemImage: "shuffle") }
            }
        }
        if !model.recentPlays.isEmpty {
            Section("Recently played") {
                let songs = model.recentPlays.prefix(5).map(\.song)
                ForEach(Array(songs.enumerated()), id: \.offset) { i, song in
                    SongRow(song: song, model: model, list: Array(songs), index: i)
                }
                NavigationLink { HistoryView(model: model) } label: { Label("All history", systemImage: "clock") }
            }
        }
        Section("Playlists") {
            if model.playlists.isEmpty && !model.loading { Text("No playlists.").foregroundColor(.secondary) }
            ForEach(model.playlists) { pl in
                NavigationLink {
                    SongListView(title: pl.name, model: model) {
                        try await model.songs("getPlaylist", id: pl.id, parse: Subsonic.playlistSongs)
                    }
                } label: {
                    LabeledRow(title: pl.name, detail: pl.songCount.map { "\($0) songs" })
                }
            }
        }
        Section("Recently added") {
            ForEach(model.recent) { al in albumLink(al) }
        }
    }

    @ViewBuilder private var searchSections: some View {
        if model.searching && model.results.isEmpty {
            HStack { ProgressView(); Text("Searching…").foregroundColor(.secondary) }
        } else if model.results.isEmpty {
            Text("No matches.").foregroundColor(.secondary)
        }
        if !model.results.songs.isEmpty {
            Section("Songs") {
                ForEach(Array(model.results.songs.enumerated()), id: \.element.id) { i, song in
                    SongRow(song: song, model: model, list: model.results.songs, index: i)
                }
            }
        }
        if !model.results.albums.isEmpty {
            Section("Albums") { ForEach(model.results.albums) { albumLink($0) } }
        }
        if !model.results.artists.isEmpty {
            Section("Artists") {
                ForEach(model.results.artists) { ar in
                    NavigationLink { ArtistView(artist: ar, model: model) } label: {
                        LabeledRow(title: ar.name, detail: ar.albumCount.map { "\($0) albums" })
                    }
                }
            }
        }
    }

    private func albumLink(_ al: LibraryAlbum) -> some View {
        AlbumLink(album: al, model: model)
    }
}

@available(iOS 15.0, *)
struct AlbumLink: View {
    let album: LibraryAlbum
    @ObservedObject var model: LibraryModel

    var body: some View {
        NavigationLink {
            SongListView(title: album.name, model: model) {
                try await model.songs("getAlbum", id: album.id, parse: Subsonic.albumSongs)
            }
        } label: {
            LabeledRow(title: album.name, detail: [album.artist, album.year.map(String.init) ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
        }
    }
}

@available(iOS 15.0, *)
struct ArtistView: View {
    let artist: LibraryArtist
    @ObservedObject var model: LibraryModel
    @State private var albums: [LibraryAlbum] = []
    @State private var error: String?

    var body: some View {
        List {
            if let error { Text(error).foregroundColor(.secondary) }
            ForEach(albums) { AlbumLink(album: $0, model: model) }
        }
        .navigationTitle(artist.name)
        .task {
            do { albums = try await model.albums(ofArtist: artist.id) } catch { self.error = "Couldn't load albums: \(error)" }
        }
    }
}

/// A list of songs (playlist, album, liked) with Play and Shuffle.
@available(iOS 15.0, *)
struct SongListView: View {
    let title: String
    @ObservedObject var model: LibraryModel
    /// Liked songs page: a song unliked here leaves the list.
    var likedOnly = false
    let load: () async throws -> [LibrarySong]
    @State private var songs: [LibrarySong] = []
    @State private var loading = true
    @State private var error: String?

    private var shown: [LibrarySong] { likedOnly ? songs.filter { model.isLiked($0) } : songs }

    var body: some View {
        VStack(spacing: 0) {
            List {
                if loading { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if let error { Text(error).foregroundColor(.secondary) }
                if !shown.isEmpty {
                    Section {
                        HStack(spacing: 12) {
                            Button { model.play(shown, from: 0) } label: {
                                HStack(spacing: 6) { Image(systemName: "play.fill"); Text("Play") }
                                    .foregroundColor(.white).lineLimit(1).fixedSize()
                            }
                            .buttonStyle(.borderedProminent)
                            Button { model.shuffle(shown) } label: {
                                HStack(spacing: 6) { Image(systemName: "shuffle"); Text("Shuffle") }
                                    .lineLimit(1).fixedSize()
                            }
                            .buttonStyle(.bordered)
                            Spacer()
                            Text("\(shown.count) songs").font(.caption).foregroundColor(.secondary)
                        }
                    }
                    Section {
                        // By position: a playlist can hold the same song twice.
                        ForEach(Array(shown.enumerated()), id: \.offset) { i, song in
                            SongRow(song: song, model: model, list: shown, index: i)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .refreshable { await reload() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                if !shown.isEmpty {
                    Menu {
                        Button { model.nowModel.edit(.playNext(shown.map(NativeSong.init))) } label: {
                            Label("Play all next", systemImage: "text.insert")
                        }
                        Button { model.nowModel.edit(.addToQueue(shown.map(NativeSong.init))) } label: {
                            Label("Add all to queue", systemImage: "text.append")
                        }
                    } label: { Image(systemName: "ellipsis.circle") }
                }
            }
        }
        .task { if songs.isEmpty { await reload() } }
    }

    private func reload() async {
        loading = true
        defer { loading = false }
        do { songs = try await load(); error = nil } catch { self.error = "Couldn't load: \(error)" }
    }
}

@available(iOS 15.0, *)
struct SongRow: View {
    let song: LibrarySong
    @ObservedObject var model: LibraryModel
    /// Watched too, so the playing song lights up as soon as it starts.
    @ObservedObject private var now: NowModel
    let list: [LibrarySong]
    let index: Int

    init(song: LibrarySong, model: LibraryModel, list: [LibrarySong], index: Int) {
        self.song = song
        self.model = model
        self.now = model.nowModel
        self.list = list
        self.index = index
    }

    var body: some View {
        let liked = model.isLiked(song)
        Button { model.play(list, from: index) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(song.title)
                        .foregroundColor(now.now.id == song.id ? .accentColor : .primary)
                        .lineLimit(1)
                    Text(song.subtitle)
                        .font(.caption).foregroundColor(.secondary).lineLimit(1)
                }
                Spacer()
                if model.player?.isStored(song.id) == true {
                    Image(systemName: "arrow.down.circle.fill").font(.caption).foregroundColor(.secondary)
                }
                if liked { Image(systemName: "heart.fill").font(.caption).foregroundColor(.pink) }
                if let d = song.durationSec {
                    Text(String(format: "%d:%02d", Int(d) / 60, Int(d) % 60))
                        .font(.caption.monospacedDigit()).foregroundColor(.secondary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .leading) {
            Button { model.toggleLike(song) } label: {
                Label(liked ? "Unlike" : "Like", systemImage: liked ? "heart.slash" : "heart")
            }
            .tint(.pink)
        }
        .swipeActions(edge: .trailing) {
            Button { now.edit(.addToQueue([NativeSong(song)])) } label: { Label("Add to queue", systemImage: "text.append") }
                .tint(.blue)
            Button { now.edit(.playNext([NativeSong(song)])) } label: { Label("Play next", systemImage: "text.insert") }
                .tint(.orange)
        }
        .contextMenu {
            Button { now.edit(.playNext([NativeSong(song)])) } label: { Label("Play next", systemImage: "text.insert") }
            Button { now.edit(.addToQueue([NativeSong(song)])) } label: { Label("Add to queue", systemImage: "text.append") }
            Button { model.toggleLike(song) } label: {
                Label(liked ? "Unlike" : "Like", systemImage: liked ? "heart.slash" : "heart")
            }
        }
    }
}

/// AIDJ's listening history, newest first, a page at a time.
@available(iOS 15.0, *)
struct HistoryView: View {
    @ObservedObject var model: LibraryModel
    @State private var entries: [HistoryEntry] = []
    @State private var next: String?
    @State private var loading = false
    @State private var error: String?
    @State private var done = false

    var body: some View {
        VStack(spacing: 0) {
            List {
                if let error { Text(error).foregroundColor(.secondary) }
                ForEach(Array(entries.enumerated()), id: \.element.id) { i, e in
                    VStack(alignment: .leading, spacing: 2) {
                        SongRow(song: e.song, model: model, list: entries.map(\.song), index: i)
                        Text(when(e)).font(.caption2).foregroundColor(.secondary)
                    }
                    .onAppear { if i == entries.count - 1 { Task { await more() } } }
                }
                if loading { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if done && entries.isEmpty { Text("No plays yet.").foregroundColor(.secondary) }
            }
            .listStyle(.plain)
            .refreshable { entries = []; next = nil; done = false; await more() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle("History")
        .navigationBarTitleDisplayMode(.inline)
        .task { if entries.isEmpty { await more() } }
    }

    private func more() async {
        guard !loading, !done else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await model.historyPage(before: next)
            entries += page.entries
            next = page.next
            done = page.next == nil
            error = nil
        } catch {
            self.error = "Couldn't load history: \(error)"
        }
    }

    private static let relative: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f
    }()

    private func when(_ e: HistoryEntry) -> String {
        Self.relative.localizedString(for: e.playedAt, relativeTo: Date()) + (e.skipped ? " · skipped" : "")
    }
}

@available(iOS 15.0, *)
struct LabeledRow: View {
    let title: String
    let detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).lineLimit(1)
            if let detail, !detail.isEmpty { Text(detail).font(.caption).foregroundColor(.secondary).lineLimit(1) }
        }
    }
}
