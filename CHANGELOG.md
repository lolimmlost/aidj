# Changelog

All notable changes to AIDJ are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/). Versions use [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Security

- **Sentry's upload token stays out of the image:** `SENTRY_AUTH_TOKEN` is no longer a build argument in the Dockerfile. On Coolify, turn on "Use Docker Build Secrets" before you add a token: with it off, Coolify writes an argument for every build variable into the Dockerfile itself, and the token stays in the image's history. Replace a token that was used that way.
- **No more session recordings:** Sentry no longer records the page when an error happens. A recording starts with the page's address as it is, and Sentry has no way to take a token out of that part. Errors and slow-page traces still go there, without the values of tokens, keys, codes and passwords in addresses. The page's code is about 40 KB smaller.

### Added

- **Change and delete songs (Admin > Fix tags):** any song in the library can be saved right there, moved to the right folder or deleted, and so can a new download. Deleted songs can be put back for 30 days. When a song was filed under the wrong artist or is deleted, Lidarr stops looking for that album. Update the plugin in Picard for this (`tools/picard-plugin`, 1.1). Two minutes after the last change AIDJ reconciles the library once and, where AudioMuse is connected, has it match moved songs and analyse new ones.
- **New from MeTube (Admin > Fix tags):** save what a new download really is, and Picard tags it and moves it out of MeTube's folder into the music folder, named by your own naming script. Undo puts the original back. Likes, plays and playlists follow the song. Needs the plugin in `tools/picard-plugin`.
- **Fix tags (Admin):** search a song, or go through the newest ones with no real genre or no MusicBrainz match, pick what each really is from MusicBrainz, Deezer or iTunes, or type it, and get one file for MusicBrainz Picard 3 with the new tags of every song. Picard shows old and new and saves; AIDJ changes no files.
- **iPhone DJ Lab:** a set that mixes itself, in the app and with the phone locked: Library > DJ Lab. Pick a playlist and a first song. It finds the next one, brings it in on its drop with the beats together, and goes on. Tap a song to have it next, skip straight to the next mix, and give a transition a thumb: that counts for the next choice. It sounds like the web Lab, which has to have analysed the songs. Your sets are saved with the web Lab's, and you can look them up.
- **iPhone DJ Lab, after the set:** a set you end comes up again with all its transitions. Give the good ones a thumb and hear them once more: the app makes each mix anew from the two songs, from eight bars before it to eight bars after it, on the bars it was mixed on. Say "Proven" and the Lab takes that pair first from then on, mixed the same way; say "Needs work" and what is off. It goes into the same book of known transitions as on the web.
- **iPhone DJ Lab, sets again:** Past sets plays any of your sets again, from the web Lab as well, each mix as it was: from the first song, from any song, or on from where its last replay stopped. After the last song it goes on by itself, if you like. A set can be saved as a playlist.
- **iPhone DJ Lab, the next mix as a picture:** both songs, where the bass goes, where it changes over and how long both play. What could come next has a page of its own, with your proven transitions on top.
- **Invites:** while sign-up is by invitation, an admin can invite people in the iPhone app (Settings > Account > Invites) or on the Admin page, and take an invite back. The invited person gets a mail with a link, or you send it yourself. The list in `INVITE_EMAILS` still counts. Needs the migration `0035_invites`.
- **Admin page:** opening it no longer signs out everybody's other devices.
- **iPhone DJ Lab, mixes by hand:** an editor with sound. Move the place where the bass changes over, choose what goes before the drop, where the new song comes in and how long both play; every change is heard at once, and beside it the mix as it was. Your version is what the Lab plays for that pair from then on. During a set, tap the picture of the next mix to change it, for once or for the rest of the set.
- **iPhone known transitions:** the book of pairs you have mixed, with sound: hear every way you played a pair, your own version and what the rules would do, and pick the one the Lab plays.
- **New music on the iPhone:** the Library has your newest songs and your newest albums near the top, to play or shuffle right there. New songs go by the day their file came in, so a single in an old album is new as well.
- **iPhone account page:** Settings > Account has your name, password, two-step verification with its backup codes, the devices that are signed in, and Sign out. When signing in you can look at the password you type, have a link for a new one sent, or create an account.
- **iPhone sign-in without a code for 30 days:** with two-factor on, the page that asks for the code has "Don't ask again on this iPhone for 30 days", as on the web. After that your password is enough on this iPhone, also when you signed out in between. Each sign-in starts the 30 days again.
- **iPhone visualizer scenes:** two pictures that play along, next to Paint. Pick one in the menu at the top of the visualizer.
  - **Tunnel** is a flight through glowing gates. Every kick takes you one further, every bass note drops a ball of light down the tunnel and bends it another way, the hats run through the gates, the snare tips them, and a voice is the light at the end.
  - **Sleeves** deals record sleeves over a table, with the song's cover on top of each run and its title in large letters that a voice pulls out of the paper. Light or dark, like Paint.

  They take their colours from the cover. Drag a finger over a scene and it follows: the end of the tunnel comes to it, and sleeves are dealt where it goes. Let go and it swings back. A song with synced lyrics has its words in the scene, each when it is sung: they come up the tunnel, or are dealt in big paper letters. For a stored song the phone listens to the singer for that. A switch in the menu turns the words off. Tap a scene for the buttons and for the names of what each sound moves. The phone listens through a stored song a little ahead of the player, so a scene is in time with it, also over AirPlay, where Paint has nothing to listen to. The phone doesn't lock itself while music plays under a visualizer.
- **Server info for the iOS server picker:** `GET /api/server-info` answers, with no sign-in, the server's name, version, short commit, `apiVersion`, which sign-in methods it offers, whether it's invite-only or a demo, whether house speakers are set up, and the oldest app version it works with. It holds no secrets, addresses or client ids. `AIDJ_SERVER_NAME` (default "AIDJ") and `AIDJ_MIN_APP_VERSION` are optional (#554, server half).
- **Like from the iPhone lock screen:** the lock screen and Control Center now have a Like for the playing song, filled in when the song is already starred. A Like tapped while the phone is locked stars the song it was tapped for once the app runs again, even if another song is playing by then, the same as the heart in the player (#617).
- **Sentry error monitoring:** errors in the browser and on the server, with readable stack traces, and slow-page traces go to Sentry's `appahouse/aidj` project. It's off unless `SENTRY_DSN` (server, runtime) and `VITE_SENTRY_DSN` (browser, build time) are set; `SENTRY_AUTH_TOKEN` at build time uploads the source maps and removes them from the build. No cookies, sign-in headers, request bodies or user details are sent, secret query-string values (tokens, keys, codes, passwords, Navidrome's stream credentials) are redacted, and redirects, not-found pages and 4xx answers aren't reported (#607).
- **Version and GitHub link:** the glass Settings page and the desktop sidebar now show the app version, the build's short commit and a link to the GitHub repo, which opens in a new tab. The sidebar shows just the icon when collapsed, with the version in its tooltip (#433).
- **Send feedback link:** the glass Settings page and the desktop sidebar now show a Send feedback link next to the GitHub link. It opens GitHub's new-issue page in a new tab, where testers pick a bug report or an idea. The bug report form also asks which page you were on (#434).
- **Keyboard shortcuts list:** press `?` to see the player's shortcuts (Space, ←/→, M, L, S). The player buttons name their key in their tooltip, e.g. "Like (L)", and the glass Settings page has a Keyboard shortcuts row on tablets and computers. Shortcuts now also stay out of the way while you type in a rich-text field (#285).
- **Health check:** `GET /api/health` answers 200 when the database replies within 3 seconds and 503 when it doesn't, with no sign-in and no error text. For Coolify's health check and uptime monitors.
- **More tab titles:** a recommendation, a shared music identity, a playlist you join and a search now name themselves in the browser tab (`"radiohead" · Search · AIDJ`), and Recently Added, the Transition Lab, Known Transitions, Appearance settings and two-step verification got their own titles. A test now fails when a page route has no title (#302).

### Fixed

- **Thumbs from the Lab count everywhere:** a thumb on a transition was only known to the browser or the iPhone it was given on. It is now kept with the set on the server, and both the app and the web's review go by it.
- **iPhone music stopped after a short list with the phone locked:** started just before locking it, the list was only topped up by the AI DJ at the end of its last song, when iOS may have put the app to sleep. It happens within seconds now, while the song plays.
- **iPhone DJ decks stopped other apps' music when opened:** they wait until you play something.
- **"Password changed" for a wrong password:** the web's security page said so even when the current password was wrong and nothing had changed. It says what is wrong now.
- **More like this for new songs:** a song AudioMuse hasn't analysed yet got random songs with the same empty label ("Music", what YouTube downloads are filed under). Now it goes by the artists' other songs, also for a credit with several artists, and such labels no longer count as a genre.
- **iPhone lyrics beside the song after a jump:** in most FLACs and many MP3s the player only guessed where it had jumped to, and its clock was off by up to half a second and more for the rest of the song. For stored songs it is exact now.
- **iPhone app back online by itself:** opened without a connection, the app kept its offline layout until you started it again: no AIDJ page, an empty Library, and no other devices under Play on. It looks for the server now: at once when the network is back or you open the app, and otherwise every few seconds, later every 30. Then it loads the page, the Library, the lyrics and cover of the song, your devices and speakers, and goes back to the tab you were on, unless you're busy with the songs on the phone. The music plays on. The same goes for a server that restarts, and for a page that lost a part on a bad connection: it was there to look at, but nothing in it worked.
- **A slow connection made the player start a song over and over:** while a song crawled in, the player took it for stuck and loaded it again, which threw away what had come. That happened four times in 18 seconds in one case, and each time you came back to the page. The player can tell slow from dead now: as long as something arrives the song is left alone, and it starts when there is enough. When nothing comes any more it is asked for again until it does, also when it hadn't started yet, and it goes on at its place (#422).
- **A broken connection could cost a healthy song its place in the queue:** a song that didn't load was taken out of the queue although the server has it. It is loaded once more now, at its place. If that fails too, it is passed over and stays in the queue.
- **iPhone Next and Back did nothing while locked:** lock-screen, Control Center and headphone Next and Back went to the web app, which iOS pauses while the phone is locked. The native player now moves through its own queue for them (Back past the first 3 seconds restarts the song), and the app catches up when it runs again (#577).
- **iPhone repeat-all stopped after one pass while locked:** the native player was only given one lap of a repeat-all playlist, so with the phone locked a playlist of fewer than 50 songs stopped at the end of its first pass. The queue sent to native now keeps cycling up to 50 songs.

- **YouTube fallback skipped studio tracks when the library only had a live version:** a request for "Cold Light" against a library copy of "Cold Light (Live on KEXP)" was skipped as already in the library. A live, acoustic, remix, demo, instrumental, edit, version, mix, unplugged, session, cover or karaoke qualifier on only one side now flags the skip for review (#264).
- **Silent song after a transfer on iPhone:** a skip sent from another device could create the Web Audio graph without a tap, which iOS starts suspended, so the new song played silently for about 10 s. The graph is now only created inside a tap (or on a context that already runs); until then songs play on the plain audio element and change with a hard cut, and the next tap creates it (#583).
- **Library reconciliation missed songs with video tags:** a cached title like "Big Bad City (Official Audio)" was searched with the tag left in, so songs that were in the library stayed unmatched. Reconciliation now strips "(Official Audio)", "(Official Video)", "(Official Music Video)", "(Music Video)", "(Lyric Video)", "(Official Lyric Video)", "(Visualizer)", "(Audio)" and "(Lyrics)" in either bracket type before it searches. The same list now backs the `"Artist - Title"` parser, which had lost some of these tags (#237).
- **YouTube fallback dropped remix and edit names:** the matcher deleted every bracket group in a title, so a YouTube upload like "Be Here Now (Final AF FRFR) (Wishy Remix)" lost its remix name and was reported failed after the full timeout, though it had downloaded. Bracket groups that hold only labels (official video, lyrics, 4K, single version, feat. credits, remasters) are still dropped; any other group is kept as plain words (#208).
- **Transfers restarted the song at 0:00:** the device giving up playback now hands over its exact position, the device that starts a transfer sends its own, and the receiver falls back to the stored position plus the time since it was saved. The deck is seeked there before it plays (#584).
- **Non-Latin titles matched anything:** the import matcher and the Lidarr artist picker dropped every non-Latin letter, so any two Cyrillic, Japanese, Greek or other non-Latin titles (or artist names) counted as a perfect match. Letters of every script are kept now, and two names that come out empty never match (#263).
- **CSV import label:** the import screen and the saved playlist now name the same source. A generic CSV such as `Title,Artist,Album,Year,Label,Length` showed "Chosic" on the confirmation screen but was saved as "Spotify"; the dialog now uses the server's header check and source detector, which live in one shared file (#212).
- **Download jobs stuck at processing:** download jobs now record when they finish or fail, and on startup any download or import job still marked processing after 6 hours is marked failed with "interrupted (server restart)" (#423).

### Removed

- **iPhone bass wave:** the spinning record with a wave around it, a switch in Now Playing's ⋯ menu. The visualizers show the bass better: they are one tap on the cover away.

### Internal

- **iOS native bridge contract test:** a test now checks that the NativeAudio methods and events agree across the TypeScript bridge, the ObjC registration (`NativeAudioPlugin.m`) and the Swift plugin, so a method left out of the `.m` file fails CI instead of failing only on the phone.
- **iOS docs:** `mobile/README.md` describes the app as it is now (how playback is split between the store and native, how to add a bridge method), and the build steps copy the plugin from `main`, since the spike branch still holds the old draft.
- **Vite 7.3.8:** Vite goes from 7.3.7 to 7.3.8 for a critical advisory on its development server (GHSA-p4f5-76q4-ffq7), which turned CI's security check red on every pull request. The production build doesn't run that server.
- **Swift tests in CI:** every pull request now runs `swift test` for AIDJKit, the iOS app's Swift core, on a GitHub macOS runner (`.github/workflows/swift.yml`), so a change to the native code that breaks the core's tests shows up before merge. The Capacitor plugin isn't covered, because it builds only inside the Xcode app.
- **Typecheck in CI:** a new `typecheck` job fails a pull request only when a file has more TypeScript errors than on `main`, so the existing errors never block a merge and the count can only go down (#243).

---

## [1.6.1] — 2026-12-11

> Follow-up fixes to 1.6.0: playback on iPhone, cold starts, speed, and the playlist sheets.

### Fixed

- **Stall recovery** reached the reload that makes Safari fetch again only after looping on the cheap tries; a clock frozen at the same spot now escalates (#333).
- **Resume skipped the whole queue:** iOS kept the previous stream's position while the next song loaded, so every song looked finished. Positions past a song's length are ignored, and at most 3 automatic skips run in 10 s (#504).
- **Old copy of the app on the lock screen:** a newer copy on the same device tells a paused old one to let go; a play bounced straight back after a lock-screen pause is ignored; a second pause within 8 s counts (#517).
- **Another app taking the audio** (a video, a call) now pauses AIDJ instead of being overridden when you come back (#534).
- **Silent keep-alive** runs only while playing, so iOS can suspend a paused page (stops 60 s after a pause) (#494).
- **Cold starts died** on a cut-off script kept by the service worker. Scripts and styles no longer go through its cache, and a launch that fails on a broken script clears that cache and reloads once (#530).
- **Sign-in page** no longer reconnects the sync socket every 2 s (#573).
- **Old page addresses** (`/settings/<page>`, `/library`, `/discover`, `/dashboard/recommendations`) redirect instead of answering 404 (#568).
- **Songs whose files are gone** are left out of artist, album and random lists (#516).
- **Playlist import, export and smart playlist sheets** follow the glass design, and sheet dialogs no longer sit against the right edge (#529).
- **Song match picker on phones:** the round selectors in "Review song matches" stretched into tall pills, because the phone tap-size rule gave them a 44 px height. Radio buttons and checkboxes now keep their size.

### Changed

- **Page view transitions off by default:** they cost about 2 s per tap on iPhone. `localStorage['aidj-page-transitions'] = 'on'` brings them back (#531, #533).
- **Artist pages** show cached artist info at once and refresh it in the background; the server shares one artist list for 5 minutes (#532).

## [1.6.0] — 2026-12-10

> **Final 1.6.0.** Everything in rc.2 and rc.3, plus the changes below. **The glass design is now the default** on every device. A device that switched it off keeps the classic look, and Settings › Appearance switches either way.

### ✨ Highlights

- 🫧 **Glass by default** (#491). New devices, and any device that never touched the switch, open in glass. The server renders the glass pages too, so they no longer draw the classic layout first and swap after loading.
- ⚙️ **Settings, redrawn.**
  - The main page is a control centre (#482): your profile card, quick switches for AI DJ, Glass, Low motion and theme, and every page's current value at a glance.
  - Every page opens with a card that shows what it controls (the crossfade as two overlapping waveforms, the AI DJ's picks in your queue, your devices, your services' health), then iOS-style rows, switches, pill choices and steppers.
  - On iPad and desktop, Settings is a split view.
  - Changes save as you make them, with no Save buttons.
  - Settings that did nothing are gone (#484, #483).
- 🫧 **Glass on every screen.**
  - The glass design now works on iPad and desktop, not just phones: floating frosted sidebars and player bar, one cover-tinted glow behind the app.
  - Home, Artists, Playlists, artist and album pages use their glass versions at every size.
- 🔐 **Sign-in security.** better-auth 1.5.6 → 1.7.28 fixes a set of critical and high advisories (incl. account takeover via email-code sign-in). Rehearsed against a copy of production's accounts before going live.
- 📦 **Dependencies refreshed.** `npm audit`: 29 → 5 (dev-only: 4 moderate, 1 low; none high or critical). CI now tests on Node 26, the version production runs.

### Added

- **Settings on glass phones** (#472, #475, #476, #482):
  - a control-centre index: profile card, quick tiles (AI DJ, Glass, Low motion, Light / Dark / Auto), then one row per page with its current value (crossfade, AI DJ interval, theme, two-factor);
  - one page per row; as you scroll, its title slides into a ‹ pill, like playlists and Liked Songs (#480).
- **Appearance page:** Light / Dark / Auto theme, the glass design switch, Low motion.
- **Theme toggle in the You sheet** (#470).
- **Profile header:** your avatar, name and email at the top of Profile.
- **Signed-in devices** (Security): every device signed in to your account, with a way to sign out one or all the others.
- **Services health:** Settings → Services tests every service when it opens (n / total connected, what's down).
- **Settings split view** on iPad and desktop.
- **Glass on iPad and desktop** (#479).
- **Transition Lab › Your sets** lists every set saved on the server, not just this device's, and any of them can be replayed (#481).
- **Link previews say what AIDJ is** (#495): shared links read "AIDJ 1.6: The glass update / Your own music, mixed like a DJ." Song, album and artist links keep their own cover and title.

### Changed

- **Settings save on change.** Switches and choices save at once. Sliders save when you let go (they used to send a request on every step).
- **Preference saves show immediately.** A failed save is undone and tells you so.
- **Linked accounts** (GitHub, Google) move from Profile to Security, beside password, two-factor and devices, and list only the providers the server has configured (#484).
- **DJ Tools › DJ Settings** now opens Settings › AI DJ; it repeated that page word for word (#484).
- **AI DJ settings** reorganised into: how it picks, DJ mixing, queue seeding, and low-queue fallback.
- **CI:** Node 26, and an empty security allowlist. Any new high or critical advisory fails the build.
- **Glass pages share their pieces** (#492): one set of song rows, covers and the song ⋯ sheet; one frame under every glass sheet; artist and album pages build only the glass layout.

### Fixed

- **Fonts:** the app's fonts never actually loaded in production, so phones showed the system font. They're now bundled with the app (#490).
- **More like this** on a song gave random songs when Last.fm's similar artists were collaborations ("NERO × Taiki Nulight"). It now looks up each artist in the credit, and falls back to the same artist last, never to random picks (#493).
- **Artists:** names with a comma ("Tyler, The Creator") are no longer cut to the first part (#424, #453).
- **Dashboard:** section headings, gutters, cards and colours line up with the design system (#457).
- **Search on iPhone:** the keyboard couldn't be put away except by leaving the page. Dragging the results or pressing Search now lowers it, in every find box (#485).
- **Classic Settings tabs** ignored links to another tab after the first load (#484).
- **Settings:**
  - every save reported "saved successfully", even when it failed;
  - saving reloaded the page and reset the desktop tab.
- **Profile:**
  - "Update display name" didn't save anything;
  - GitHub and Google showed up when they weren't configured, and failed with "Provider not found".
- **Dead links** to settings pages that no longer exist: the dashboard AI DJ card, "Configure MeTube", the Navidrome error screen, the email-change confirmation, and /dj/settings → Main Settings.
- **Playback settings:**
  - re-rendered on every playback tick;
  - reset the player's volume each time the page opened.
- **New accounts:** a new user's first page could answer 503 on starred songs and playlists, because several requests raced to create the same Navidrome account. One creation per user now runs at a time (#537).
- **Save queue as playlist** created the playlist but left it empty; bad add-song requests answered 500 instead of 400 (#538).
- **Saved AI DJ, crossfade and autoplay settings** only reached the player on a few pages, so Glass Home, the Lab or a playlist played with stale values (a new account got crossfade 0). They now apply on every page, and the AI DJ fills batches that come back short (#563).
- **Tests:** 101 tests failed on Node 25+ (its own localStorage hid jsdom's).
- **Sign-in rate limiting:** each person's real IP is used behind Cloudflare and Traefik. better-auth 1.6+ would otherwise put everyone in one bucket.

### Security

- **better-auth 1.7.28** (#467): fixes GHSA-qq9h-g4jm-xgf3, GHSA-965c-763c-88jm, GHSA-pw9m-5jxm-xr6h and the rest of the 1.5.6 bundle.
- **seroval 1.6.12:** script and code injection advisories.
- **`npm audit fix`:** eslint, typescript-eslint and minimatch.
- **ws 8.23.2** (#580): GHSA-37g9-w4hg-h9qr, memory exhaustion through unbounded pong replies on the sync WebSocket.
- **@tailwindcss/vite 4.1.18** (#580): its oxide no longer pulls in `tar` (build-time only; GHSA-25mm-r35j-6hgm and others). Held to 4.1.x so the CSS engine moves only a patch for this release.
- **cross-spawn 7.1.2** (#580): GHSA-ghv9-86vm-4v8m and others (Windows-only).

### Removed

- **Settings that saved but did nothing** (#484; listed in #483 in case any come back): Streaming quality, Autoplay next song, Follow what's playing, Detect BPM while playing, New picks, Seasonal picks, Style-based playlists, the Notifications page, the classic Dashboard sections, and DJ Settings' Autoplay queueing. Saved values stay in the database.
- **`tests/integration/`:** never ran, and couldn't pass.
- **~140 docs:** 2025 planning paperwork (PRDs, stories, QA, sprints, the unbuilt React Native plan). Still in git history.

### Database

- **Migration `0034_better_auth_1_7_two_factor`:** 2FA enrolment state and lockout columns. **Applied on production before the deploy.** Migrations don't run on deploy (#162), so apply it by hand anywhere else before running 1.6.0.

### Held for later

- TanStack Start 1.169 (#417): needs Vite 8.
- vitest 5 (#223).
- jsdom 30 (#114): needs Node 22+ locally.

---

## [1.6.0-rc.3] — 2026-11-26

> **Release candidate.** 12 PRs since rc.2: the glass design preview for phones, DJ Set prep, a turntable-style player and iOS audio fixes.

### ✨ Highlights

- 🫧 **Glass design (preview, phones).** A new look for every main page: Home, Search, Library, playlists, artists, albums, the full-screen player, the queue and the Lab. Turn it on in the ☰ menu; it's off by default.
- 🎚️ **Set prep.** The transitions you've mixed in the Lab become a book of known transitions. Pick your best take, tag what each one does to the night, review a set's transitions afterwards, and the live Lab offers your known exits next.
- 💿 **The record.** The cover spins as a record and pumps on the kick, on the real downbeat from the Lab's beat grid, in both the full and the mini player.
- 🔈 **iOS audio.** A silent output after another app took the audio comes back on your next play tap (#451).

### Added

**Glass design (preview, phones)**
- No top bar. A **You** tab opens a sheet with your pages, settings and the design switch. Pages have their own back link, and the title docks into a pill as you scroll.
- **Home:** stats line, filter chips, jump-back-in tiles, recent playlists and the featured mix.
- **Search:** top result, matching artist and album tiles, ⋯ rows, recently played.
- **Library:** My Playlists, Artists A–Z with a letter rail, and the playlist page with a docking Play.
- **Artist and album pages:** the album cover starts full width and shrinks as you scroll.
- **Full-screen player and queue sheet:** sheets for queue, devices and add to playlist, lyrics and visualizer modes, drag to dismiss.
- **Sheets:** radio, smart playlist, import and export open as sheets.
- **Lab overview:** now waveform, A/B lanes, BPM tracker, MPC pads, and a zoomable timeline (pinch or double-tap).

**DJ**
- **Set prep (`/dj/transitions`):**
  - known transitions imported from your Lab sets;
  - your best take for each pair;
  - roles (stable, build up, plateau, breather, cooldown) and how sure you are;
  - set review: proven / needs work / swipe away;
  - your known exits in the live Lab, locked with your take.
- **Beat grids saved on the server,** so any device can use the Lab's analysis.

**Player & queue**
- **The record:** the art spins with a sidechain pump and a highlight on each kick. There's a **Low motion** toggle.
- **Lyrics peek:** the current lyric line between the record and the title.
- **Mini player:** the art spins as a tiny record. Two lines on phones (#455).
- **Queue source tags:** every queued song shows where it came from (You / AI DJ / Autoplay / Radio). Now playing gets a rainbow border at the song's BPM.
- **Landscape:** side-by-side full-screen player on phones turned sideways (#442).

**Diagnostics**
- Every page's lifecycle is logged, along with the app's other open copies, using one page id across client, socket and server logs (#446, #447, #449).

### Changed

- **Lab auto-lock** aims at the middle of the tempo window and no longer swings between tempos (#383, #390, #401).
- **Playlist rows:** two lines. Long titles scroll once, then hold ~5 s (#450, #454).
- **Performance:** the app shell, the playlist page and the player modes no longer re-render on every playback tick. Phones mount only the Home they show.

### Fixed

- **Audio:**
  - a silent output after the page was away is revived on the next play tap (#451);
  - the output reconnects when it's cut while playing;
  - a song you paused no longer resumes after you swipe away and back.
- **Lab:**
  - the app player and the Lab no longer fight over the audio on iOS (#438, #441);
  - a lost set can be picked back up, and a live page isn't called dead (#439, #440).
- **Likes:** the heart now stars songs AI DJ had already thumbed up.
- **Playlists:** each song keeps its date added across syncs (#429, #452).
- **Search:** artists, releases and songs are requested straight from Lidarr (#435, #436, #437).
- **Player:**
  - beat animations no longer fight;
  - art swipe skips only on a clear sideways swipe;
  - swiping a sheet away no longer closes the full-screen player;
  - every page opens at the top.

### Database

- Migrations `0032_known_transitions` and `0033_known_transitions_preferred` are already applied on prod. Migrations don't run on deploy (#162), so apply them by hand anywhere else.

---

## [1.6.0-rc.2] — 2026-11-18

> **Release candidate.** Everything merged to `main` since 1.5.0, about 100 PRs. It replaces rc.1, which was never tagged.

### ✨ Highlights

- 🎛️ **DJ Transition Lab.** A continuous mix that locks the next song, beat-matches inside a tempo window and learns from the transitions you like. It can record live sets and render saved ones offline.
- 🔊 **House speakers.** Send the AI DJ to your Music Assistant speakers and hand playback back to your phone.
- ❤️ **Liked Songs, rebuilt.** Navidrome stars are the single source of truth, and every device stays in sync.
- 📥 **Get the songs you're missing.** Import review sends unmatched songs to Lidarr or YouTube (MeTube), and a stricter matcher stops duplicate downloads.
- 🔎 **Smarter search.** Recent searches are kept per user. "Did you mean …?" catches artists you already own, "two pac" finds 2Pac, and typing no longer fights you.

### Added

**DJ & playback**
- DJ Transition Lab (`/dj/lab`)
  - Lock-next, blind A/B and a transition picker
  - Tempo window and tempo jumps; hard transitions by default (8-bar build, 2-bar cut)
  - Queue-after-lock and liked transitions
  - Live set recording and offline rendering of saved sets
  - (#367, #380, #387–#389, #393, #394)
- Transition learning: transitions are mined from your listening and feed a flag-gated re-ranker in the recommendation scorer, validated offline on held-out data
- House speakers via Music Assistant (#244, #246, #247)
- Sleep timer (#171), spread shuffle everywhere (#249), scrobble at a threshold you set (#248)

**Search**
- Recent searches are kept per user and include the songs, artists and albums you open (#399)
- **Did you mean …?** When MusicBrainz resolves a search to an artist already in your library ("21 pilots" → twenty one pilots), you get a link to it instead of a download offer (#342)
- Number spellings find the artist: "two pac" and "2 pac" → 2Pac, "twenty one" ↔ "21". Artist matching ignores spaces and punctuation, so "acdc" finds AC/DC (#342)

**Library & import**
- YouTube (MeTube) fallback (#131, #145, #231)
  - Per-song downloads from import review, with auto-retry and parallel downloads
  - A result matcher, plus guards against re-downloading songs already in the library
- Import review has clearer prompts, and unmatched or skipped songs can be sent to download (#411)
- Lidarr downloader helper and a manual queue script (#412)
- Playlists mirror to Navidrome as real playlists (#178, #200)
- Chosic CSV exports are recognized in playlist import (#204)

**Look & feel**
- Mobile bottom tab bar, View Transitions (Now Playing sheet, album-art morphs), like burst + double-tap to like + haptics, and per-page tab titles (#278, #283, #287, #289)
- Share links unfurl with the album or artist cover (#361), and a featured mix card on the dashboard (#351)
- A PWA-safe debug toggle: tap the title bar 5 times

**Privacy**
- Search engines index only the landing page, via `robots.txt` and `noindex` (#418)

### Changed

- **Liked Songs** rebuilt around Navidrome stars (#124, #130, #138, #139)
  - One `setSongLiked()` write-through
  - A deterministic Liked Songs playlist
  - Server-authoritative feedback broadcast over WebSocket
- One transactional `repointSongId` owns every song-id move (#221, #254), and one canonical artist/title parser (#219)
- Playlist radio uses representative seeds plus a share of the playlist's own tracks (#309)
- Unreachable download, search and matcher paths, dead components and dead CSS are removed (#253, #261, #262)
- Repo polish: MIT license, community files and an accurate README (#317)

### Fixed

**Playback & speakers**
- Navidrome 0.64: ids cached before the 0.64 re-encode keep working (#397)
- A song picked during speaker hand-off no longer also plays on the phone (#398)
- Recovery from a frozen playback clock (#170); radio after a cold iOS launch (#311); muted decks after a mid-crossfade pick (#296)

**Search & matching**
- When Aurral hangs, search says "Download service is restarting" instead of hiding the artist for 24 h (#336, #342)
- Typing mid-word no longer throws the cursor to the end, and search waits for a pause instead of running on every keystroke (#342)
- Matcher (#419, #421)
  - Ignores feat credits and compares artist lists
  - Gates auto-matches
  - Matches YouTube-rip uploads and credit-only title segments

**Playlists & import**
- Huge playlists no longer crash the page, because the song list is virtualized (#420)
- Deleted playlists no longer come back on sync (#160), and sync no longer duplicates songs (#127)
- Import and Sync no longer show when you have no playlists (#400)
- You can like songs from the playlist view on phones (#395)
- Import has its own rate-limit bucket (#128)
- No more "undefined songs queued" toast after Download missing (#415)

**Account & app**
- 2FA (#316)
  - Enabling it works, and login asks for the code
  - Email OTP
  - Only configured social logins are shown
- Login returns you to the link you opened (#341)
- The Discovery "pending" badge no longer counts every suggestion ever made (#312)
- The library reconciliation scheduler starts on prod boot, and the Tasks trigger works (#267)
- UI fixes
  - Blurred backdrop over sidebars (#289)
  - Queue panel respects the safe-area inset (#304)
  - Desktop speaker button placement (#331)
  - Tasks and mobile Library Growth nav links (#408)

### Security

- Signed-in users no longer get Navidrome admin rights (#364), and the Navidrome proxies require a session (#363)
- `/api/config` no longer leaks credentials to unauthenticated callers (#245)
- Patched advisories
  - TanStack Start reflected XSS, GHSA-qx66-fv34-fjm8 (#332)
  - vite dev-server (#344)
  - seroval and source-map-js (#315)
  - undici and zod (#414)
  - in-range npm audit findings (#195)
- The npm-audit CI gate enforces high and critical findings, and it's green (#198, #269, #414)

### 🙌 New Contributors

- [@Yumejichi](https://github.com/Yumejichi): Tasks and mobile Library Growth nav links (#408)
- [@Robalexg](https://github.com/Robalexg): recent searches per user (#399)
- [@RichardGabelman](https://github.com/RichardGabelman): keep the app out of search engines (#418)

Thank you all!

---

## [1.5.0] — 2026-08-03

### Added
- **Listening sessions** — materialize sessions from listening history as first-class DB entities with computed stats (skip rate, completion rate, genre/artist distribution, source mix, temporal context)
- Session rating API — binary "liked" rating to feed back into AI DJ
- Session insights API — compares liked vs unrated sessions to surface patterns (preferred genres, time-of-day, diversity)
- **Library reconciliation** — detects and remaps ghost song IDs when Picard retags or Lidarr moves files (#106)
  - Duration-based fallback matching for Picard-retagged songs
  - Native Navidrome API fallback search
  - MeTube-parsed title variant matching
  - DrizzleQueryError `.cause.code` fix for Postgres duplicate detection

### Changed
- Liked songs sync now uses Navidrome native API for starred songs
- Both sync buttons in the UI rebuild the liked songs playlist consistently
- Improved playlist import matching for Spotify multi-artist songs and Lidarr artist selection

### Fixed
- Toast notifications now use swipe-to-dismiss instead of close button

---

## [1.4.0] — 2026-07-28

### Changed
- **TypeScript 6** + stable React Compiler (`babel-plugin-react-compiler` 1.0) (#103)
- **ESLint 10** toolchain upgrade (#102)
- **Design system overhaul** — semantic status tokens, dead-code purge, theme-compliant colors (#104)
- Docker base image bumped from node 20-slim to 26-slim (#85)
- Removed committed credentials from defaults and screenshot spec (#101)

### Added
- Fullscreen chassis visualizer + playlist UX improvements (#98)
- Lidarr: unmonitor other albums on single-song add, split semicolon artists

### Fixed
- Seed `Math.random` in shuffle tests to kill artist-separation flake (#100)
- Removed broken e2e CI job with restoration notes (#99)

---

## [1.3.0] — 2026-05-16

### Added
- **Listening analytics overhaul**
  - `listening_history.source` column — tags every play with origin (ai_dj/autoplay/radio/manual)
  - Plays-by-source pie chart on Listening tab
  - Top played artists + songs cards on Listening tab
- **Now Playing fullscreen chassis** — unified fullscreen player with lyrics-as-mode and ModeSwitcher pill
- **Seeded radio** — start radio from any artist, genre, album, or playlist with length/variety constraints
  - StartRadioButton component wired into playlist, album, artist, and queue UIs
  - Save radio as playlist
  - Genre-coherent adjacent slice for artist radio
- **Artist co-occurrence graph** — session-based affinity scoring for better recommendations
- **Design system** — branded typography (Unbounded + Syne wordmark), DS tier-1 utilities, unified tooltip theme
- Auto-refresh affinity profile after N plays

### Changed
- Analytics dashboards share StatCard primitive, consistent styling across Overview/Quality/Activity/Discovery/Listening tabs
- Stat cards responsive 4-up grid with mobile-friendly breakpoints
- Source label mapping normalized across analytics and A/B tests

### Fixed
- iOS PWA pitch-shift on lock/unlock — two-layer muting, crossfade warmup 500→1000ms
- Playback resume from saved position after hard refresh
- Cross-device sync: gate click-to-play and startRadio when another device is active, ignore own-device echo, clear stale active-device on WS disconnect
- Similar artist resolution via song-level artist tag with server-side fallback
- Mobile player bar: compact single-line Title · Artist layout
- Analytics: real month-over-month calculations, proper genre data, correct discovery analytics API responses

---

## [1.2.0] — 2026-04-21

### Added
- **Aurral integration Phase 1** — artist metadata enrichment from external knowledge base (#76)
- **Aurral integration Phase 2** — UI enrichment with artist metadata hero + dashboard discovery recommendations
  - MusicBrainz fallback for type/country/year when Aurral omits them
  - Actionable similar artists with image error handling and tag dedup
- Auto cache warming for artist metadata

### Changed
- Cover art system unified — single endpoint, admin gate, onboarding auto-fetch
- Auto-fetch refactored to job-based polling with live progress bar
- Artist bubble avatars unified across dashboard, sidebar, and browse page

### Fixed
- Song loader timeout handling + Aurral test coverage (#82)
- Aurral add-artist fallback when global search returns empty (#83)
- Load artist photos for Aurral dashboard discovery recommendations (#75)

---

## [1.1.0] — 2026-04-01

### Added
- **Dual-deck web audio crossfade** — two HTMLAudioElement instances for gapless crossfade playback
- **Production deployment** — Dockerfile, Docker Compose, Coolify integration
- **User onboarding wizard** — artist picker, liked songs sync, Last.fm import (Stories 9.1–9.3)
- **Admin dashboard** — user stats, session management, role-based access control
- **Spotify playlist import** — OAuth flow and URL paste methods
- **2FA/OTP** — TOTP authentication with security email templates via Resend
- **Per-user Navidrome accounts** — each AIDJ user gets their own Navidrome account for stars/playlists/scrobbles
- **Cross-device playback sync** — WebSocket-based Spotify Connect-style control
- **Smart playlists** — Navidrome native API integration
- **Fullscreen player** — swipe album art to change songs, repeat mode (off/all/one), queue button, lyrics modal
- **Cover art system** — Deezer artist images, batch auto-fetch, gradient initial placeholders
- **Radio shuffle** — mood-based radio from dashboard pills
- **PWA identity** — prevents iOS opening wrong app from media controls
- **Invite page** — QR code for user onboarding with branded download

### Changed
- PlayerBar refactored — dual-deck audio hooks extracted, mobile bar compacted
- Artists pages restyled — circular bubbles, cinematic hero, horizontal discography
- Login page redesigned with animated queue carousel
- Toast system centralized with per-type durations and glass-card styling
- Mobile hamburger replaced with fixed top bar including safe-area support

### Fixed
- iOS AudioContext state management — auto-resume after Siri/phone interrupts, pitch-shift recovery
- Audio stream error handling — auto-skip on stream failure, XML error detection
- Session TTL reduced from 7 days to 1 day with expired session pruning
- Liked songs sync — heart icon reflects actual state, unstarring removes from playlist
- Production server static serving and auth cookie handling

---

## [1.0.0] — 2026-03-28

### Added
- Core music interface with TanStack Start (SSR + API routes)
- Navidrome integration (Subsonic-compatible API) for all music data
- AI DJ recommendation engine with multi-signal scoring (Last.fm, compound, diversity, temporal, skip, feedback)
- Background discovery system for offline suggestion generation
- Playlist management with create, edit, delete, and song management
- Listening history tracking with play duration and skip detection
- User preferences system with dashboard settings
- Music identity profiling
- Library search and browsing
- WebSocket infrastructure for real-time features
- Service worker for PWA offline support

[1.5.0]: https://github.com/lolimmlost/aidj/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/lolimmlost/aidj/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/lolimmlost/aidj/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/lolimmlost/aidj/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/lolimmlost/aidj/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/lolimmlost/aidj/releases/tag/v1.0.0
