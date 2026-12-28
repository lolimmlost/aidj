import Foundation
import AVFoundation
import os

/**
 * Downloads songs to the device and hands the player local files (#616, Phase 1).
 *
 * Order, like Amperfy: the current song first (while it streams), then the next
 * ones in the queue (DownloadPlan: 3 ahead; fewer in Low Power / Low Data Mode;
 * the original on Wi-Fi, MP3 320 on mobile data). One download at a time.
 *
 * Files go to Application Support/aidj-tracks, left out of iCloud backup, so iOS
 * doesn't purge them under storage pressure; TrackStore drops the least recently
 * played auto songs itself when free space falls below 1 GB.
 * The current and upcoming songs are never dropped.
 *
 * A download is stored only when complete: HTTP 200, a playable format, the
 * advertised size (originals), and a length within 3% of the song's (transcodes).
 * A failed download is retried after 30 s, 2 min and 10 min, then left until the
 * queue changes; a format iPhone can't play, or a stored file that failed to
 * play, isn't tried again this session. A 401/403 stops all downloads until the
 * next queue update. Nothing starts before the session cookie has been read.
 *
 * Every step is logged as "cache: ..." through `log` (→ Sentry [NATIVE]).
 * All state lives on `queue`; `log` is called on the main thread.
 */
final class NativeTrackCache {
    struct Item: Equatable, Codable {
        let id: String
        let url: URL
        let durationSec: Double?
        var title = ""
        var artist = ""
        var album: String?
        var artworkUrl: URL?

        var meta: TrackStore.SongMeta? {
            guard !title.isEmpty else { return nil }
            var m = TrackStore.SongMeta(title: title, artist: artist, album: album, durationSec: durationSec)
            // The cover URL carries the album id (…/getCoverArt?id=<albumId>).
            m.albumId = artworkUrl.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?
                .queryItems?.first { $0.name == "id" }?.value
            return m
        }
    }

    /// A stored song, for the offline screen.
    struct StoredSong: Identifiable {
        let id: String
        let file: URL
        let art: URL?
        let title: String
        let artist: String
        let album: String?
        let albumId: String?
        let durationSec: Double?
        let lastPlayed: Date
        let bytes: Int64
        /// False for songs stored before their info was saved: shown as "Unknown song".
        let hasInfo: Bool
    }

    /// Main-thread logger (the plugin's diag).
    var log: ((String) -> Void)?

    private let queue = DispatchQueue(label: "aidj.trackcache", qos: .utility)
    private let store: TrackStore
    private let session: URLSession
    private var conditions = DownloadPlan.Conditions(network: .wifi, lowPower: false)
    private var policy = TrackStore.Policy()
    private var cookieHeader: String?

    private var current: Item?
    private var upcoming: [Item] = []
    private var active: (item: Item, version: String, task: URLSessionDownloadTask, startedAt: Date, gen: Int)?
    /// Increases with every download, so a late callback from a cancelled task is recognised.
    private var generation = 0
    /// Songs not to download again this session (format can't play, or the stored file failed).
    private var rejected = Set<String>()
    /// The session cookie has been read at least once (downloads wait for it).
    private var cookieReady = false
    private var failures: [String: (count: Int, retryAt: Date)] = [:]
    private var authBlocked = false
    /// The player is streaming and not settled yet: start nothing new, so a
    /// download doesn't compete with the stream for bandwidth.
    private var held = false
    private var lastSpaceWarning: Date?
    /// Songs the listener asked to keep (Download), not stored yet, in order. Saved,
    /// so a closed app carries on next time.
    private var wanted: [Item] = []
    private lazy var wantedFile = store.directory.appendingPathComponent("keep-queue.json")
    private let backoff: [TimeInterval] = [30, 120, 600]

