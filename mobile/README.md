# AIDJ iOS app (Capacitor shell + native audio)

The iOS app is a Capacitor shell whose WKWebView loads the live server
(`server.url` in `capacitor.config.ts`), plus one native piece: the
`NativeAudio` plugin, which plays the audio in AVPlayer so it keeps going with
the screen locked (#165, #166). It is in beta: built from source and sideloaded,
not on the App Store yet (epic #560).

**Non-goal (for now):** bundling the app offline. The WKWebView loads the live
server; a standalone build is tracked in #553 and #558.

## Files

| File | Role |
|------|------|
| `capacitor.config.ts` | Points the shell at `server.url` (deployed app). No SSR bundling. |
| `src/lib/mobile/native-audio.ts` | Typed web↔native bridge + web no-op shim (the app still runs unchanged in a browser). |
| `src/lib/hooks/useNativeAudioEngine.ts` | Drives the plugin from the audio store inside the shell (PlayerBar mounts it instead of the web decks). |
| `src/lib/mobile/native-telemetry.ts` | Sends native engine events to Sentry Logs (`[NATIVE]`) and real problems as Sentry issues. |
| `src/routes/debug/native-audio.tsx` | `/debug/native-audio`: a test bench for the plugin with no web player mounted. |
| `mobile/ios-plugin/NativeAudioPlugin.swift` | The native player: two AVPlayer decks with crossfade, the native queue, Now Playing, remote commands, interruptions and stream recovery. |
| `mobile/ios-plugin/NativeDJ.swift` | The native two-deck DJ screen (AVAudioEngine + SwiftUI), opened from the DJ page. |
| `mobile/ios/AIDJKit/` | The Capacitor-free Swift core (models, server client, mix math), tested with `swift test`; see `mobile/ios/README.md`. |
| `mobile/ios-plugin/NativeAudioPlugin.m` | ObjC registration so `registerPlugin('NativeAudio')` resolves on iOS. |
| `mobile/www/index.html` | Throwaway `webDir` placeholder for `cap sync`. |
| `mobile/www/offline.html` | What the web view shows when the server's page can't be loaded; it brings up the songs stored on the phone. |
| `mobile/ios-plugin/NativeReconnect.swift` | Looks for the server while it can't be reached, loads its page again when it answers, and tells the native screens (`whenServerIsBack`). |
| `mobile/test-harness.js` | Spike-era console snippet for poking the bridge by hand; `/debug/native-audio` replaces it. |

## How playback is split

- **The store decides what plays.** `src/lib/stores/audio.ts` keeps the queue,
  AI DJ and recommendations. `useNativeAudioEngine` makes native follow it:
  play, pause, resume, seek, and a cut to a picked song.
- **Native decides when to move on.** iOS suspends the WKWebView's JavaScript
  while the phone is locked, so JS can't time a crossfade there. The hook keeps
  native's queue current with `setQueue` (the next 50 songs, cycling on
  repeat-all, plus the crossfade length and repeat mode). Native crossfades,
  advances, repeats and skips unplayable songs by itself, and reports each
  switch with `trackChanged`; the hook replays those into the store, scrobbles
  and listening history whenever JS runs again.
- **The lock screen works while JS sleeps.** Next and Back on the lock screen,
  in Control Center and on headphones move through native's queue (and the
  songs before the current one, also sent by `setQueue`), reported as
  `trackChanged` `skip` / `previous`. Back past the first 3 seconds restarts
  the song. While a house speaker or another device plays, `setQueue` says
  `remoteSkips: 'js'` and they go to JS as before. Like (`likeCommand`) is kept
  in step with the starred state (`liked` on queued tracks,
  `setNowPlayingLiked`); a tap is queued in native with its song id, sent as
  `remoteLike`, and acked with `ackRemoteLikes` once the server saved it (a
  failed save stays in native and is retried). Native only handles skips while
  it plays the store's song (#577, #617). With the AI DJ on it also keeps the
  queue filled, and after the last song, or Next on it, it goes on with the AI
  DJ's songs as soon as they are there.
- **The queue stays on the phone.** Native keeps the queue, the song and the
  place in it in a file (`PlayQueueStore`), so the app opens where it was
  closed: at once, also when its page is slow to load or doesn't come. The song
  is shown paused; Play, Next, Back and Up next work without the page. A page
  that loads gets the list from `getState` (`kept`) and compares it with the
  server's by two times: `listAt` for the list, `changedAt` for the song and
  its place. So the phone going on to its next song doesn't undo what another
  device did to the list. Music started before the page has its queue is told
  with `queueReplaced` (`unknown: false`), and the page follows the same way.
  Signing out, or somebody else signing in, empties the file.
- **Native reports back** with `positionChange` (about once a second),
  `audioStateChange` (transitions only), `trackEnded` (the native queue ran
  out), `remoteCommand` (lock screen and headset), `recovery` and `diagnostic`.
  A sleeping page hears of all this when it wakes, so the end and the presses
  say when (`at`): what is too late must not start or skip anything.

### Adding a method or event to the bridge

A method has to be added in three places: the `NativeAudioPlugin` interface in
`native-audio.ts` (and its web shim), a `CAP_PLUGIN_METHOD` line in
`NativeAudioPlugin.m`, and an `@objc func name(_ call: CAPPluginCall)` in the
Swift file. A method missing from the `.m` file builds fine and only fails on
the phone, so `src/lib/mobile/__tests__/native-bridge-contract.test.ts` checks
that the three agree, and that every event Swift sends is typed in TypeScript.

