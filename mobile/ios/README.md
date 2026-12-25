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
- No UIKit, WebKit or Capacitor. Pass data in (cookies, not a web view).
- Pure logic gets a test. Parsing is static so it can be tested without a network.
- Mark async network APIs `@available(iOS 15.0, macOS 12.0, *)`: the shell targets iOS 13.

## Where things go

| Piece | Today | Target |
|---|---|---|
| Models (`AIDJSong`, `AIDJPlaylist`, `BeatGrid`) | AIDJKit | |
| Signing in (`AIDJSession`: who is signed in, `SignInClient`: Better Auth's routes) | AIDJKit; the sheet and the web view's cookies in `NativeSignIn.swift` | the queue and device sync `join` it too, once they are wired in |
| Server client (`AIDJClient`) | AIDJKit, used by the DJ and Play on | also the plugin's artwork, scrobbles, likes, AI DJ top-ups |
| Coming back online (`Reconnect`: when to look for the server, when to load the page again) | AIDJKit; `NativeReconnect.swift` asks the server and tells the screens | |
| Mix math (`MixMath`: sync, crossfader, bar mixes, next picks) | AIDJKit | |
| Queue rules (upcoming, previous, repeat, end of queue) | JS (`useNativeAudioEngine.ts`) + plugin | `PlayQueue` in AIDJKit, checked against shared JSON fixtures that the JS tests use too. Its file (`PlayQueueStore`) is in use already: the plugin keeps its own list in it over a restart |
| Player engine (two AVPlayer decks, crossfade, recovery) | `NativeAudioPlugin.swift` | `PlayerEngine` in AIDJKit, with a delegate for events |
| Now Playing + remote commands + artwork | plugin | `NowPlayingCenter` with one owner at a time (player or DJ), replacing the DJ's hand-off hook |
| Audio session, interruptions, routes | plugin | `AudioSessionMonitor` |
| DJ engine (AVAudioEngine decks) | `NativeDJ.swift` with its UI | `DJEngine` in AIDJKit; the SwiftUI views stay in the app |
| Capacitor plugin | 1,200 lines, does everything | a thin bridge: JSObject ↔ models, events → `notifyListeners` |

## Signing in

App and web page share one session on the server. The app has it as a token in the
Keychain, the page as its cookie, and `settle` keeps the two the same: after each page
load, when the app comes to the front, when the connection is back, and when the server
answers 401. So nothing of the app waits for the page: sign a request with
`signIn.credential`, and give a stream or a download `signIn.cookie`.

What is kept for a person has to go when somebody else signs in: `signIn.join(name)`
says when. In the plugin that is `forgetPerson`; add there whatever you start to keep.

## Without the server

`Connection` (`NativeReconnect.swift`) knows whether the server can be reached, and brings the page
back when it can. A screen that loads something from the server adds `.whenServerIsBack { … }` for
what it couldn't load, and doesn't look by itself. A request sent with the plugin's `apiGet`,
`apiPost` or `libraryGet` that gets no answer makes it look.

## Testing

```sh
cd mobile/ios/AIDJKit && swift test        # the core, on any Mac
CAP_SERVER_URL='https://aidj.appahouse.com/?debug=true' ~/aidj-build.sh   # the app (osx-2)
```

CI runs the core's `swift test` on a GitHub macOS runner for every pull request (`.github/workflows/swift.yml`). The plugin in `mobile/ios-plugin/` still needs an Xcode build of the app.
