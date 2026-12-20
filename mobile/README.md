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
  it plays the store's song (#577, #617).
- **Native reports back** with `positionChange` (about once a second),
  `audioStateChange` (transitions only), `trackEnded` (the native queue ran
  out), `remoteCommand` (lock screen and headset), `recovery` and `diagnostic`.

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

## Build loop on docker-osx (no physical Mac)

> Reality check: docker-osx can **compile**, but you still need an **Apple
> Developer account ($99/yr)** to sign + get the `audio` background entitlement,
> and background-audio must be tested on a **real device** (Simulator models it
> poorly). USB passthrough of an iPhone into the QEMU VM is flaky — the reliable
> loop is **build in the VM → upload to TestFlight → install on the phone**.

Inside the docker-osx macOS VM (Xcode + CocoaPods + Node installed):

```bash
# 1. install JS deps, including the iOS build tools.
#    @capacitor/cli and @capacitor/ios are NOT in main's package.json: the
#    Capacitor 6 CLI only works with tar 6 (tar 7/8 break `cap add`), and every
#    tar < 8.0.2 has open high advisories that fail CI's npm audit (main also
#    overrides tar to 7.x). Build the shell from a checkout without that
#    override, e.g. spike/capacitor-native-audio (that is what ~/aidj-build.sh
#    on the build Mac uses). Moving to a Capacitor CLI on tar >= 8.0.2 would end this.
git checkout spike/capacitor-native-audio
npm install

# 2. scaffold the iOS project (macOS-only step)
npx cap add ios

# 3. copy the plugin into the App target, FROM MAIN: the spike branch still
#    holds the Aug 2026 draft (about 200 lines), not the current player.
git show origin/main:mobile/ios-plugin/NativeAudioPlugin.swift > ios/App/App/NativeAudioPlugin.swift
git show origin/main:mobile/ios-plugin/NativeAudioPlugin.m     > ios/App/App/NativeAudioPlugin.m

# 4. push config (server.url) into the native project
npx cap sync ios

# 5. open in Xcode
npx cap open ios
```

In Xcode (one-time):
- **Signing & Capabilities** → add **Background Modes** → check **Audio, AirPlay, and Picture in Picture**.
- Set your Team (Apple Developer account) for signing.
- `Info.plist` already gets `UIBackgroundModes: [audio]` from the capability.

Then: build to a real device, or **Product → Archive → Distribute → TestFlight**.

Point the shell at a different server for on-device dev against `npm run dev`:

```bash
CAP_SERVER_URL="http://<your-LAN-ip>:3003" npx cap sync ios
# (add the LAN host to server.allowNavigation + NSAppTransportSecurity for http)
```
