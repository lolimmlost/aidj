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
    /// AIDJ's own playlists (the ones you can edit), when the server answers.
    @Published var editable: [EditablePlaylist] = []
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
            p.knownLikes(liked.map(\.id))
            playlists = try Subsonic.playlists(pld)
            recent = try Subsonic.albumList(rd)
            loadedOnce = true
            await loadEditable()
            // History is AIDJ's own (not Navidrome): a failure here doesn't hide the rest.
            if let h = try? await historyPage(before: nil, limit: 20) { recentPlays = h.entries }
        } catch {
            self.error = "Couldn't load your library: \(error.localizedDescription)"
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

    /// `from` names the list for "Playing from …".
    func play(_ list: [LibrarySong], from index: Int, context: String? = nil) {
        player?.nativePlay(list.map(NativeSong.init), from: index)
        player?.playingFrom = context
        nowModel.tick()
    }

    /// Play the list shuffled, with shuffle on (turning it off goes back to the list's order).
    func shuffle(_ list: [LibrarySong], context: String? = nil) {
        guard !list.isEmpty else { return }
        player?.nativePlay(list.shuffled().map(NativeSong.init), from: 0)
        player?.playingFrom = context
        player?.setShuffle(true, original: list.map(\.id))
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
        // Only the user's own Liked songs list: a song's `starred` flag from album, artist or
        // search results is the shared admin account's like, not this user's.
        likeOverrides[song.id]?.on ?? liked.contains { $0.id == song.id }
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

    // MARK: Playlists (AIDJ's API: it mirrors every edit to Navidrome)

    /// One row per playlist: AIDJ's (editable unless liked/smart), then Navidrome-only ones.
    var playlistEntries: [PlaylistEntry] {
        guard !editable.isEmpty else {
            return playlists.map { PlaylistEntry(id: $0.id, name: $0.name, songCount: $0.songCount, navidromeId: $0.id, aidjId: nil, editable: false) }
        }
        let mirrored = Set(editable.compactMap(\.navidromeId))
        return editable.map { PlaylistEntry(id: "a:" + $0.id, name: $0.name, songCount: $0.songCount, navidromeId: $0.navidromeId, aidjId: $0.id, editable: $0.editable) }
            + playlists.filter { !mirrored.contains($0.id) }
                .map { PlaylistEntry(id: $0.id, name: $0.name, songCount: $0.songCount, navidromeId: $0.id, aidjId: nil, editable: false) }
    }

    func loadEditable() async {
        guard let p = player, let data = try? await p.apiGet("api/playlists", [:]),
              let list = try? AIDJPlaylists.list(data) else { return }
        editable = list
    }

    /// A playlist's songs: AIDJ's order when it has the playlist, else Navidrome's.
    func playlistSongs(_ e: PlaylistEntry) async throws -> [LibrarySong] {
        guard let p = player else { return [] }
        if let a = e.aidjId {
            let songs = try AIDJPlaylists.songs(try await p.apiGet("api/playlists/\(a)", [:]))
            if !songs.isEmpty || e.navidromeId == nil { return songs }
        }
        guard let n = e.navidromeId else { return [] }
        return try await self.songs("getPlaylist", id: n, parse: Subsonic.playlistSongs)
    }

    /// Make a playlist; its AIDJ id.
    func createPlaylist(_ name: String) async throws -> String {
        guard let p = player else { throw SubsonicError.failed("no player") }
        let data = try await p.apiPost("api/playlists", ["name": name])
        guard let o = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = (o["data"] as? [String: Any])?["id"] as? String else { throw SubsonicError.notJSON }
        return id
    }

    /// Adds them in order and returns how many were new (the server skips songs already in it).
    @discardableResult
    func addToPlaylist(_ id: String, _ songs: [LibrarySong]) async throws -> Int {
        guard let p = player, !songs.isEmpty else { return 0 }
        let list = songs.map {
            ["songId": $0.id, "artistName": $0.artist.isEmpty ? "Unknown" : $0.artist, "songTitle": $0.title.isEmpty ? "Unknown" : $0.title]
        }
        var added = 0
        for from in stride(from: 0, to: list.count, by: 500) { // the server takes 1000 at a time
            let part = Array(list[from..<min(from + 500, list.count)])
            let data = try await p.apiPost("api/playlists/\(id)/songs", ["songs": part])
            let answer = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["data"] as? [String: Any]
            added += (answer?["added"] as? NSNumber)?.intValue ?? part.count
        }
        return added
    }

    func removeFromPlaylist(_ id: String, songId: String) async throws {
        guard let p = player else { return }
        let sid = songId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? songId
        _ = try await p.apiSend("DELETE", "api/playlists/\(id)/songs/\(sid)", nil)
    }

    func reorderPlaylist(_ id: String, songIds: [String]) async throws {
        guard let p = player else { return }
        _ = try await p.apiSend("PUT", "api/playlists/\(id)/reorder", ["songIds": songIds])
    }

    func deletePlaylist(_ id: String) async throws {
        guard let p = player else { return }
        _ = try await p.apiSend("DELETE", "api/playlists/\(id)", nil)
        await load()
    }

    // MARK: Browse

    private var artistsCache: [LibraryArtist]?

    func allArtists() async throws -> [LibraryArtist] {
        if let artistsCache { return artistsCache }
        guard let p = player else { return [] }
        let a = try Subsonic.artistsIndex(try await p.libraryGet("getArtists", [:]))
        artistsCache = a
        return a
    }

    /// getAlbumList2: `type` newest / frequent / recent / random / alphabeticalByName / byGenre.
    func albumPage(type: String, genre: String?, offset: Int, size: Int = 50) async throws -> [LibraryAlbum] {
        guard let p = player else { return [] }
        var params = ["type": type, "size": String(size), "offset": String(offset)]
        if let genre { params["genre"] = genre }
        return try Subsonic.albumList(try await p.libraryGet("getAlbumList2", params))
    }

    func genres() async throws -> [LibraryGenre] {
        guard let p = player else { return [] }
        return try Subsonic.genres(try await p.libraryGet("getGenres", [:]))
    }

    func shuffleGenre(_ genre: String) async {
        guard let p = player,
              let songs = try? Subsonic.songsByGenre(try await p.libraryGet("getSongsByGenre", ["genre": genre, "count": "200"])),
              !songs.isEmpty else { return nowModel.flash("No songs found for \(genre)") }
        shuffle(songs, context: genre)
    }

    /// A random 100 from the whole library.
    func shuffleLibrary() async {
        guard let p = player,
              let songs = try? Subsonic.randomSongs(try await p.libraryGet("getRandomSongs", ["size": "100"])),
              !songs.isEmpty else { return nowModel.flash("Couldn't load songs") }
        play(songs, from: 0, context: "My library")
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
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button { model.nowModel.open(.settings) } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
            }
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
                Button { model.shuffle(model.liked, context: "Liked songs") } label: { Label("Shuffle liked songs", systemImage: "shuffle") }
            }
        }
        if !model.recentPlays.isEmpty {
            Section("Recently played") {
                let songs = model.recentPlays.prefix(5).map(\.song)
                ForEach(Array(songs.enumerated()), id: \.offset) { i, song in
                    SongRow(song: song, model: model, list: Array(songs), index: i, context: "Recently played")
                }
                NavigationLink { HistoryView(model: model) } label: { Label("All history", systemImage: "clock") }
            }
        }
        Section("Browse") {
            NavigationLink { AllArtistsView(model: model) } label: { Label("Artists", systemImage: "music.mic") }
            NavigationLink { AlbumListView(title: "Albums", type: "alphabeticalByName", model: model) } label: {
                Label("Albums", systemImage: "square.stack")
            }
            NavigationLink { GenresView(model: model) } label: { Label("Genres", systemImage: "guitars") }
            NavigationLink { AlbumListView(title: "Most played", type: "frequent", model: model) } label: {
                Label("Most played", systemImage: "chart.bar")
            }
            NavigationLink { AlbumListView(title: "Recently played albums", type: "recent", model: model) } label: {
                Label("Recently played albums", systemImage: "clock.arrow.circlepath")
            }
            NavigationLink { AlbumListView(title: "Random albums", type: "random", model: model) } label: {
                Label("Random albums", systemImage: "dice")
            }
            Button { Task { await model.shuffleLibrary() } } label: { Label("Shuffle my library", systemImage: "shuffle") }
        }
        Section("Playlists") {
            Button { model.nowModel.open(.addToPlaylist([])) } label: { Label("New playlist", systemImage: "plus") }
            if model.playlists.isEmpty && model.editable.isEmpty && !model.loading { Text("No playlists.").foregroundColor(.secondary) }
            ForEach(model.playlistEntries) { pl in
                NavigationLink {
                    SongListView(title: pl.name, model: model, radio: (pl.aidjId ?? pl.navidromeId).map { ("playlist", $0) },
                                 playlistId: pl.editable ? pl.aidjId : nil) {
                        try await model.playlistSongs(pl)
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
                    SongRow(song: song, model: model, list: model.results.songs, index: i, context: "Search")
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
            AlbumPage(album: album, model: model)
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
    @State private var loading = true
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            List {
                if loading && albums.isEmpty { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if let error { Text(error).foregroundColor(.secondary) }
                if !loading && error == nil && albums.isEmpty { Text("No albums.").foregroundColor(.secondary) }
                ForEach(albums) { AlbumLink(album: $0, model: model) }
            }
            .listStyle(.insetGrouped)
            .refreshable { await load() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle(artist.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { model.nowModel.startRadio(kind: "artist", id: artist.id, name: artist.name) } label: {
                    Image(systemName: "dot.radiowaves.left.and.right")
                }
                .accessibilityLabel("Start radio")
            }
        }
        .task { if albums.isEmpty { await load() } }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do { albums = try await model.albums(ofArtist: artist.id); error = nil } catch {
            self.error = "Couldn't load albums: \(error.localizedDescription)"
        }
    }
}

/// An album's songs, with a link to its artist.
@available(iOS 15.0, *)
struct AlbumPage: View {
    let album: LibraryAlbum
    @ObservedObject var model: LibraryModel

    var body: some View {
        SongListView(title: album.name, model: model, radio: ("album", album.id), showArtist: true) {
            try await model.songs("getAlbum", id: album.id, parse: Subsonic.albumSongs)
        }
    }
}

/// Closes a sheet the tab bar presented (UIKit presented it, so it closes it).
private struct CloseSheetKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }
extension EnvironmentValues {
    var closeSheet: (() -> Void)? {
        get { self[CloseSheetKey.self] }
        set { self[CloseSheetKey.self] = newValue }
    }
}

/// A page opened over whatever is showing (its own navigation, with Done).
@available(iOS 15.0, *)
struct PageSheet: View {
    let page: LibraryPage
    @ObservedObject var model: LibraryModel
    var close: (() -> Void)?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        content.environment(\.closeSheet, close ?? { dismiss() })
    }

    @ViewBuilder private var content: some View {
        switch page {
        case .addToPlaylist(let songs):
            PlaylistPicker(songs: songs, model: model)
        case .settings:
            SettingsView(model: model)
        case .artist(let a):
            wrapped(ArtistView(artist: a, model: model))
        case .album(let a):
            wrapped(AlbumPage(album: a, model: model))
        }
    }

    private func wrapped<V: View>(_ v: V) -> some View {
        NavigationView {
            v.toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { (close ?? { dismiss() })() } } }
        }
        .navigationViewStyle(.stack)
    }
}

