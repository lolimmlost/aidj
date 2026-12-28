import CoreGraphics
import Foundation
import ImageIO
#if os(iOS)
import MediaPlayer
#endif

extension NowPlayingCenter {
    /// A cover, decoded.
    public final class Picture: Equatable {
        public let image: CGImage

        public init(_ image: CGImage) { self.image = image }

        /// Nil when this is no picture.
        convenience init?(data: Data) {
            guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
            self.init(image)
        }

        public static func == (a: Picture, b: Picture) -> Bool { a.image === b.image }

        #if os(iOS)
        public private(set) lazy var uiImage = UIImage(cgImage: image)
        /// Made once: each rewrite of the lock screen takes the same one.
        private(set) lazy var artwork = MPMediaItemArtwork(boundsSize: uiImage.size) { [uiImage] _ in uiImage }
        #endif
    }

    /// Covers by their address. The lock screen never waits for one: it is shown once it is here.
    final class Covers {
        typealias Fetch = (URL, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void

        /// One has come in.
        var onNew: () -> Void = {}
        var log: (String) -> Void = { _ in }

        /// The last 20. It drops them when it likes, also when the app leaves the front.
        private let kept = NSCache<NSURL, Picture>()
        /// So the one on the lock screen is held here, once it has come.
        private var shown: (url: URL, picture: Picture?)?
        private var loading = Set<URL>()
        /// The ones that didn't come, and when to ask again.
        private var failed: [URL: Date] = [:]
        private let fetch: Fetch
        private let now: () -> Date

        /// The shared session has the sign-in cookie.
        static let fromServer: Fetch = { URLSession.shared.dataTask(with: $0, completionHandler: $1).resume() }

        init(fetch: @escaping Fetch, now: @escaping () -> Date) {
            self.fetch = fetch
            self.now = now
            kept.countLimit = 20
        }

        func here(_ url: URL) -> Picture? { (shown?.url == url ? shown?.picture : nil) ?? kept.object(forKey: url as NSURL) }

        /// The cover for the lock screen. Nil: it is on its way, or there is none.
        func show(_ url: URL) -> Picture? {
            shown = (url, here(url))
            load(url)
            return shown?.picture
        }

        func load(_ url: URL) {
            guard here(url) == nil, !loading.contains(url), failed[url].map({ now() >= $0 }) ?? true else { return }
            loading.insert(url)
            // The answer comes on another thread, and the picture is made there.
            fetch(url) { [weak self] data, response, error in
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                let isAnswer = url.isFileURL || (200..<300).contains(status)
                let picture = isAnswer ? data.flatMap(Picture.init(data:)) : nil
                let why = "http \(status)" + (error.map { ", \($0.localizedDescription)" } ?? "")
                DispatchQueue.main.async { self?.came(picture, from: url, isFinal: isAnswer || status == 404, why: why) }
            }
        }

        private func came(_ picture: Picture?, from url: URL, isFinal: Bool, why: String) {
            loading.remove(url)
            guard let picture else {
                if failed[url] == nil { log("artwork unavailable for \(Self.name(url)) (\(why))") }
                // There is none, or it is no picture: never again. No signal or not signed in: that
                // may be over in half a minute.
                failed[url] = isFinal ? .distantFuture : now().addingTimeInterval(30)
                return
            }
            failed[url] = nil
            kept.setObject(picture, forKey: url as NSURL)
            if shown?.url == url { shown?.picture = picture }
            onNew()
        }

        /// For the log: the cover's id, without the server's address.
        private static func name(_ url: URL) -> String {
            URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "id" }?.value ?? url.lastPathComponent
        }
    }
}
