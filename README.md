<h1 align="center">AIDJ</h1>
<p align="center"><strong>Self-hosted, AI-powered music command center for <a href="https://www.navidrome.org/">Navidrome</a></strong></p>

<p align="center">
  <a href="https://github.com/lolimmlost/aidj/actions/workflows/main.yml"><img src="https://img.shields.io/github/actions/workflow/status/lolimmlost/aidj/main.yml?branch=main&style=flat-square&label=CI" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/lolimmlost/aidj?style=flat-square" alt="License: MIT"></a>
  <a href="https://github.com/lolimmlost/aidj/stargazers"><img src="https://img.shields.io/github/stars/lolimmlost/aidj?style=flat-square" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=white" alt="React 19">
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4">
  <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL">
  <a href="#ios-app"><img src="https://img.shields.io/badge/iOS_app-beta-000000?style=flat-square&logo=apple&logoColor=white" alt="iOS app: beta"></a>
</p>

<p align="center">
  <img src="docs/screenshots/glass-desktop-home.webp" alt="AIDJ Home" width="800">
</p>

---

## Screenshots

<table>
  <tr>
    <td><img src="docs/screenshots/glass-desktop-nowplaying.webp" alt="Now Playing" width="400"></td>
    <td><img src="docs/screenshots/glass-desktop-lab.webp" alt="Transition Lab" width="400"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/glass-desktop-artist.webp" alt="Artist page" width="400"></td>
    <td><img src="docs/screenshots/glass-desktop-playlists.webp" alt="Playlists" width="400"></td>
  </tr>
</table>

<table>
  <tr>
    <td><img src="docs/screenshots/glass-mobile-home.webp" alt="Home on a phone" width="200"></td>
    <td><img src="docs/screenshots/glass-mobile-nowplaying.webp" alt="Now Playing on a phone" width="200"></td>
    <td><img src="docs/screenshots/glass-mobile-lab.webp" alt="Transition Lab on a phone" width="200"></td>
    <td><img src="docs/screenshots/glass-mobile-album.webp" alt="Album on a phone" width="200"></td>
  </tr>
</table>

> [See full screenshot gallery](docs/screenshots/GALLERY.md)

---

## iOS App

**Your library in your pocket, and it keeps playing with the phone locked.**

AIDJ for iPhone wraps the full web app in a native shell with a native audio
engine, so it behaves like a real music app instead of a browser tab that iOS
pauses:

- **Keeps playing locked.** A native AVPlayer engine owns playback, crossfades and song changes, so the music doesn't stop when the screen goes dark.
- **Real lock-screen controls.** Play, pause, Next, Back, scrubbing and **Like** (★) from the lock screen, Control Center, headphones and car Bluetooth, with **album art**.
- **The queue keeps going.** Native holds the next 50 songs, repeat one and repeat all work locked, AI DJ tops the queue up whenever the app wakes, and unplayable songs are skipped instead of stalling.
- **Recovers by itself.** It rides out stalls, network switches and audio interruptions, and resumes where it left off.
- **Native DJ (beta).** Two decks straight from a playlist or your liked songs: cues, EQ with kills, filters, tempo sync, bar-aligned mixes, an auto mode and "best next" picks.