## Checked on a device

- Dec 19 2026: a 10-minute locked-phone test kept playing, and the sleep timer
  paused on time.

## Background: how far you can get without a paid Apple account (spike notes, Aug 2026)

The paid account is **not** the gate for proving this spike. The `audio`
background mode works on **free** provisioning — it's an `Info.plist` capability
(`UIBackgroundModes: [audio]`), not a restricted entitlement (Push, iCloud, App
Groups, Associated Domains… — those need the paid program). So the background
fix for #165/#166 is provable for $0. What each tier proves:

| Tier | Needs | Proves | Gap |
|------|-------|--------|-----|
| **0 — Linux only (now)** | nothing | write/typecheck bridge, config, Swift; the whole of this branch | can't `cap add ios` / compile (macOS only) |
| **1 — docker-osx + Simulator** | macOS VM, no account, no device | app loads from `server.url`; plugin registers; `play()` makes sound; Now Playing + remote-command plumbing | ❌ background/lock-screen fix **not** trustworthy — Simulator doesn't model lock/Low-Power throttling |
| **2 — free Apple ID + real iPhone on cable** | macOS + free Apple ID + device | ✅ **the actual thing** — lock screen, background 10+ min, audio survives | certs expire every **7 days** (re-deploy weekly); ≤3 sideloaded apps, ~10 app IDs/7 days |
| **3 — paid $99** | Apple Developer Program | TestFlight (OTA, no cable), no 7-day churn, restricted entitlements, App Store | not needed to prove the spike |

**The real blocker for us isn't the account — it's connecting a real device to
macOS.** Tier 2 needs the iPhone **cabled to the Mac**, and USB passthrough into
a docker-osx QEMU VM is notoriously flaky. Without a paid account you also can't
fall back to TestFlight to dodge that. Recommended order:

1. **Tier 1 in docker-osx first** — cheap, no device: confirm the app loads in
   the shell and the plugin plays audio at all.
2. Only if green, get any **real Mac for an afternoon + free Apple ID + your
   iPhone on a cable** → full background-audio proof, $0.
3. **$99** mainly earns its keep by making the device loop painless (TestFlight,
   no cable, no 7-day churn) — worth it *after* Tier 1 checks out.

## Building the app

`mobile/build-ios.sh` builds an **unsigned** `.ipa` on a Mac (a real one or
docker-osx) with Xcode, CocoaPods and Node:

```bash
CAP_SERVER_URL=https://music.example.com \
BUILD_DIR=~/src/aidj-capacitor \
  mobile/build-ios.sh            # → ~/aidj-build/AIDJ-unsigned.ipa
```

- `CAP_SERVER_URL` (required): your AIDJ server. The app is a shell that loads
  it, so the server must be reachable from the phone over HTTPS. Add
  `?debug=true` to turn on the Eruda console inside the app.
- `BUILD_DIR`: a checkout that has the Capacitor CLI. `@capacitor/cli` and
  `@capacitor/ios` are **not** in main's `package.json`: the Capacitor 6 CLI
  only works with tar 6 (tar 7/8 break `cap add`), and every tar < 8.0.2 has
  open high advisories that fail CI's `npm audit` (main also overrides tar to
  7.x). Use a checkout without that override, such as the
  `spike/capacitor-native-audio` branch. Moving to a Capacitor CLI on
  tar >= 8.0.2 would end this.
- `NATIVE_DIR` (default: this repo): where the Swift comes from, normally main.
  The spike branch still has the Aug 2026 draft plugin.
- `OUT` (default `~/aidj-build`): earlier `.ipa` files there move to `previous/`.

What the script does, if you'd rather do it by hand in Xcode:

1. `npm ci`, then a fresh `npx cap add ios` in `BUILD_DIR`.
2. Copies **every** `.swift` and `.m` from `mobile/ios-plugin/` and
   `mobile/ios/AIDJKit/Sources/` into `ios/App/App/` and adds them to the App
   target. Copying only the plugin file no longer compiles: it uses
   `NativeDJ.swift` and the AIDJKit core.
3. **Registers the plugin.** Capacitor 6 only auto-registers npm plugins, so it
   writes a `MainViewController: CAPBridgeViewController` that calls
   `bridge?.registerPluginInstance(NativeAudioPlugin())` in `capacitorDidLoad()`,
   and points `Main.storyboard` at it. Without this the app runs but has no
   native player.
4. Adds `UIBackgroundModes: [audio]` to `Info.plist` (Xcode: Signing &
   Capabilities → Background Modes → Audio, AirPlay, and Picture in Picture).
5. `npx cap sync ios`, then an unsigned Release archive, zipped into an `.ipa`.

### Installing it

- **Free Apple ID:** sideload the `.ipa` with Sideloadly or AltStore. The
  signature lasts **7 days**: re-sign (reinstall) weekly. Up to 3 sideloaded apps.
- **Paid developer account ($99/yr):** sign with your team in Xcode and use
  TestFlight: no cable, no weekly re-sign.
- Needs **iOS 13** or later; the native DJ screen needs **iOS 15**.
- Background audio must be tested on a real phone: the Simulator doesn't model
  the lock screen or Low Power throttling.

For on-device dev against `npm run dev`:

```bash
CAP_SERVER_URL="http://<your-LAN-ip>:3003" mobile/build-ios.sh
# plain http also needs NSAppTransportSecurity exceptions in Info.plist
```