    /// `folder`: each server's songs are in their own.
    init(folder: String = "aidj-tracks") {
        let fm = FileManager.default
        var dir = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(folder, isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? dir.setResourceValues(rv)
        store = TrackStore(directory: dir)

        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 15 * 60
        cfg.httpMaximumConnectionsPerHost = 1
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        cfg.httpShouldSetCookies = false // the sign-in goes in the Cookie header
        let delegateQueue = OperationQueue()
        delegateQueue.underlyingQueue = queue
        delegateQueue.maxConcurrentOperationCount = 1
        session = URLSession(configuration: cfg, delegate: nil, delegateQueue: delegateQueue)

        queue.async {
            self.refreshSnapshot()
            if let d = try? Data(contentsOf: self.wantedFile), let w = try? JSONDecoder().decode([Item].self, from: d) {
                self.wanted = w.filter { !self.store.contains($0.id) }
            }
        }
    }

    /// Keep these songs: stored ones become kept (never dropped for space), the rest
    /// download after the songs about to play.
    func keep(_ items: [Item]) {
        queue.async {
            var added = 0
            for item in items {
                if self.store.contains(item.id) {
                    self.store.setKind(.kept, songId: item.id)
                } else if !self.wanted.contains(where: { $0.id == item.id }) {
                    self.wanted.append(item)
                    self.rejected.remove(item.id) // asked for by name: try again
                    self.failures[item.id] = nil
                    added += 1
                }
            }
            self.saveWanted()
            self.say("cache: keep \(items.count) songs (\(added) to download, \(self.wanted.count) waiting)")
            self.replan()
        }
    }

    /// Forget the downloads still waiting (what's stored stays).
    func cancelKeeps() {
        queue.async {
            let n = self.wanted.count
            let ids = Set(self.wanted.map(\.id))
            self.wanted = []
            self.saveWanted()
            if let a = self.active, ids.contains(a.item.id) { a.task.cancel(); self.active = nil }
            self.say("cache: cancelled \(n) waiting downloads")
            self.replan()
        }
    }

    /// Songs asked for with Download and not stored yet.
    func keepWaiting() -> Int { queue.sync { wanted.count } }

    private func saveWanted() {
        try? JSONEncoder().encode(wanted).write(to: wantedFile, options: .atomic)
    }

    // MARK: API (any thread)

    /// The stored file for a song, or nil. Marks it played (last to be dropped).
    /// Reads a snapshot, so the player never waits on a download being checked.
    func file(for songId: String) -> (url: URL, version: String)? {
        os_unfair_lock_lock(&snapshotLock)
        let hit = snapshot[songId]
        os_unfair_lock_unlock(&snapshotLock)
        guard let hit, FileManager.default.fileExists(atPath: hit.url.path) else { return nil }
        queue.async { self.store.file(for: songId) } // mark played
        return hit
    }

    /// Whether a song is stored (no side effects; for the offline skip).
    func has(_ songId: String) -> Bool {
        os_unfair_lock_lock(&snapshotLock)
        defer { os_unfair_lock_unlock(&snapshotLock) }
        return snapshot[songId] != nil
    }

    /// Every stored song, most recently played first.
    func storedSongs() -> [StoredSong] {
        queue.sync {
            var seen = Set<String>()
            return store.allEntries.compactMap { e in
                guard seen.insert(e.songId).inserted, let hit = snapshot[e.songId] else { return nil }
                return StoredSong(id: e.songId, file: hit.url,
                                  art: e.artFile.map { store.directory.appendingPathComponent($0) },
                                  title: e.meta?.title ?? "Unknown song", artist: e.meta?.artist ?? "",
                                  album: e.meta?.album, albumId: e.meta?.albumId, durationSec: e.meta?.durationSec,
                                  lastPlayed: e.lastUsed, bytes: e.bytes, hasInfo: e.meta != nil)
            }
        }
    }

    func totals() -> TrackStore.Totals { queue.sync { store.totals } }

    /// The stored cover for a song, when there is one (the path is fixed per song).
    func storedArt(_ songId: String) -> URL? {
        let url = store.artURL(songId: songId)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    /// songId → stored file, rebuilt after every change to the store.
    private var snapshot: [String: (url: URL, version: String)] = [:]
    private var snapshotLock = os_unfair_lock()

    private func refreshSnapshot() {
        var next: [String: (url: URL, version: String)] = [:]
        for e in store.allEntries where next[e.songId] == nil || e.version == "original" {
            next[e.songId] = (store.directory.appendingPathComponent(e.fileName), e.version)
        }
        os_unfair_lock_lock(&snapshotLock)
        snapshot = next
        os_unfair_lock_unlock(&snapshotLock)
    }

    /// The song playing now and the ones after it; downloads follow this.
    func update(current: Item?, upcoming: [Item]) {
        queue.async {
            let changed = current != self.current || upcoming != self.upcoming
            self.current = current
            self.upcoming = upcoming
            // Songs stored before their info was saved get it now, and a cover if missing.
            for item in ([current].compactMap { $0 } + upcoming) where self.store.contains(item.id) {
                let e = self.store.entry(for: item.id)
                if e?.meta == nil, let m = item.meta { self.store.setMeta(m, songId: item.id) }
                if e?.artFile == nil { self.fetchArt(item) }
            }
            if changed {
                self.authBlocked = false
                // A new queue is a fresh chance for songs that failed before.
                self.failures = self.failures.filter { $0.value.count < self.backoff.count }
                // (`rejected` stays: a new queue doesn't make those files playable.)
            }
            self.replan()
        }
    }

    func setConditions(_ c: DownloadPlan.Conditions) {
        queue.async {
            guard c != self.conditions else { return }
            let before = self.conditions
            self.conditions = c
            self.say("cache: network \(before.network.rawValue) → \(c.network.rawValue)\(c.lowPower ? " (Low Power)" : "")")
            self.replan()
        }
    }

    func setHeld(_ h: Bool) {
        queue.async {
            guard h != self.held else { return }
            self.held = h
            if !h { self.replan() }
        }
    }

    func setCookieHeader(_ header: String?) {
        queue.async {
            let first = !self.cookieReady, new = header != self.cookieHeader
            self.cookieHeader = header
            self.cookieReady = true
            if new { self.authBlocked = false } // it was the last sign-in that was refused
            if first || new { self.replan() }
        }
    }

    /// A stored file failed to play: delete it and don't download that song again this session.
    func discard(_ songId: String, why: String) {
        os_unfair_lock_lock(&snapshotLock)
        snapshot[songId] = nil
        os_unfair_lock_unlock(&snapshotLock)
        queue.async {
            let freed = self.store.remove(songIds: [songId])
            self.rejected.insert(songId)
            self.refreshSnapshot()
            self.say("cache: removed \(songId) (\(Self.mb(freed))): \(why); streaming it instead")
        }
    }

    /// Settings → Developer: drop what the app stored by itself (kept songs stay). Unlike
    /// remove(_:), the songs may download again when they come up.
    func clearAuto() {
        queue.async {
            let freed = self.store.removeAll(kind: .auto)
            self.refreshSnapshot()
            self.say("cache: cleared songs stored automatically (\(Self.mb(freed))); \(self.store.totals.count) left")
        }
    }

    /// The listener removed these songs. Not downloaded again this session, even if queued.
    func remove(_ songIds: Set<String>) {
        os_unfair_lock_lock(&snapshotLock)
        for id in songIds { snapshot[id] = nil }
        os_unfair_lock_unlock(&snapshotLock)
        queue.async {
            let freed = self.store.remove(songIds: songIds)
            self.rejected.formUnion(songIds)
            self.refreshSnapshot()
            self.say("cache: you removed \(songIds.count) song\(songIds.count == 1 ? "" : "s") (\(Self.mb(freed))); \(self.store.totals.count) left")
        }
    }

    /// Fetch title, artist, album and cover from the server (`origin` + the app's Subsonic proxy)
    /// for stored songs that have no info. `done(filled)` runs on the main thread.
    func fillMissingInfo(origin: URL, done: @escaping (Int) -> Void) {
        queue.async {
            var seen = Set<String>()
            let ids = self.store.allEntries.filter { $0.meta == nil && seen.insert($0.songId).inserted }.map(\.songId)
            guard !ids.isEmpty else { return DispatchQueue.main.async { done(0) } }
            guard let cookie = self.cookieHeader else {
                self.say("cache: can't look up \(ids.count) songs with no info yet (not signed in)")
                return DispatchQueue.main.async { done(0) }
            }
            let group = DispatchGroup()
            var filled = 0, failed = 0
            for id in ids.prefix(100) {
                var c = URLComponents(url: origin.appendingPathComponent("api/navidrome/rest/getSong"), resolvingAgainstBaseURL: false)!
                c.queryItems = [URLQueryItem(name: "id", value: id), URLQueryItem(name: "f", value: "json")]
                var req = URLRequest(url: c.url!)
                req.setValue(cookie, forHTTPHeaderField: "Cookie")
                group.enter()
                self.session.dataTask(with: req) { data, resp, _ in
                    // On `queue` (the session's delegate queue).
                    defer { group.leave() }
                    guard (resp as? HTTPURLResponse)?.statusCode == 200, let data,
                          let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let song = (root["subsonic-response"] as? [String: Any])?["song"] as? [String: Any],
                          let title = song["title"] as? String, self.store.contains(id) else { failed += 1; return }
                    var meta = TrackStore.SongMeta(title: title, artist: song["artist"] as? String ?? "",
                                                   album: song["album"] as? String,
                                                   durationSec: (song["duration"] as? NSNumber)?.doubleValue)
                    meta.albumId = song["albumId"] as? String
                    self.store.setMeta(meta, songId: id)
                    filled += 1
                    if let albumId = meta.albumId {
                        var art = URLComponents(url: origin.appendingPathComponent("api/navidrome/rest/getCoverArt"), resolvingAgainstBaseURL: false)!
                        art.queryItems = [URLQueryItem(name: "id", value: albumId), URLQueryItem(name: "size", value: "600")]
                        self.fetchArt(Item(id: id, url: c.url!, durationSec: meta.durationSec, artworkUrl: art.url))
                    }
                }.resume()
            }
            group.notify(queue: self.queue) {
                self.refreshSnapshot()
                self.say("cache: looked up songs with no info: \(filled) found, \(failed) not found")
                // Covers arrive a moment later: report after they have had a chance.
                DispatchQueue.main.asyncAfter(deadline: .now() + 2) { done(filled) }
            }
        }
    }

    /// For logs: count and size of what is stored.
    func summary() -> String {
        queue.sync {
            let t = store.totals
            return "\(t.count) songs, \(Self.mb(t.bytes))"
        }
    }

    // MARK: Planning (queue)

    private var protected: Set<String> {
        Set(([current] + upcoming.prefix(3).map { Optional($0) }).compactMap { $0?.id })
    }

    private func replan() {
        guard conditions.network != .offline else { return }
        let all = ([current].compactMap { $0 } + upcoming + wanted)
        let now = Date()
        let usable = { (id: String) in
            !self.rejected.contains(id) && (self.failures[id].map { $0.retryAt <= now && $0.count < self.backoff.count } ?? true)
        }
        var ids = DownloadPlan.order(current: current?.id, upcoming: upcoming.map(\.id),
                                     stored: { self.store.contains($0) }, c: conditions).filter(usable)
        // Downloads asked for come after the songs about to play; not in Low Data Mode.
        if ids.isEmpty, conditions.network != .constrained {
            wanted.removeAll { store.contains($0.id) }
            ids = wanted.map(\.id).filter(usable)
        }

        if let a = active, !ids.contains(a.item.id) {
            let done = a.task.countOfBytesExpectedToReceive > 0
                ? Double(a.task.countOfBytesReceived) / Double(a.task.countOfBytesExpectedToReceive) : 0
            if done < 0.5 {
                say("cache: stopped \(a.item.id) (left the queue at \(Int(done * 100))%)")
                a.task.cancel()
                active = nil
            }
        }
        guard active == nil, cookieReady, !authBlocked, !held, let next = ids.first, let item = all.first(where: { $0.id == next }) else {
            scheduleRetryIfNeeded()
            return
        }
        start(item)
    }

    private func scheduleRetryIfNeeded() {
        guard active == nil, let soonest = failures.values.filter({ $0.count < backoff.count }).map(\.retryAt).min() else { return }
        let delay = max(1, soonest.timeIntervalSinceNow)
        queue.asyncAfter(deadline: .now() + delay) { [weak self] in self?.replan() }
    }

    // MARK: Downloading (queue)

    private func start(_ item: Item) {
        guard makeRoom() else { return }
        let (version, query) = DownloadPlan.version(for: conditions)
        var comps = URLComponents(url: item.url, resolvingAgainstBaseURL: false)
        if !query.isEmpty {
            let existing = comps?.queryItems ?? []
            comps?.queryItems = existing + query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        guard let url = comps?.url else { return }
        var req = URLRequest(url: url)
        if let cookieHeader { req.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        req.setValue("AIDJ-iOS/cache", forHTTPHeaderField: "User-Agent")

        // No resuming: a resumed request returns 206 with a partial length and would
        // need its own checks; songs are small enough to fetch again.
        generation += 1
        let gen = generation
        let task = session.downloadTask(with: req) { [weak self] tmp, resp, err in
            // Runs on `queue` (the session's delegate queue). `tmp` is deleted when this returns.
            self?.finished(item, version: version, gen: gen, tmp: tmp, resp: resp, err: err)
        }
        active = (item, version, task, Date(), gen)
        say("cache: downloading \(item.id) (\(version), \(conditions.network.rawValue))")
        task.resume()
    }

    private func finished(_ item: Item, version: String, gen: Int, tmp: URL?, resp: URLResponse?, err: Error?) {
        // Only the current download's callback clears `active`; a cancelled one's comes late.
        guard active?.gen == gen else { return }
        let started = active?.startedAt ?? Date()
        active = nil
        defer { replan() }

        if let err = err as NSError? {
            if err.domain == NSURLErrorDomain, err.code == NSURLErrorCancelled { return }
            // No network: not the song's fault; the next network change replans.
            if err.domain == NSURLErrorDomain, err.code == NSURLErrorNotConnectedToInternet { return }
            fail(item, "\(err.domain) \(err.code) \(err.localizedDescription)")
            return
        }
        guard let http = resp as? HTTPURLResponse, let tmp else { return fail(item, "no response") }
        guard http.statusCode == 200 else {
            if http.statusCode == 401 || http.statusCode == 403 {
                authBlocked = true
                say("cache: download failed \(item.id): HTTP \(http.statusCode) (signed out?), pausing downloads")
                return
            }
            return fail(item, "HTTP \(http.statusCode)")
        }
        let type = http.value(forHTTPHeaderField: "Content-Type")
        guard let ext = TrackStore.fileExtension(contentType: type) else {
            rejected.insert(item.id) // won't play natively; not again this session
            if wanted.contains(where: { $0.id == item.id }) { wanted.removeAll { $0.id == item.id }; saveWanted() }
            say("cache: skipped \(item.id): \(type ?? "unknown type") can't be played on iPhone")
            return
        }
        let part = store.partURL(songId: item.id, version: version)
        do {
            try? FileManager.default.removeItem(at: part)
            try FileManager.default.moveItem(at: tmp, to: part)
            let expected = version == "original" && http.expectedContentLength > 0 ? http.expectedContentLength : nil
            let keep = wanted.contains { $0.id == item.id }
            let entry = try store.commit(songId: item.id, version: version, ext: ext, from: part, expectedBytes: expected,
                                         kind: keep ? .kept : .auto, meta: item.meta)
            let file = store.directory.appendingPathComponent(entry.fileName)
            if let problem = Self.check(file, durationSec: item.durationSec) {
                store.remove(songIds: [item.id])
                refreshSnapshot()
                return fail(item, problem)
            }
            failures[item.id] = nil
            if keep { wanted.removeAll { $0.id == item.id }; saveWanted() }
            refreshSnapshot()
            if entry.artFile == nil { fetchArt(item) }
            let secs = Date().timeIntervalSince(started)
            say(String(format: "cache: stored %@ (%@, %@, %.1fs) · %@", item.id, version, Self.mb(entry.bytes), secs,
                       "\(store.totals.count) songs, \(Self.mb(store.totals.bytes))"))
            _ = makeRoom()
        } catch {
            try? FileManager.default.removeItem(at: part)
            fail(item, "\(error)")
        }
    }

    private var artLoading = Set<String>()

    /// Save the song's cover next to it (for the offline screen and lock screen).
    private func fetchArt(_ item: Item) {
        guard let url = item.artworkUrl, cookieReady, artLoading.insert(item.id).inserted else { return }
        var req = URLRequest(url: url)
        if let cookieHeader { req.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        session.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self else { return }
            // On `queue`.
            if let data, data.count > 100, (resp as? HTTPURLResponse)?.statusCode == 200,
               self.store.contains(item.id) {
                try? data.write(to: self.store.artURL(songId: item.id), options: .atomic)
                self.store.setArt(songId: item.id)
            } else {
                self.artLoading.remove(item.id) // try again another time
            }
        }.resume()
    }

    private func fail(_ item: Item, _ why: String) {
        let n = (failures[item.id]?.count ?? 0) + 1
        let wait = n <= backoff.count ? backoff[n - 1] : 0
        failures[item.id] = (n, Date().addingTimeInterval(wait))
        if n >= backoff.count, wanted.contains(where: { $0.id == item.id }) {
            wanted.removeAll { $0.id == item.id } // gave up; Download again to retry
            saveWanted()
        }
        say("cache: download failed \(item.id): \(why) (\(n)/\(backoff.count)\(n < backoff.count ? ", retry in \(Int(wait))s" : ""))")
    }

    /// Playable, and as long as the song (a cut-off transcode is shorter).
    private static func check(_ file: URL, durationSec: Double?) -> String? {
        let asset = AVURLAsset(url: file)
        guard asset.isPlayable else { return "not playable" }
        guard let expected = durationSec, expected > 0 else { return nil }
        let got = CMTimeGetSeconds(asset.duration)
        guard got.isFinite, got > 0 else { return "no duration" }
        if abs(got - expected) > max(3, expected * 0.03) {
            return String(format: "length %.0fs, expected %.0fs", got, expected)
        }
        return nil
    }

    /// Drop least recently played auto songs until the free-space floor holds.
    /// False (and a log, at most every 10 min) when even that can't make room.
    private func makeRoom() -> Bool {
        let (free, total) = Self.diskSpace()
        guard total > 0 else { return true }
        let need = store.bytesToFree(freeBytes: free, volumeBytes: total, policy: policy)
        guard need > 0 else { return true }
        let dropped = store.evict(toFree: need, protect: protected)
        if !dropped.isEmpty {
            refreshSnapshot()
            let bytes = dropped.reduce(Int64(0)) { $0 + $1.bytes }
            say("cache: dropped \(dropped.count) songs (\(Self.mb(bytes))) for space, least recently played first")
        }
        let (freeAfter, _) = Self.diskSpace()
        if store.bytesToFree(freeBytes: freeAfter, volumeBytes: total, policy: policy) > 0 {
            if lastSpaceWarning.map({ Date().timeIntervalSince($0) > 600 }) ?? true {
                lastSpaceWarning = Date()
                say("cache: not downloading, the phone is low on space (\(Self.mb(freeAfter)) free)")
            }
            return false
        }
        return true
    }

    private static func diskSpace() -> (free: Int64, total: Int64) {
        let home = URL(fileURLWithPath: NSHomeDirectory())
        let v = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeTotalCapacityKey])
        return (v?.volumeAvailableCapacityForImportantUsage ?? 0, Int64(v?.volumeTotalCapacity ?? 0))
    }

    private static func mb(_ bytes: Int64) -> String {
        bytes >= 1_000_000_000 ? String(format: "%.2f GB", Double(bytes) / 1e9) : String(format: "%.1f MB", Double(bytes) / 1e6)
    }

    private func say(_ s: String) {
        DispatchQueue.main.async { self.log?(s) }
    }
}