> **Status: beta.** Not on the App Store yet. Build it on a Mac with
> [`mobile/build-ios.sh`](mobile/build-ios.sh), pointed at your own AIDJ server
> (`CAP_SERVER_URL`), and sideload the `.ipa`:
>
> - With a free Apple ID the install lasts **7 days**, then you re-sign it. A paid developer account gives you TestFlight instead.
> - Needs **iOS 13+**; the native DJ needs **iOS 15+**.
>
> [`mobile/README.md`](mobile/README.md) covers building, installing and how playback is split;
> [`mobile/ios/README.md`](mobile/ios/README.md) the native code and the road to a full SwiftUI app
> ([#560](https://github.com/lolimmlost/aidj/issues/560)).

---

## Features

### Music Library & Streaming

- Navidrome-integrated browsing (artists, albums, songs)
- Full-text search and album detail views
- Audio streaming proxy with quality selection (128/256/320 kbps)
- Background library sync & indexing
- Per-user Navidrome accounts (user-scoped stars, playlists, scrobbles)

### Advanced Audio Player

- Dual-deck crossfade engine with gapless transitions
- 10 real-time audio visualizers (bars, waveform, circular, particles, starfield, spiral, and more)
- Lyrics display via LRCLIB integration
- Network-resilient playback with stall recovery & auto-resume
- Keyboard shortcuts and Media Session API (lock screen / headphone controls)
- PWA with mobile controls & offline support

### Cross-Device Sync

- Spotify Connect-style device handoff via WebSocket
- Remote transport commands (skip, pause, play) across devices
- Per-field timestamp conflict resolution
- Real-time queue, playback position, and volume sync
- Device presence with heartbeat monitoring

### AI DJ & Recommendations

- Multi-provider LLM support (Ollama, Anthropic, OpenRouter, GLM)
- 7-signal blended scoring engine:
  - Last.fm similarity (crowdsourced from billions of scrobbles; needs a Last.fm Pro account, see [Last.fm Scrobbling](#lastfm-scrobbling))
  - Compound history correlation with recency decay
  - DJ match scoring (BPM, energy, harmonic key compatibility)
  - User feedback weighting (thumbs up/down)
  - Skip penalty (avoids frequently skipped tracks)
  - Temporal patterns (time-of-day, weekday vs weekend)
  - Diversity bonus (artist variety enforcement)
- DJ set builder with BPM analysis, harmonic mixing, energy flow
- Mix compatibility badges
- Background discovery with personalized suggestions
- Discovery feed with interaction tracking & analytics
- Artist fatigue, blocklists, and seasonal pattern detection

### Aurral Artist Discovery

- MusicBrainz-powered artist metadata enrichment (type, country, life-span, genres, tags, biography)
- Similar artist discovery with match scoring
- Dashboard discovery section with recommendations, trending artists, and recent additions
- Rich artist detail pages with social links (Wikipedia, Discogs, AllMusic, Bandcamp)
- DB-cached metadata with 7-day TTL (zero API overhead during playback)
- Integrated as a candidate source in the blended recommendation engine

### Smart Playlists

- Rule-based filters evaluated server-side by Navidrome
- Multi-field conditions: title, artist, album, genre, year, duration, rating, play count, loved, dates
- Logical operators: AND/OR with nested conditions
- 8 preset templates (Never Played, Favorites, Recent Releases, 80s & 90s Classics, and more)
- Preview songs before creating
- Random song generation from rules
- Artist-aware shuffle algorithm (Fisher-Yates with artist separation repair)

### Music Identity (Spotify Wrapped-style)

- Listening hour distribution chart
- Album decade distribution
- Longest sessions tracker
- Artist interest trends over time
- Mood profile analysis
- Shareable identity cards with unique URLs

### Analytics Dashboard

- Play count & listening stats
- Mood timeline
- Seasonal patterns
- Library growth tracking
- Discovery analytics (acceptance rate, genre exploration)
- Recommendation performance tracking

### Playlists

- Create, edit, drag-and-drop reorder
- Collaborative playlists with real-time song suggestions
- Import/export (M3U, JSON); import from Spotify CSV exports (Exportify, Chosic), or straight from your Spotify account (needs Spotify Premium)
- Navidrome two-way sync
- Liked songs auto-sync from starred songs

### Content & Playback Controls

- Safe Mode (PG) -- filters explicit songs using Deezer metadata
- Configurable crossfade (0-10s), volume, autoplay, and quality defaults
- Per-user playback preferences synced to server

### Downloads & Acquisition

- YouTube audio downloads via MeTube
- Lidarr album search, monitoring, & acquisition
- Download queue management

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | [React 19](https://react.dev) + [React Compiler](https://react.dev/learn/react-compiler), [TanStack Start](https://tanstack.com/start/latest) / [Router](https://tanstack.com/router/latest) / [Query](https://tanstack.com/query/latest) |
| Styling | [Tailwind CSS v4](https://tailwindcss.com/) + [shadcn/ui](https://ui.shadcn.com/) + [Radix UI](https://www.radix-ui.com/) |
| State | [Zustand](https://zustand.docs.pmnd.rs/) (9 stores with persistence) |
| Database | [PostgreSQL](https://www.postgresql.org/) + [Drizzle ORM](https://orm.drizzle.team/) (22 schemas, 30 migrations) |
| Auth | [Better Auth](https://www.better-auth.com/) (email/password, two-factor by authenticator app or email code, optional GitHub / Google OAuth) |
| Charts | [Recharts](https://recharts.org/) |
| Audio | Web Audio API, dual-deck crossfade engine (browser); AVPlayer and AVAudioEngine (iOS app) |
| iOS app | [Capacitor 6](https://capacitorjs.com/) shell + Swift: a native audio plugin, a SwiftUI DJ screen, and AIDJKit, a Capacitor-free Swift core tested with `swift test` |
| Real-time | WebSocket (cross-device sync, collaborative playlists) |
| Testing | [Vitest](https://vitest.dev/) + [React Testing Library](https://testing-library.com/), [Playwright](https://playwright.dev/) E2E |
| CI/CD | GitHub Actions, Cloudflare Pages |

---

## Integrations

| Service | Purpose | Required |
|---------|---------|----------|
| [Navidrome](https://www.navidrome.org/) | Music library & streaming (Subsonic API) | Yes |
| [PostgreSQL](https://www.postgresql.org/) | Application database | Yes |
| [Aurral](https://aurral.com/) | Artist metadata enrichment & similar artist discovery (MusicBrainz) | Optional |
| [Ollama](https://ollama.com/) / [Anthropic](https://www.anthropic.com/) / [OpenRouter](https://openrouter.ai/) | AI DJ, mood translation, playlist generation | Optional |
| [Last.fm](https://www.last.fm/) | Similar tracks/artists (**needs Last.fm Pro**), scrobble forwarding | Optional |
| [Lidarr](https://lidarr.audio/) | Music acquisition & monitoring | Optional |
| [MeTube](https://github.com/alexta69/MeTube) | YouTube audio downloads | Optional |
| [Spotify](https://developer.spotify.com/) | Metadata lookup, playlist import from your account (**needs Spotify Premium**; no streaming) | Optional |
| [Deezer](https://developers.deezer.com/) | Explicit content detection, cover art, metadata | Optional |
| [LRCLIB](https://lrclib.net/) | Synced lyrics lookup | Optional |
| [AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI) | Sonic analysis: "sounds like" similarity and smooth track paths ([planned, #314](https://github.com/lolimmlost/aidj/issues/314)) | Optional |

---

## Getting Started

### Prerequisites

- Node.js 20+ (the production image runs Node 26)
- PostgreSQL
- Navidrome instance

### Setup

```bash
git clone https://github.com/lolimmlost/aidj.git
cd aidj
npm install
cp .env.example .env   # then edit with your service URLs and credentials
npm run db             # generate and apply database migrations
npm run dev
```

The dev server starts at [http://localhost:3003](http://localhost:3003). No local PostgreSQL? `docker compose up -d db` starts one from `compose.yml`.

**Production (Docker):**

```bash
docker build -t aidj .
docker run -d --name aidj -p 3003:3003 --env-file .env aidj   # serves on :3003 (override with -e PORT=…)
```

Database migrations don't run on deploy: apply new `drizzle/*.sql` files to the production database before deploying the code that needs them. For Cloudflare Pages as an alternative target, see [docs/deployment/](docs/deployment/).

Optional services (Last.fm, Lidarr, MeTube, Ollama, Aurral) can be configured later in Settings.

### Last.fm Scrobbling

AIDJ scrobbles plays through Navidrome, which forwards them to Last.fm.

#### Live Scrobbling

Happens automatically during playback — AIDJ sends "now playing" when a song starts and a scrobble submission after 50% is played. Each user scrobbles through their own per-user Navidrome account. To enable:

1. **Navidrome server** — add these environment variables and restart:
   ```
   ND_LASTFM_APIKEY=<your Last.fm API key>
   ND_LASTFM_SECRET=<your Last.fm shared secret>
   ```
   Get both from [last.fm/api/account/create](https://www.last.fm/api/account/create).

2. **Link your account** — log into Navidrome's web UI, go to Personal Settings, and click "Link to Last.fm". This authorizes Navidrome to scrobble on your behalf via OAuth.

3. **AIDJ (optional)** — set `LASTFM_API_KEY` in your `.env` to enable Last.fm-powered features (similar tracks, similar artists, discovery recommendations). This is a read-only key and is not required for scrobbling.

> **Last.fm Pro required for similar tracks and artists.** Since December 2026, Last.fm answers `track.getSimilar` and `artist.getSimilar` with *"Pro Required"* (error 33) unless the account that owns the API key has an active [Last.fm Pro](https://www.last.fm/pro) subscription. Without Pro, scrobbling still works, but AIDJ gets no Last.fm similarity, and "More like this" and the AI DJ fall back to other signals.

> **Spotify Premium required for importing from your Spotify account.** Importing a playlist by signing in to Spotify needs a Spotify Premium account. Without Premium, export the playlist as CSV (for example with [Exportify](https://exportify.app/) or Chosic) and import the file instead.


### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | PostgreSQL connection URL |
| `BETTER_AUTH_SECRET` | Yes | Min 32 chars, session encryption |
| `VITE_BASE_URL` | Yes | Public URL (e.g., `https://example.com`) |
| `NAVIDROME_URL` | Yes | Navidrome server URL |
| `NAVIDROME_USERNAME` | Yes | Navidrome admin username |
| `NAVIDROME_PASSWORD` | Yes | Navidrome admin password |
| `OLLAMA_URL` | No | Ollama LLM server URL |
| `LIDARR_URL` | No | Lidarr server URL |
| `LIDARR_API_KEY` | No | Lidarr API key |
| `LASTFM_API_KEY` | No | Last.fm API key |
| `METUBE_URL` | No | MeTube server URL |
| `AURRAL_URL` | No | Aurral metadata service URL |
| `AURRAL_USERNAME` | No | Aurral authentication username |
| `AURRAL_PASSWORD` | No | Aurral authentication password |
| `SPOTIFY_CLIENT_ID` | No | Spotify client credentials |
| `SPOTIFY_CLIENT_SECRET` | No | Spotify client credentials |
| `GITHUB_CLIENT_ID` | No | GitHub OAuth |
| `GITHUB_CLIENT_SECRET` | No | GitHub OAuth |
| `GOOGLE_CLIENT_ID` | No | Google OAuth |
| `GOOGLE_CLIENT_SECRET` | No | Google OAuth |

---

## Project Structure

```
src/
├── components/          # 135 React components
│   ├── dashboard/       # Dashboard widgets, Aurral discovery section
│   ├── discovery/       # Discovery queue & suggestions
│   ├── discovery-feed/  # Discovery feed cards
│   ├── dj/              # DJ tools & mix badges
│   ├── downloads/       # Download management
│   ├── layout/          # PlayerBar, sidebar, nav
│   ├── library/         # Artist/album/song views, artist metadata hero
│   ├── lyrics/          # Lyrics modal
│   ├── music-identity/  # Wrapped-style analytics charts
│   ├── playlists/       # Playlist CRUD, collaboration, smart playlists
│   ├── recommendations/ # Rec cards, analytics, mood timeline
│   ├── ui/              # 36 shadcn/ui primitives
│   └── visualizer/      # Audio visualizer modal
├── lib/
│   ├── auth/            # Better Auth config
│   ├── config/          # Config & feature flag system
│   ├── db/schema/       # 22 Drizzle schema files
│   ├── hooks/           # 17 custom hooks (crossfade, sync, media session, artist metadata, etc.)
│   ├── services/        # ~98 backend service modules
│   │   ├── ai-dj/       # AI DJ core engine
│   │   ├── background-discovery/
│   │   ├── cache/       # Caching layer
│   │   ├── lastfm/      # Last.fm API client
│   │   ├── lidarr/      # Lidarr integration
│   │   ├── library-sync/# Navidrome sync
│   │   ├── llm/         # LLM providers (Ollama, Anthropic, OpenRouter, GLM)
│   │   └── offline/     # Offline/PWA support
│   ├── stores/          # 9 Zustand stores
│   └── utils/           # Shuffle scoring, device info, etc.
├── routes/              # TanStack file-based routes
│   ├── (auth)/          # Login / Signup
│   ├── api/             # 148 API endpoints
│   ├── dashboard/       # Dashboard, analytics, discover, mood
│   ├── dj/              # DJ set builder & settings
│   ├── downloads/       # Download management
│   ├── library/         # Artists / albums / search
│   ├── music-identity/  # Wrapped-style identity page
│   ├── playlists/       # Playlist views & collaboration
│   ├── settings/        # Playback, services, profile, notifications
│   └── tasks/           # Background task management
└── styles.css

mobile/                  # iOS app (see mobile/README.md)
├── build-ios.sh         # Builds the unsigned .ipa on a Mac
├── ios-plugin/          # Capacitor bridge: NativeAudioPlugin (AVPlayer engine), NativeDJ (two-deck DJ)
└── ios/AIDJKit/         # Capacitor-free Swift core: models, server client, mix math (+ tests)
```

---

## Architecture

Detailed architecture documentation is auto-generated from the codebase:

| Document | Description |
|----------|-------------|
| [`SYSTEM-MAP.md`](docs/generated/SYSTEM-MAP.md) | Where everything is -- stores, schemas, routes, services, hooks, components |
| [`AUDIO-PLAYBACK.md`](docs/generated/AUDIO-PLAYBACK.md) | Dual-deck crossfade, audio store, stall recovery, cross-device sync |
| [`RECOMMENDATION-ENGINE.md`](docs/generated/RECOMMENDATION-ENGINE.md) | Scoring pipeline, weights, compound/skip/DJ formulas, discovery |
| [`DATA-MODEL.md`](docs/generated/DATA-MODEL.md) | Complete table reference with columns, types, indexes, relationships |
| [`EXTERNAL-INTEGRATIONS.md`](docs/generated/EXTERNAL-INTEGRATIONS.md) | Protocol, auth, config, and gotchas for each external service |
| [`CONVENTIONS.md`](docs/generated/CONVENTIONS.md) | Code patterns, naming, do/don't pairs with examples |

---

## Development

```bash
npm run dev             # Start dev server (port 3003)
npm run build           # Production build (node-server target)
npm test                # Run tests (watch mode)
npm run test:coverage   # Run with coverage report
npm run lint            # Lint with ESLint
npm run db              # Generate & apply database migrations
npm run db:studio       # Open Drizzle Studio
```

CI runs on every push and PR: lint, build, unit tests (Vitest), an `npm audit` security gate (fails on any high/critical advisory not on the documented allowlist), and a Gitleaks secret scan.

---

## Contributing

Issues, ideas and pull requests are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup and conventions,
[SECURITY.md](./SECURITY.md) to report vulnerabilities privately, and [Discussions](https://github.com/lolimmlost/aidj/discussions) for questions.

---

## License

[MIT](./LICENSE)
