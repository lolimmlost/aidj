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
| Signing in and the account (`AIDJSession`: who is signed in, `SignInClient` and `Account`: Better Auth's routes) | AIDJKit; the sheet and the web view's cookies in `NativeSignIn.swift` | the queue and device sync `join` it too, once they are wired in |
| Server client (`AIDJClient`) | AIDJKit, used by the DJ and Play on | also the plugin's artwork, scrobbles, likes, AI DJ top-ups |
| Coming back online (`Reconnect`: when to look for the server, when to load the page again) | AIDJKit; `NativeReconnect.swift` asks the server and tells the screens | |
| Mix math (`MixMath`: sync, crossfader, bar mixes, next picks) | AIDJKit | |
| Queue rules (upcoming, previous, repeat, end of queue) | JS (`useNativeAudioEngine.ts`) + plugin | `PlayQueue` in AIDJKit, checked against shared JSON fixtures that the JS tests use too. Its file (`PlayQueueStore`) is in use already: the plugin keeps its own list in it over a restart |
| Player engine (two AVPlayer decks, crossfade, recovery) | `NativeAudioPlugin.swift` | `PlayerEngine` in AIDJKit, with a delegate for events |
| Now Playing + remote commands + artwork | plugin | `NowPlayingCenter` with one owner at a time (player or DJ), replacing the DJ's hand-off hook |
| Audio session, interruptions, routes | plugin | `AudioSessionMonitor` |
| The DJ Lab (`LabSet`, `LabMixer`) | AIDJKit; `NativeLab.swift` has the screen | |
| DJ engine (AVAudioEngine decks) | `NativeDJ.swift` with its UI | `DJEngine` in AIDJKit; the SwiftUI views stay in the app |
| Capacitor plugin | 1,200 lines, does everything | a thin bridge: JSObject ↔ models, events → `notifyListeners` |

## Signing in

App and web page share one session on the server. The app has it as a token in the
Keychain, the page as its cookie, and `settle` keeps the two the same: after each page
load, when the app comes to the front, when the connection is back, and when the server
answers 401. So nothing of the app waits for the page: sign a request with
`signIn.credential`, and give a stream or a download `signIn.cookie`.

With two-factor on, "Don't ask again on this iPhone for 30 days" gives a `Trust`, Better Auth's
trust_device cookie. It has a Keychain item of its own (`trusted`), with one for each person: it stays
when you sign out, goes along with their next password, and the server gives a new one each time. The
page gets it as its cookie, and one that was given there is taken over: signing in on either counts.

What is kept for a person has to go when somebody else signs in: `signIn.join(name)`
says when. In the plugin that is `forgetPerson`; add there whatever you start to keep.

## Without the server

`Connection` (`NativeReconnect.swift`) knows whether the server can be reached, and brings the page
back when it can. A screen that loads something from the server adds `.whenServerIsBack { … }` for
what it couldn't load, and doesn't look by itself. A request sent with the plugin's `apiGet`,
`apiPost` or `libraryGet` that gets no answer makes it look.

## The DJ Lab

A set that mixes itself, drop to drop, also while the phone is locked. The web Lab (`src/lib/dj-lab`)
needs its page for that, which iOS puts to sleep, so its rules are here in Swift, in files of the same
names:

| Here | There | Checked with |
|---|---|---|
| `LabAnalysis`, `LabPlan`, `LabPick`, `LabLock` | `analysis.ts` (what a song's analysis is), `plan.ts`, `crate.ts` and `pick.ts`, `lock.ts` | `mobile/ios/fixtures/lab.json`: made-up songs, and what the web makes of them (`ios-lab.test.ts` writes it, `LabTests` reads it) |
| `LabMixer`, `LabSound` | `graph.ts` | `mobile/ios/fixtures/lab-mix.json`, from Chrome (`tools/lab-parity`) |
| `LabSet` | `engine.ts` | `LabSetTests`: whole sets in fast motion, and the beat has to go on |

Change a rule on both sides. `LabMixer.render` runs on the audio thread: it never waits and makes
nothing new, everything to play is worked out before and handed over as a `LabScore`.
`NativeLab.swift` adds the speaker, the lock screen and the screen. It mixes what the web Lab has
analysed; analysing songs itself, the A/B votes, recording and the guests' page aren't in the app.

On a Mac without a sound output (`-labQuiet`) the simulator plays to nobody.

## Visualizers

`VisualizerHost` (`NativeVizScreen.swift`) shows Paint, which has a screen of its own, or a scene.
A scene is a class that draws itself into a SwiftUI `Canvas`: `VizScene` in `NativeVizScene.swift`.
Each sound moves exactly one thing and the rest stays still. To add one, write the class and
give it a case in `VizPick`. With `hasLooks` it can be light as well, by the same setting as Paint.

- **What it hears** is `Heard`, from `SceneEar` in AIDJKit: hits and loudness of kick, bass, snare,
  hats and voice, the beat, and how quiet it is. `KickDetector` and `BandTracker` are the web's
  detectors (`src/components/visualizer`) in Swift and have to find the same hits: change both,
  `mobile/ios/fixtures/drum-hits.json` checks it. `BeatJudge` corrects their tempo, which slips on a
  kick off the beat; without proof there is no tempo at all, so a scene must do without one.
- **Where the sound comes from** is `SceneListener`. A stored song is listened through ahead of the
  player (`SongMap`, about a second of work a song, nothing is saved), and a scene asks for the
  moment that is heard: every hit is known by then, with the time it began, and so are the beat and
  how long a break lasts. That works over AirPlay as well. For a song that isn't on the phone yet
  there is the player's tap: it comes in blocks of 93 ms, some songs without saying which part.
- **The count** of a stored song comes from `SongGrid` where it can. Dance music and hip hop have one
  tempo from the first beat to the last: once enough is known (24 kicks, half a minute), all beats go
  on one straight line, through breaks and fills. The first beat of a bar is where songs change (the
  kick is back, something new plays): a multiple of 4, 8, 16 or 32 is the beginning of a bar or a
  part. Songs played by hand have no such line and keep `SceneEar`'s count. The log says which it was
  ("straight at 126.00").
- **In time:** a picture shows what is heard `SceneSound.lead` later, as long as it takes to the
  screen. What a kick moves has to be there within a picture or two; a slow swell looks nicer in a
  still and feels late. To check: a screen recording of the phone against a film cut to the beat.
- **On its way before it sounds:** `Heard.Pulse.next` are the hits of the coming second, for what has
  to be under way in time to land with one, like the balls in the tunnel. Only a stored song has them:
  a scene must do without (there they fall with the beat).
- **The lyrics:** `VizSong.lines` are the synced lines (`SungLine` in AIDJKit). Those only say when a
  line begins. For a stored song the phone listens for the words, once, and `LyricsStore` keeps their
  times: `SongVoice` separates the voice from the music (the system's sound isolation), `WordTimes`
  matches every syllable to a moment where a sound begins in it. The part that plays comes first, the
  whole song takes an iPhone 10 to 30 seconds ("scene words: the first after …" in the log). Without
  that the words share the line's time at a singer's pace. `VizSetter` sets a line in rows once, then
  each word is a shape with a place and a time; `VizMoment.place` is how far into the song it is.
  Every scene brings them in its own way.
- **A finger:** `VizMoment.finger` is where one holds the picture, `touch` the same as 0...1. A tap isn't
  one, that is for the buttons. `VizPull` is a thing that follows it closely and swings back when it
  is let go. Every scene has something to hold.
- **A break** has no kick to follow, often just one long bass note. `VizMoment.held` is how loud
  that is: whatever a bass note moves has to go on moving with it.
- **The player's clock** is only right after a jump because `load` asks for precise timing. Without
  it a FLAC or a VBR MP3 plays up to half a second beside what the player says.
- **Speed:** paint what appears many times once (`VizPaint`) and only place it. A phone that can't
  keep up, is hot or in Low Power Mode draws fewer pixels (`VizPace.pixels`), and if that isn't enough
  a scene gets a lower `detail`. How it went is in the log when a scene closes
  ("scene tunnel: 60 pictures a second …").
- **Flashes** of the whole picture come at most three times a second.
- Keep colours between 0 and 1: one above that can turn the whole picture black.
- To look at one: launch the simulator app with `-vizDemo -aidj.vizScene tunnel`.

## Testing

```sh
cd mobile/ios/AIDJKit && swift test        # the core, on any Mac
CAP_SERVER_URL='https://aidj.appahouse.com/?debug=true' ~/aidj-build.sh   # the app (osx-2)
```

CI runs the core's `swift test` on a GitHub macOS runner for every pull request (`.github/workflows/swift.yml`). The plugin in `mobile/ios-plugin/` still needs an Xcode build of the app.
