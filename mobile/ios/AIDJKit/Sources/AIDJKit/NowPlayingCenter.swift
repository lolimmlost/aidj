import Foundation
#if os(iOS)
import MediaPlayer
#endif

/**
 * The lock screen, Control Center, headphones and the car (#628): what they show, and who gets their
 * buttons. One owner at a time: the player, or the DJ screen while it is open. Song and buttons
 * always belong to the same one, and an owner that gives them up hands them back.
 *
 * When something happened to the music, call `refresh`: the owner is asked what it shows now, and the
 * phone is told if it doesn't know yet. So there is one of these for the whole app, and nobody else
 * writes to the phone's Now Playing. Main thread only.
 */
public final class NowPlayingCenter {
    /// What the lock screen shows.
    public struct Info: Equatable {
        /// For Like, which needs a song to like.
        public var songId: String?
        public var title: String
        public var artist: String
        public var album: String?
        public var duration: Double?
        /// Where the song is, in seconds.
        public var elapsed: Double
        /// How fast the lock screen's clock runs from there: 1 while there is sound, 0 while there is
        /// none, so also while it loads.
        public var rate: Double
        /// Asked to play: the button says pause, also while it loads.
        public var isPlaying: Bool
        public var isLiked: Bool
        public var cover: Cover?
        /// The next song's cover is fetched now, so that it shows at once when the phone is locked.
        public var nextCover: URL?

        public init(songId: String? = nil, title: String, artist: String, album: String? = nil, duration: Double? = nil, elapsed: Double = 0,
                    rate: Double = 0, isPlaying: Bool = false, isLiked: Bool = false, cover: Cover? = nil, nextCover: URL? = nil) {
            self.songId = songId
            self.title = title
            self.artist = artist
            self.album = album
            self.duration = duration
            self.elapsed = elapsed
            self.rate = rate
            self.isPlaying = isPlaying
            self.isLiked = isLiked
            self.cover = cover
            self.nextCover = nextCover
        }
    }

    public enum Cover: Equatable {
        /// To be fetched, from the server or a file.
        case at(URL)
        case picture(Picture)
    }

    public enum Button: CaseIterable { case play, pause, toggle, next, previous, seek, like }

    public enum Press: Equatable {
        case play, pause, toggle, next, previous
        case seek(Double)
        /// This song, and whether it is liked from now on: the opposite of what was shown.
        case like(songId: String, Bool)
    }

    public enum Answer { case done, noSong, failed }

    /// One that can have the lock screen.
    public final class Owner {
        let name: String
        let buttons: Set<Button>
        let info: () -> Info?
        let press: (Press) -> Answer

        /// `buttons`: the ones that do something; the others are switched off while this one has the
        /// lock screen. `info`: what to show now, nil for nothing.
        public init(_ name: String, buttons: Set<Button> = Set(Button.allCases), info: @escaping () -> Info?, press: @escaping (Press) -> Answer) {
            self.name = name
            self.buttons = buttons
            self.info = info
            self.press = press
        }
    }

    public var log: (String) -> Void = { _ in } { didSet { covers.log = log } }

    /// The last one has the lock screen.
    private var owners: [Owner] = []
    /// What the phone was told last. Nil: the next refresh tells it, whatever it is.
    private var told: Told?
    private let screen: Screen
    private let covers: Covers
    private let now: () -> Date

    /// `fetch` and `now` are for tests.
    init(screen: Screen, fetch: @escaping Covers.Fetch = Covers.fromServer, now: @escaping () -> Date = Date.init) {
        self.screen = screen
        self.now = now
        covers = Covers(fetch: fetch, now: now)
        screen.onPress = { [weak self] in self?.pressed($0, seconds: $1) ?? .failed }
        covers.onNew = { [weak self] in self?.refresh() }
    }

    // MARK: - Whose it is

    /// From now on it is this one's, until `giveUp` or until another one takes it.
    public func take(_ owner: Owner) {
        owners.removeAll { $0 === owner }
        owners.append(owner)
        handOver()
    }

    /// Back to the one who had it before.
    public func giveUp(_ owner: Owner) {
        let hadIt = owners.last === owner
        owners.removeAll { $0 === owner }
        if hadIt { handOver() }
    }

    private func handOver() {
        log("lock screen: \(owners.last?.name ?? "nobody") controls")
        screen.enable(owners.last?.buttons ?? [])
        refresh()
    }

    // MARK: - What it shows

