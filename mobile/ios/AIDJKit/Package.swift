// swift-tools-version:5.9
//
// AIDJKit: the Capacitor-free core of the iOS app (models, server client, mix
// math, and later the queue and player). The Capacitor shell compiles these
// files straight into its App target (see ~/aidj-build.sh); a SwiftUI app can
// depend on this package. Keep Sources free of UIKit, WebKit and Capacitor so
// `swift test` runs on a Mac.
import PackageDescription

let package = Package(
    name: "AIDJKit",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [.library(name: "AIDJKit", targets: ["AIDJKit"])],
    targets: [
        .target(name: "AIDJKit"),
        .testTarget(name: "AIDJKitTests", dependencies: ["AIDJKit"], resources: [.copy("Fixtures")]),
    ]
)
