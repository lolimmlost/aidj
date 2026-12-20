# iOS native code

The iOS app is a Capacitor shell around the web app, plus native Swift for
everything that must keep working while the phone is locked (iOS suspends the
web view's JavaScript then, but not the app). The Swift is being pulled into a
Capacitor-free core, **AIDJKit**, so that a SwiftUI app (#560) can be built
from the same pieces instead of a rewrite.

## Layout

| Path | What | Depends on |
|---|---|---|
| `mobile/ios/AIDJKit/Sources/AIDJKit/` | The core: models, server client, mix math; later the queue and the player engine | Foundation, AVFoundation only |
| `mobile/ios/AIDJKit/Tests/` | `swift test` on a Mac, no simulator | |
| `mobile/ios-plugin/` | The Capacitor bridge (`NativeAudioPlugin`), the DJ screen (`NativeDJ.swift`) | AIDJKit, Capacitor, UIKit, SwiftUI, WebKit |

The shell's build (`~/aidj-build.sh` on the osx-2 Mac) copies every `.swift`
and `.m` from both folders flat into the App target, so the core needs no
`import`. A SwiftUI app would depend on the `AIDJKit` package instead.

Rules for `Sources/AIDJKit`:
- No UIKit, WebKit or Capacitor. Pass data in (a cookie header, not a web view).
- Pure logic gets a test. Parsing is static so it can be tested without a network.
- Mark async network APIs `@available(iOS 15.0, macOS 12.0, *)`: the shell targets iOS 13.

## Where things go

| Piece | Today | Target |
|---|---|---|
| Models (`AIDJSong`, `AIDJPlaylist`, `BeatGrid`) | AIDJKit | |
| Server client (`AIDJClient`) | AIDJKit, used by the DJ | also the plugin's artwork, scrobbles, likes, AI DJ top-ups |
| Mix math (`MixMath`: sync, crossfader, bar mixes, next picks) | AIDJKit | |
| Queue rules (upcoming, previous, repeat, end of queue) | JS (`useNativeAudioEngine.ts`) + plugin | `PlayQueue` in AIDJKit, checked against shared JSON fixtures that the JS tests use too |
| Player engine (two AVPlayer decks, crossfade, recovery) | `NativeAudioPlugin.swift` | `PlayerEngine` in AIDJKit, with a delegate for events |
| Now Playing + remote commands + artwork | plugin | `NowPlayingCenter` with one owner at a time (player or DJ), replacing the DJ's hand-off hook |
| Audio session, interruptions, routes | plugin | `AudioSessionMonitor` |
| DJ engine (AVAudioEngine decks) | `NativeDJ.swift` with its UI | `DJEngine` in AIDJKit; the SwiftUI views stay in the app |
| Capacitor plugin | 1,200 lines, does everything | a thin bridge: JSObject ↔ models, events → `notifyListeners` |

## Testing

```sh
cd mobile/ios/AIDJKit && swift test        # the core, on any Mac
CAP_SERVER_URL='https://aidj.appahouse.com/?debug=true' ~/aidj-build.sh   # the app (osx-2)
```