    /// Something happened to the music, or to what is shown of it. Cheap when nothing did.
    public func refresh() {
        let info = owners.last?.info(), now = now()
        var picture: Picture?
        switch info?.cover {
        case .at(let url)?: picture = covers.show(url)
        case .picture(let p)?: picture = p
        case nil: break
        }
        if let next = info?.nextCover { covers.load(next) }
        if let told, told.stillHolds(info, picture, now: now) { return }
        told = Told(info: info, picture: picture, at: now)
        if let info { screen.show(info, picture) } else { screen.clear() }
    }

    /// A cover that is here already, for the app's own screens.
    public func picture(at url: URL) -> Picture? { covers.here(url) }

    struct Told {
        let info: Info?
        let picture: Picture?
        let at: Date

        /// The lock screen's clock runs by itself, so only a jump or a stop is news. It shows whole
        /// seconds: half a second beside it can't be seen.
        func stillHolds(_ new: Info?, _ newPicture: Picture?, now: Date) -> Bool {
            guard let info, let new else { return info == nil && new == nil }
            let clock = min(info.elapsed + info.rate * now.timeIntervalSince(at), info.duration ?? .infinity)
            guard abs(new.elapsed - clock) < 0.5 else { return false }
            var same = new
            same.elapsed = info.elapsed
            same.nextCover = info.nextCover
            return same == info && newPicture == picture
        }
    }

    // MARK: - Its buttons

    private func pressed(_ button: Button, seconds: Double?) -> Answer {
        guard let owner = owners.last, owner.buttons.contains(button) else { return .failed }
        let press: Press
        switch button {
        case .play: press = .play
        case .pause: press = .pause
        case .toggle: press = .toggle
        case .next: press = .next
        case .previous: press = .previous
        case .seek:
            guard let seconds else { return .failed }
            press = .seek(seconds)
        case .like:
            guard let info = owner.info(), let id = info.songId, !id.isEmpty else { return .noSong }
            press = .like(songId: id, !info.isLiked)
        }
        // The finger has moved the scrubber already. If nothing comes of it, the phone has to be told
        // the old place again, which it would seem to know.
        told = nil
        return owner.press(press)
    }

    /// The phone's side, or a made-up one in tests.
    protocol Screen: AnyObject {
        /// `seconds`: where the scrubber was dropped.
        var onPress: (Button, _ seconds: Double?) -> Answer { get set }
        /// These work, the others are off.
        func enable(_ buttons: Set<Button>)
        func show(_ info: Info, _ picture: Picture?)
        func clear()
    }
}

#if os(iOS)
extension NowPlayingCenter {
    public convenience init() { self.init(screen: Phone()) }

    private final class Phone: Screen {
        var onPress: (Button, Double?) -> Answer = { _, _ in .failed }
        private let center = MPNowPlayingInfoCenter.default()
        private let commands = MPRemoteCommandCenter.shared()

        init() {
            commands.likeCommand.localizedTitle = "Like"
            commands.likeCommand.localizedShortTitle = "Like"
            for button in Button.allCases {
                command(button).addTarget { [weak self] event in
                    switch self?.onPress(button, (event as? MPChangePlaybackPositionCommandEvent)?.positionTime) {
                    case .done?: return .success
                    case .noSong?: return .noActionableNowPlayingItem
                    case .failed?, nil: return .commandFailed
                    }
                }
            }
        }

        private func command(_ button: Button) -> MPRemoteCommand {
            switch button {
            case .play: return commands.playCommand
            case .pause: return commands.pauseCommand
            case .toggle: return commands.togglePlayPauseCommand
            case .next: return commands.nextTrackCommand
            case .previous: return commands.previousTrackCommand
            case .seek: return commands.changePlaybackPositionCommand
            case .like: return commands.likeCommand
            }
        }

        func enable(_ buttons: Set<Button>) {
            for button in Button.allCases { command(button).isEnabled = buttons.contains(button) }
        }

        func show(_ info: Info, _ picture: Picture?) {
            var all: [String: Any] = [
                MPMediaItemPropertyTitle: info.title,
                MPMediaItemPropertyArtist: info.artist,
                MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
                MPNowPlayingInfoPropertyElapsedPlaybackTime: info.elapsed,
                MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
                MPNowPlayingInfoPropertyPlaybackRate: info.rate,
            ]
            all[MPMediaItemPropertyAlbumTitle] = info.album
            all[MPMediaItemPropertyPlaybackDuration] = info.duration
            all[MPMediaItemPropertyArtwork] = picture?.artwork
            center.nowPlayingInfo = all
            center.playbackState = info.isPlaying ? .playing : .paused
            commands.likeCommand.isActive = info.isLiked
        }

        func clear() {
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
            commands.likeCommand.isActive = false
        }
    }
}
#endif
