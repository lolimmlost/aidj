import Capacitor
import Foundation

/**
 * Which AIDJ server the app is at: the one it was built for ("home"), which takes an account, or the public
 * demo, where one tap makes a guest. Each keeps its own sign-in (AIDJSession, by address) and its own songs
 * on the phone, so nothing of one shows up in the other. NativeAudioPlugin.move(toDemo:) changes it.
 */
enum ServerChoice {
    /// mobile/build-ios.sh writes it (AIDJ_DEMO_URL). Nil: this build knows no demo.
    static let demo: URL? = (Bundle.main.object(forInfoDictionaryKey: "AIDJDemoServer") as? String).flatMap(URL.init(string:)).flatMap { $0.host == nil ? nil : $0 }
    /// As built, with what stands behind the address.
    private(set) static var home: URL?

    private static let key = "aidj.inDemo"
    static var inDemo: Bool {
        get { demo != nil && UserDefaults.standard.bool(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }

    /// The page to open.
    static var start: URL? { inDemo ? demo : home }

    /// For MainViewController, before the web view is made: it opens the right one from the start, and may show both.
    static func apply(to descriptor: InstanceDescriptor) -> InstanceDescriptor {
        home = descriptor.serverURL.flatMap(URL.init(string:))
        descriptor.allowedNavigationHostnames += [home?.host, demo?.host].compactMap { $0 }
        if inDemo { descriptor.serverURL = demo?.absoluteString }
        return descriptor
    }
}