/// A list of songs (playlist, album, liked) with Play and Shuffle.
@available(iOS 15.0, *)
struct SongListView: View {
    let title: String
    @ObservedObject var model: LibraryModel
    /// Liked songs page: a song unliked here leaves the list.
    var likedOnly = false
    /// Radio seed for the ⋯ menu ("album"/"playlist" and its id).
    var radio: (kind: String, id: String)? = nil
    /// AIDJ id of a playlist you can edit: remove songs, reorder, delete it.
    var playlistId: String? = nil
    /// Album pages: a link to the artist (from the songs' artist id).
    var showArtist = false
    let load: () async throws -> [LibrarySong]
    @State private var songs: [LibrarySong] = []
    @State private var loading = true
    @State private var error: String?
    @State private var editing = false
    @State private var confirmDelete = false
    @Environment(\.dismiss) private var dismiss

    @State private var filter = ""

    private var shown: [LibrarySong] {
        let base = likedOnly ? songs.filter { model.isLiked($0) } : songs
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return base }
        return base.filter {
            $0.title.lowercased().contains(q) || $0.artist.lowercased().contains(q) || ($0.album ?? "").lowercased().contains(q)
        }
    }
    /// Reordering a filtered list would mean nothing: only the whole list moves.
    private var filtering: Bool { !filter.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            List {
                if loading { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if let error { Text(error).foregroundColor(.secondary) }
                if filtering && shown.isEmpty && !loading { Text("No matches.").foregroundColor(.secondary) }
                if showArtist, let first = songs.first, let aid = first.artistId {
                    NavigationLink { ArtistView(artist: LibraryArtist(id: aid, name: first.artist), model: model) } label: {
                        Label(first.artist, systemImage: "music.mic")
                    }
                }
                if !shown.isEmpty {
                    Section {
                        PlayShuffleRow(count: shown.count == 1 ? "1 song" : "\(shown.count) songs",
                                       play: { model.play(shown, from: 0, context: title) }, shuffle: { model.shuffle(shown, context: title) })
                    }
                    Section {
                        // By position: a playlist can hold the same song twice.
                        ForEach(Array(shown.enumerated()), id: \.offset) { i, song in
                            SongRow(song: song, model: model, list: shown, index: i, context: title,
                                    onRemove: playlistId == nil ? nil : { remove(at: IndexSet(integer: i)) })
                        }
                        .onDelete(perform: playlistId == nil ? nil : remove)
                        .onMove(perform: playlistId == nil || filtering ? nil : move)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter \(title)")
            .refreshable { await reload() }
            .environment(\.editMode, .constant(editing ? .active : .inactive))
            NowBar(now: model.nowModel)
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Delete the playlist \(title)?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete playlist", role: .destructive) {
                guard let id = playlistId else { return }
                Task {
                    do { try await model.deletePlaylist(id); dismiss() } catch { self.error = "Couldn't delete: \(error.localizedDescription)" }
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                if editing {
                    Button("Done") { editing = false }
                } else if !shown.isEmpty || playlistId != nil {
                    Menu {
                        Button { model.nowModel.edit(.playNext(shown.map(NativeSong.init))) } label: {
                            Label("Play all next", systemImage: "text.insert")
                        }
                        Button { model.nowModel.edit(.addToQueue(shown.map(NativeSong.init))) } label: {
                            Label("Add all to queue", systemImage: "text.append")
                        }
                        if let radio {
                            Button { model.nowModel.startRadio(kind: radio.kind, id: radio.id, name: title) } label: {
                                Label("Start radio", systemImage: "dot.radiowaves.left.and.right")
                            }
                        }
                        Button { model.nowModel.download(shown) } label: {
                            Label("Download all", systemImage: "arrow.down.circle")
                        }
                        Button { model.nowModel.open(.addToPlaylist(shown)) } label: {
                            Label("Add all to playlist…", systemImage: "text.badge.plus")
                        }
                        if playlistId != nil {
                            Button { editing = true } label: { Label("Edit order", systemImage: "arrow.up.arrow.down") }
                            Button(role: .destructive) { confirmDelete = true } label: {
                                Label("Delete playlist", systemImage: "trash")
                            }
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
        do { songs = try await load(); error = nil } catch { self.error = "Couldn't load: \(error.localizedDescription)" }
    }

    /// `idx`: positions in the list on screen (it may be filtered).
    private func remove(at idx: IndexSet) {
        guard let id = playlistId else { return }
        let list = shown
        let gone = idx.map { list[$0] }
        for g in gone { if let i = songs.firstIndex(where: { $0.id == g.id }) { songs.remove(at: i) } }
        Task {
            do {
                for s in gone { try await model.removeFromPlaylist(id, songId: s.id) }
                await model.loadEditable()
            } catch {
                self.error = "Couldn't remove: \(error.localizedDescription)"
                await reload()
            }
        }
    }

    private func move(from: IndexSet, to: Int) {
        guard let id = playlistId else { return }
        songs.move(fromOffsets: from, toOffset: to)
        let order = songs.map(\.id)
        Task {
            do { try await model.reorderPlaylist(id, songIds: order) } catch {
                self.error = "Couldn't save the order: \(error.localizedDescription)"
                await reload()
            }
        }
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
    /// On an editable playlist: "Remove from playlist".
    var onRemove: (() -> Void)?
    /// The list's name, for "Playing from …".
    let context: String?
    /// Shown on the right in place of the length (History: the time played).
    var detail: String?
    /// Added after the subtitle (History: "skipped").
    var note: String?

    init(song: LibrarySong, model: LibraryModel, list: [LibrarySong], index: Int, context: String? = nil,
         onRemove: (() -> Void)? = nil, detail: String? = nil, note: String? = nil) {
        self.song = song
        self.model = model
        self.now = model.nowModel
        self.list = list
        self.index = index
        self.context = context
        self.onRemove = onRemove
        self.detail = detail
        self.note = note
    }

    var body: some View {
        let liked = model.isLiked(song)
        Button { model.play(list, from: index, context: context) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(song.title)
                        .foregroundColor(now.now.id == song.id ? .accentColor : .primary)
                        .lineLimit(1)
                    Text([song.subtitle, note ?? ""].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.caption).foregroundColor(.secondary).lineLimit(1)
                }
                Spacer()
                if model.player?.isStored(song.id) == true {
                    Image(systemName: "arrow.down.circle.fill").font(.caption).foregroundColor(.secondary)
                }
                if liked { Image(systemName: "heart.fill").font(.caption).foregroundColor(.pink) }
                if let detail {
                    Text(detail).font(.caption.monospacedDigit()).foregroundColor(.secondary)
                } else if let d = song.durationSec {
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
            Button { now.startRadio(kind: "song", id: song.id, name: song.title) } label: {
                Label("Start radio", systemImage: "dot.radiowaves.left.and.right")
            }
            Button { now.edit(.playNext([NativeSong(song)])) } label: { Label("Play next", systemImage: "text.insert") }
            Button { now.edit(.addToQueue([NativeSong(song)])) } label: { Label("Add to queue", systemImage: "text.append") }
            Button { now.open(.addToPlaylist([song])) } label: { Label("Add to playlist…", systemImage: "text.badge.plus") }
            Button { now.goTo(artist: false, song: song) } label: { Label("Go to album", systemImage: "square.stack") }
            Button { now.goTo(artist: true, song: song) } label: { Label("Go to artist", systemImage: "music.mic") }
            Button { model.toggleLike(song) } label: {
                Label(liked ? "Unlike" : "Like", systemImage: liked ? "heart.slash" : "heart")
            }
            if model.player?.isStored(song.id) != true {
                Button { now.download([song]) } label: { Label("Download", systemImage: "arrow.down.circle") }
            }
            if let onRemove {
                Button(role: .destructive, action: onRemove) { Label("Remove from playlist", systemImage: "minus.circle") }
            }
            Button(role: .destructive) { now.dislike(song) } label: { Label("Not for me", systemImage: "hand.thumbsdown") }
        }
    }
}

/// AIDJ's listening history, newest first, a page at a time, grouped by day.
/// Laid out like the song lists: filter, Play / Shuffle and the count, inset groups.
@available(iOS 15.0, *)
struct HistoryView: View {
    @ObservedObject var model: LibraryModel
    @State private var entries: [HistoryEntry] = []
    @State private var next: String?
    @State private var loading = false
    @State private var error: String?
    @State private var done = false
    @State private var filter = ""

    private var shown: [HistoryEntry] {
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        guard !q.isEmpty else { return entries }
        return entries.filter {
            $0.title.lowercased().contains(q) || $0.artist.lowercased().contains(q) || ($0.album ?? "").lowercased().contains(q)
        }
    }
    private var filtering: Bool { !filter.trimmingCharacters(in: .whitespaces).isEmpty }
    /// Each song once, as last played: what Play and Shuffle use.
    private var unique: [LibrarySong] {
        var seen = Set<String>()
        return shown.compactMap { seen.insert($0.songId).inserted ? $0.song : nil }
    }
    /// Plays of one day, by their position in `shown`.
    private struct Day: Identifiable {
        let id: Date
        var rows: [Int]
    }
    private var days: [Day] {
        let cal = Calendar.current
        var out: [Day] = []
        for (i, e) in shown.enumerated() {
            let d = cal.startOfDay(for: e.playedAt)
            if out.last?.id == d { out[out.count - 1].rows.append(i) } else { out.append(Day(id: d, rows: [i])) }
        }
        return out
    }

    var body: some View {
        let list = shown
        let songs = list.map(\.song)
        VStack(spacing: 0) {
            List {
                if let error { Text(error).foregroundColor(.secondary) }
                if filtering && list.isEmpty && !loading { Text(done ? "No matches." : "No matches in your last \(entries.count) plays.").foregroundColor(.secondary) }
                if !list.isEmpty {
                    Section {
                        let n = unique.count
                        PlayShuffleRow(count: (n == 1 ? "1 song" : "\(n) songs") + (done ? "" : "+"),
                                       play: { model.play(unique, from: 0, context: "History") }, shuffle: { model.shuffle(unique, context: "History") })
                    }
                }
                ForEach(days) { group in
                    Section(header: Text(Self.dayName(group.id))) {
                        ForEach(group.rows, id: \.self) { i in
                            let e = list[i]
                            SongRow(song: e.song, model: model, list: songs, index: i, context: "History",
                                    detail: e.playedAt.formatted(date: .omitted, time: .shortened),
                                    note: e.skipped ? "skipped" : nil)
                                .onAppear { if !filtering && e.id == entries.last?.id { Task { await more() } } }
                        }
                    }
                }
                // The filter only sees the plays loaded so far.
                if filtering && !done && !loading {
                    Button("Search older plays") { Task { await more() } }
                }
                if loading { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if done && entries.isEmpty { Text("No plays yet.").foregroundColor(.secondary) }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter history")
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
            self.error = "Couldn't load history: \(error.localizedDescription)"
        }
    }

    /// "Today", "Yesterday", else "Friday, December 18".
    private static func dayName(_ day: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(day) { return "Today" }
        if cal.isDateInYesterday(day) { return "Yesterday" }
        return day.formatted(.dateTime.weekday(.wide).month(.wide).day())
    }
}

/// Play and Shuffle with the count, at the top of every song list.
@available(iOS 15.0, *)
struct PlayShuffleRow: View {
    let count: String
    let play: () -> Void
    let shuffle: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: play) {
                HStack(spacing: 6) { Image(systemName: "play.fill"); Text("Play") }
                    .foregroundColor(.white).lineLimit(1).fixedSize()
            }
            .buttonStyle(.borderedProminent)
            Button(action: shuffle) {
                HStack(spacing: 6) { Image(systemName: "shuffle"); Text("Shuffle") }
                    .lineLimit(1).fixedSize()
            }
            .buttonStyle(.bordered)
            Spacer()
            Text(count).font(.caption).foregroundColor(.secondary)
        }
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

/// A row of the Playlists section.
struct PlaylistEntry: Identifiable {
    let id: String
    let name: String
    let songCount: Int?
    let navidromeId: String?
    let aidjId: String?
    let editable: Bool

    init(id: String, name: String, songCount: Int?, navidromeId: String?, aidjId: String?, editable: Bool) {
        self.id = id; self.name = name; self.songCount = songCount
        self.navidromeId = navidromeId; self.aidjId = aidjId; self.editable = editable
    }
}

/// Every artist, A to Z, filtered as you type.
@available(iOS 15.0, *)
struct AllArtistsView: View {
    @ObservedObject var model: LibraryModel
    @State private var artists: [LibraryArtist] = []
    @State private var filter = ""
    @State private var error: String?

    private var shown: [LibraryArtist] {
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? artists : artists.filter { $0.name.lowercased().contains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            List {
                if let error { Text(error).foregroundColor(.secondary) }
                if artists.isEmpty && error == nil { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if !filter.trimmingCharacters(in: .whitespaces).isEmpty && shown.isEmpty && !artists.isEmpty {
                    Text("No matches.").foregroundColor(.secondary)
                }
                ForEach(shown) { ar in
                    NavigationLink { ArtistView(artist: ar, model: model) } label: {
                        LabeledRow(title: ar.name, detail: ar.albumCount.map { "\($0) album\($0 == 1 ? "" : "s")" })
                    }
                }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter artists")
            .refreshable { await load() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle("Artists")
        .navigationBarTitleDisplayMode(.inline)
        .task { if artists.isEmpty { await load() } }
    }

    private func load() async {
        do { artists = try await model.allArtists(); error = nil } catch {
            self.error = "Couldn't load artists: \(error.localizedDescription)"
        }
    }
}

/// Albums from getAlbumList2, loading more as you scroll.
@available(iOS 15.0, *)
struct AlbumListView: View {
    let title: String
    let type: String
    var genre: String? = nil
    @ObservedObject var model: LibraryModel
    @State private var albums: [LibraryAlbum] = []
    @State private var loading = false
    @State private var done = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            List {
                if let genre {
                    Button { Task { await model.shuffleGenre(genre) } } label: { Label("Shuffle \(genre)", systemImage: "shuffle") }
                }
                if let error { Text(error).foregroundColor(.secondary) }
                ForEach(Array(albums.enumerated()), id: \.element.id) { i, al in
                    AlbumLink(album: al, model: model)
                        .onAppear { if i == albums.count - 1 { Task { await more() } } }
                }
                if loading { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if done && albums.isEmpty { Text("No albums.").foregroundColor(.secondary) }
            }
            .listStyle(.insetGrouped)
            .refreshable { albums = []; done = false; await more() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .task { if albums.isEmpty { await more() } }
    }

    private func more() async {
        guard !loading, !done else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await model.albumPage(type: type, genre: genre, offset: albums.count)
            // Random gives a new mix each time: one page is enough.
            let have = Set(albums.map(\.id))
            albums += page.filter { !have.contains($0.id) }
            done = page.count < 50 || type == "random"
            error = nil
        } catch {
            self.error = "Couldn't load albums: \(error.localizedDescription)"
        }
    }
}

@available(iOS 15.0, *)
struct GenresView: View {
    @ObservedObject var model: LibraryModel
    @State private var genres: [LibraryGenre] = []
    @State private var loading = true
    @State private var error: String?
    @State private var filter = ""

    private var shown: [LibraryGenre] {
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? genres : genres.filter { $0.name.lowercased().contains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            List {
                if loading && genres.isEmpty { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } }
                if let error { Text(error).foregroundColor(.secondary) }
                if !filter.trimmingCharacters(in: .whitespaces).isEmpty && shown.isEmpty && !genres.isEmpty {
                    Text("No matches.").foregroundColor(.secondary)
                }
                ForEach(shown) { g in
                    NavigationLink { AlbumListView(title: g.name, type: "byGenre", genre: g.name, model: model) } label: {
                        LabeledRow(title: g.name, detail: "\(g.songCount) songs · \(g.albumCount) albums")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .searchable(text: $filter, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter genres")
            .refreshable { await load() }
            NowBar(now: model.nowModel)
        }
        .navigationTitle("Genres")
        .navigationBarTitleDisplayMode(.inline)
        .task { if genres.isEmpty { await load() } }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do { genres = try await model.genres(); error = nil } catch {
            self.error = "Couldn't load genres: \(error.localizedDescription)"
        }
    }
}

/// Add songs to a playlist, or make a new one (with them in it).
@available(iOS 15.0, *)
struct PlaylistPicker: View {
    let songs: [LibrarySong]
    @ObservedObject var model: LibraryModel
    @Environment(\.dismiss) private var envDismiss
    @Environment(\.closeSheet) private var closeSheet
    private func dismiss() { (closeSheet ?? { envDismiss() })() }
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?

    private var what: String { songs.count == 1 ? songs[0].title : "\(songs.count) songs" }

    var body: some View {
        NavigationView {
            List {
                Section(songs.isEmpty ? "Name" : "New playlist") {
                    HStack {
                        TextField("Playlist name", text: $name).submitLabel(.done).onSubmit(create)
                        Button("Create", action: create)
                            .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                }
                if !songs.isEmpty {
                    Section("Add \(what) to") {
                        let lists = model.editable.filter(\.editable)
                        if lists.isEmpty { Text("No playlists yet.").foregroundColor(.secondary) }
                        ForEach(lists) { pl in
                            Button { add(to: pl.id, name: pl.name) } label: {
                                LabeledRow(title: pl.name, detail: "\(pl.songCount) songs")
                            }
                            .disabled(busy)
                        }
                    }
                }
                if let error { Text(error).foregroundColor(.red) }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(songs.isEmpty ? "New playlist" : "Add to playlist")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .overlay { if busy { ProgressView() } }
        }
        .navigationViewStyle(.stack)
        .task { await model.loadEditable() }
    }

    private func create() {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty, !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let id = try await model.createPlaylist(n)
                try await model.addToPlaylist(id, songs)
                await model.load()
                model.nowModel.flash(songs.isEmpty ? "Made \(n)" : "Made \(n) with \(what)")
                dismiss()
            } catch {
                self.error = "Couldn't make it: \(error.localizedDescription)"
            }
        }
    }

    private func add(to id: String, name: String) {
        busy = true
        Task {
            defer { busy = false }
            do {
                let added = try await model.addToPlaylist(id, songs)
                await model.loadEditable()
                if added == songs.count {
                    model.nowModel.flash("Added \(what) to \(name)")
                } else if added == 0 {
                    model.nowModel.flash(songs.count == 1 ? "\(what) is already in \(name)" : "They're all in \(name) already", seconds: 3)
                } else {
                    model.nowModel.flash("Added \(added) to \(name), \(songs.count - added) were already there", seconds: 3)
                }
                dismiss()
            } catch {
                self.error = "Couldn't add: \(error.localizedDescription)"
            }
        }
    }
}

/// The native app's own settings (the rest are in the AIDJ tab's settings).
@available(iOS 15.0, *)
struct SettingsView: View {
    @ObservedObject var model: LibraryModel
    @Environment(\.dismiss) private var envDismiss
    @Environment(\.closeSheet) private var closeSheet
    private func dismiss() { (closeSheet ?? { envDismiss() })() }
    @State private var keepPlaying = true
    @State private var variety = "medium"
    @State private var waiting = 0
    @State private var totals = TrackStore.Totals()
    @State private var webDebug = NativeAudioPlugin.shared?.webDebug ?? true
    @State private var confirmClear = false

    var body: some View {
        NavigationView {
            Form {
                Section {
                    Toggle("AI DJ", isOn: $keepPlaying)
                } header: { Text("AI DJ") } footer: {
                    Text("The same switch as in the AIDJ tab. On: every few songs the AI DJ slips in a pick to play next (drip), and when Up next runs low it adds songs like the one playing, also with the phone locked. How often and how many follow the AI DJ settings in the AIDJ tab.")
                }
                Section {
                    Picker("Variety", selection: $variety) {
                        Text("Close to the seed").tag("low")
                        Text("Balanced").tag("medium")
                        Text("Adventurous").tag("high")
                    }
                } header: { Text("Radio") } footer: {
                    Text("Start radio from any song, album, artist or playlist (long-press it, or its ⋯ menu).")
                }
                Section("On this iPhone") {
                    LabeledRow(title: "\(totals.count) songs", detail: ByteCountFormatter.string(fromByteCount: totals.bytes, countStyle: .file))
                    LabeledRow(title: "Kept (downloaded by you)", detail: ByteCountFormatter.string(fromByteCount: totals.keptBytes, countStyle: .file))
                    if waiting > 0 {
                        Text("\(waiting) download\(waiting == 1 ? "" : "s") waiting").foregroundColor(.secondary)
                        Button("Cancel waiting downloads", role: .destructive) {
                            NativeAudioPlugin.shared?.cancelDownloads()
                            waiting = 0
                        }
                    }
                }
                Section {
                    Toggle("Debug mode", isOn: $webDebug)
                    NavigationLink("Diagnostics") { DeveloperFactsView() }
                    NavigationLink("Recent log") { RecentLogView() }
                    Button("Clear songs stored automatically", role: .destructive) { confirmClear = true }
                } header: { Text("Developer") } footer: {
                    Text("Debug mode shows the console in the AIDJ tab and logs more; switching it reloads that tab. Clearing keeps the songs you downloaded.")
                }
            }
            .confirmationDialog("Clear songs stored automatically?", isPresented: $confirmClear, titleVisibility: .visible) {
                Button("Clear", role: .destructive) {
                    NativeAudioPlugin.shared?.clearAutoCache()
                    model.nowModel.flash("Cleared songs stored automatically")
                }
            } message: { Text("Songs you downloaded stay. The others download again when they play.") }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .navigationViewStyle(.stack)
        .task {
            // Count down while downloads run.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                waiting = model.player?.downloadsWaiting() ?? 0
                totals = NativeAudioPlugin.shared?.storedTotals() ?? totals
            }
        }
        .onAppear {
            guard let p = model.player else { return }
            keepPlaying = p.keepPlaying
            variety = p.radioVariety
            waiting = p.downloadsWaiting()
            totals = NativeAudioPlugin.shared?.storedTotals() ?? TrackStore.Totals()
        }
        .onChange(of: keepPlaying) { model.player?.keepPlaying = $0 }
        .onChange(of: webDebug) { NativeAudioPlugin.shared?.webDebug = $0 }
        .onChange(of: variety) { model.player?.radioVariety = $0 }
    }
}

/// Settings → Developer → Diagnostics.
@available(iOS 15.0, *)
struct DeveloperFactsView: View {
    @State private var facts: [(String, String)] = []
    var body: some View {
        List {
            ForEach(facts, id: \.0) { f in
                HStack {
                    Text(f.0)
                    Spacer()
                    Text(f.1).foregroundColor(.secondary).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                }
            }
        }
        .navigationTitle("Diagnostics")
        .task {
            while !Task.isCancelled {
                facts = NativeAudioPlugin.shared?.developerFacts() ?? []
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }
}

/// Settings → Developer → Recent log: the plugin's last diagnostic lines, newest first.
@available(iOS 15.0, *)
struct RecentLogView: View {
    @State private var lines: [String] = []
    var body: some View {
        List(Array(lines.reversed().enumerated()), id: \.offset) { _, line in
            Text(line).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        }
        .listStyle(.plain)
        .navigationTitle("Recent log")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Copy") { UIPasteboard.general.string = lines.joined(separator: "\n") }
            }
        }
        .task {
            while !Task.isCancelled {
                lines = NativeAudioPlugin.shared?.recentLog ?? []
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
}
