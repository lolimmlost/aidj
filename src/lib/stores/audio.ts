import { RESTART_CURRENT_EVENT } from '@/lib/player/previous';
import { create } from 'zustand';
import { canApply, queueAfter, recordEdit, songLabel, songsLabel, tagsAfter, type QueueEdit } from '@/lib/utils/queue-history';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { Song } from '@/lib/types/song';
import { fromSyncSong } from '@/lib/types/sync';
import type { PlaybackStateResponse } from '@/lib/types/sync';
import { getDeviceInfo } from '@/lib/utils/device';
import { usePreferencesStore } from './preferences';
import { aiDJActions, goesOnWithAIDJ } from './ai-dj-actions';
import { learnFrom, sendFeedback } from './ai-dj-feedback';
import { toast } from '@/lib/toast';
import { shuffleSongs, unshuffleUpcoming } from '@/lib/utils/shuffle-scoring';
import { peekRecentlyPlayedIds } from '@/lib/utils/recently-played';
import { unlockAudioForGesture } from '@/lib/utils/audio-unlock';
import { takeOverAt, type HeardDevice } from '@/lib/services/playback-handoff';
import { withSources } from '@/lib/player/song-source';
import { serverTime } from '@/lib/utils/server-clock';
import type { SeededRadioSeed, ArtistVariety } from '@/lib/services/seeded-radio';

export { goesOnWithAIDJ };
export { dripInsertIndex } from './ai-dj-answer';

// Any non-additive queue replacement clears radio-session state. Spread into
// the `set(...)` call of every action that swaps out the playlist wholesale.
export interface RadioDiscoveryArtist {
  name: string;
  source: 'lastfm' | 'aurral';
  matchScore: number;
}

/** How you added a song yourself (the queue shows it next to AI DJ / Autoplay picks). */
export type UserQueued = 'next' | 'end' | 'now';

/** Tag songs as added by you, without dropping earlier tags. */
const tagUser = (prev: Record<string, UserQueued>, songs: Song[], how: UserQueued) => {
  const next = { ...prev };
  for (const s of songs) next[s.id] = how;
  return next;
};

/** Counts what you start: an answer asked for before the last one (a slow radio) is too late. */
let starts = 0;

/** What a new list ends: a radio session, undo / redo, and who added which song. */
export const RADIO_RESET = {
  get startSeq() { return ++starts; },
  isRadioSession: false,
  radioSeed: null as SeededRadioSeed | null,
  radioVariety: 'medium' as ArtistVariety,
  radioTargetMinutes: null as number | null,
  radioDiscoveryArtists: [] as RadioDiscoveryArtist[],
  // A new list also ends undo / redo: those edits were made to the old one.
  queueUndo: [] as QueueEdit[],
  queueRedo: [] as QueueEdit[],
  // Kept per song id: a song the AI DJ picked for an earlier list is yours in a list you start.
  // Skipping it counted as a thumbs-down for the pick.
  get aiQueuedSongIds() { return new Set<string>(); },
  get aiDripSongIds() { return new Set<string>(); },
  get nudgedSongIds() { return new Set<string>(); },
  get autoplayQueuedSongIds() { return new Set<string>(); },
  userQueuedSongIds: {} as Record<string, UserQueued>,
} as const;

/** The tags songs you add get, with the ones they had, for undo. */
const addedTags = (prev: Record<string, UserQueued>, songs: Song[], tag: UserQueued): QueueEdit['added'] =>
  ({ tag, had: Object.fromEntries(songs.map((s) => [s.id, prev[s.id]])) });

export interface StartRadioOptions {
  variety?: ArtistVariety;
  /** Target queue length in minutes (10–300). Omit for default ~40-track behavior. */
  targetMinutes?: number;
}

export interface AudioState {
  playlist: Song[];
  currentSongIndex: number;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isShuffled: boolean;
  /** Queue as it was before shuffle was turned on — restored when it's turned off. */
  originalQueue: Song[];
  repeatMode: 'off' | 'all' | 'one';
  // AI DJ state (Story 3.9)
  aiDJEnabled: boolean;
  aiDJLastQueueTime: number;
  aiQueuedSongIds: Set<string>;
  /** The AI DJ picks dripped in right after the current song (a subset of aiQueuedSongIds; not persisted). */
  aiDripSongIds: Set<string>;
  /** The AI DJ's songs you asked for with More like this (a subset of aiQueuedSongIds; not persisted). */
  nudgedSongIds: Set<string>;
  aiDJIsLoading: boolean;
  /** Seeding the queue (seedQueueWithRecommendations): separate from aiDJIsLoading so the top-up isn't held up. */
  aiDJSeeding: boolean;
  aiDJError: string | null;
  // Track recently recommended songs for diversity
  aiDJRecentlyRecommended: Array<{songId: string; timestamp: number; artist?: string}>;
  // Phase 1.2: Track artist counts across batches to prevent exhaustion
  aiDJArtistBatchCounts: Map<string, {count: number; lastQueued: number}>;
  // Phase 4.1: Track artists on fatigue cooldown (artist -> cooldown end timestamp)
  aiDJArtistFatigueCooldowns: Map<string, number>;
  // Flag to prevent auto-refresh during user actions
  aiDJUserActionInProgress: boolean;
  /** The last song, left with Next or `ended` at `at`, while the AI DJ or More like this looks for what comes after it. `start`: startSeq then. */
  aiDJNext: { songId: string; start: number; ended: boolean; at: number } | null;
  // Drip-feed recommendation model: add 1 rec every N songs played
  songsPlayedSinceLastRec: number;
  // Crossfade settings
  crossfadeEnabled: boolean;
  crossfadeDuration: number;
  // Undo state for clear queue
  lastClearedQueue: {
    songs: Song[];
    timestamp: number;
  } | null;
  /** Goes up with each thing you start: a list, a song, a radio. Transient. */
  startSeq: number;
  /** Your edits to the songs ahead, newest last, for undo and redo. Transient. */
  queueUndo: QueueEdit[];
  queueRedo: QueueEdit[];
  // Queue panel visibility
  queuePanelOpen: boolean;
  // Recently played songs for "fewer repeats" shuffle mode (Spotify-style)
  recentlyPlayedIds: string[];
  // Skip counts for shuffle deprioritization (songId → count, persisted)
  skipCounts: Record<string, number>;
  // AI DJ adaptive state (transient — NOT persisted, reset on rehydrate)
  aiDJConsecutiveSkips: number;
  aiDJSessionGenreCounts: Record<string, number>;
  aiDJRecommendationReasons: Record<string, string>;
  // Autoplay queueing state
  autoplayEnabled: boolean;
  autoplayBlendMode: 'crossfade' | 'silence' | 'reverb_tail';
  autoplayTransitionDuration: number;
  autoplaySmartTransitions: boolean;
  autoplayIsLoading: boolean;
  autoplayTransitionActive: boolean;
  autoplayLastQueueTime: number;
  autoplayQueuedSongIds: Set<string>;
  /** Songs you added yourself this session: Play next, Add to queue, or Play now. Transient. */
  userQueuedSongIds: Record<string, UserQueued>;
  // WiFi reconnect recovery state
  wasPlayingBeforeUnload: boolean; // Persisted - captures playback intent before page unload
  pendingPlaybackResume: boolean; // Transient - signals that playback should resume after rehydration
  // Cross-device sync timestamps (per-field conflict resolution)
  queueUpdatedAt: string;
  positionUpdatedAt: string;
  playStateUpdatedAt: string;
  // UI: whether the device picker dropdown is open (lifted from PlayerBar so
  // gating code in actions can open it via toast actions).
  isDevicePickerOpen: boolean;
  // Remote device indicator (set when another device is active): what it last told us
  remoteDevice: (HeardDevice & {
    deviceId: string | null;
    deviceName: string | null;
    songName?: string | null;
    artist?: string | null;
    durationMs?: number;
  }) | null;
  // Last known playback position/duration — updated by setCurrentTime/setDuration,
  // read by nextSong for skip detection. Avoids reading stale state.currentTime
  // which may already be reset to 0 by loadSong on rapid skips.
  lastKnownPosition: number;
  lastKnownDuration: number;
  // Transient: timestamp of most recent user-initiated pause (self-expiring guard for stall recovery)
  _userPauseAt: number;
  // Transient: timestamp of most recent AudioContext interrupt (iOS state bounce guard)
  _lastAudioContextInterrupt: number;
  // Transient: snapshots persisted currentTime during rehydration before effects can overwrite it
  _rehydratedCurrentTime: number;
  // Transient: radio session play counter for profile refresh trigger (Story 9.3)
  radioSessionPlayCount: number;
  isRadioSession: boolean;
  radioSeed: SeededRadioSeed | null;
  radioVariety: ArtistVariety;
  radioTargetMinutes: number | null;
  radioDiscoveryArtists: RadioDiscoveryArtist[];
  // Auto-recompute trigger for AI DJ affinity profile. The profile drives the
  // "profile-based recommendations (zero API calls)" path — without periodic
  // recompute it stays frozen at onboarding values and the AI DJ recommends
  // the same handful of songs forever. We trigger a fresh
  // /api/profile/update after N recorded plays AND M hours since the last
  // update — both conditions must hold so we don't thrash.
  playsSinceLastProfileUpdate: number;
  lastProfileUpdateAt: number; // epoch ms; 0 = never

  setPlaylist: (songs: Song[]) => void;
  playSong: (songId: string, newPlaylist?: Song[]) => void;
  playNow: (songId: string, song: Song) => void;
  markUserPause: () => void;
  setIsPlaying: (playing: boolean) => void;
  setCurrentTime: (time: number) => void;
  setDuration: (dur: number) => void;
  setVolume: (vol: number) => void;
  nextSong: (userSkip?: boolean) => void;
  previousSong: () => void;
  clearPlaylist: () => void;
  addPlaylist: (songs: Song[]) => void;
  addPlaylistToQueue: (songs: Song[], replaceQueue?: boolean) => void;
  addToQueueNext: (songs: Song[]) => void;
  addToQueueEnd: (songs: Song[]) => void;
  getUpcomingQueue: () => Song[];
  removeFromQueue: (index: number) => void;
  clearQueue: () => void;
  undoClearQueue: () => void;
  /** Take back / do again your last edit to the songs ahead. Returns what it was, or null when there is none. */
  undoQueueEdit: () => string | null;
  redoQueueEdit: () => string | null;
  reorderQueue: (fromIndex: number, toIndex: number) => void;
  toggleShuffle: () => void;
  toggleRepeat: () => void;
  shufflePlaylist: () => void;
  /** Replace the queue with `songs` shuffled and start playing (shuffle stays on). */
  playShuffled: (songs: Song[]) => void;
  // AI DJ actions (Story 3.9)
  /** Turn AI DJ on/off. `save: false` only updates the player: used when copying the saved
   *  preferences into it, so a copy made before they load can't write defaults back (#486). */
  setAIDJEnabled: (enabled: boolean, opts?: { save?: boolean }) => void;
  /**
   * Refill the queue with AI DJ recommendations when needed. `minAhead`: keep
   * at least this many songs after the current one (the iOS native player asks
   * for more, since JS can't refill while the phone is locked).
   */
  monitorQueueForAIDJ: (opts?: { minAhead?: number }) => Promise<void>;
  setAIUserActionInProgress: (inProgress: boolean) => void;
  // Nudge mode - "more like this" for current song (Story 3.9 enhancement)
  nudgeMoreLikeThis: () => Promise<void>;
  // Queue seeding - inject recommendations throughout existing queue
  seedQueueWithRecommendations: () => Promise<void>;
  // Crossfade actions
  setCrossfadeEnabled: (enabled: boolean) => void;
  setCrossfadeDuration: (duration: number) => void;
  toggleQueuePanel: () => void;
  // Autoplay queueing actions
  setAutoplayEnabled: (enabled: boolean) => void;
  setAutoplayBlendMode: (mode: 'crossfade' | 'silence' | 'reverb_tail') => void;
  setAutoplayTransitionDuration: (duration: number) => void;
  setAutoplaySmartTransitions: (enabled: boolean) => void;
  triggerAutoplayQueueing: () => Promise<void>;
  setAutoplayTransitionActive: (active: boolean) => void;
  skipAutoplayedSong: (songId: string) => void;
  // WiFi reconnect recovery actions
  setWasPlayingBeforeUnload: (value: boolean) => void;
  // Cross-device sync actions
  /** `heardAt`: when its position was true, on this device's clock (left out: by its own stamp). */
  applyServerState: (server: PlaybackStateResponse, heardAt?: number) => void;
  setRemoteDevice: (device: AudioState['remoteDevice']) => void;
  setDevicePickerOpen: (open: boolean) => void;
  /** Increment the post-onboarding play counter and, if thresholds are met,
   * fire an async /api/profile/update to refresh AI DJ affinity weights. */
  recordPlayForProfileTrigger: () => void;
  // Radio session actions (Story 9.3)
  incrementRadioPlayCount: () => void;
  setIsRadioSession: (isRadio: boolean) => void;
  // Seeded radio
  startRadio: (seed: SeededRadioSeed, opts?: StartRadioOptions) => Promise<void>;
  saveRadioAsPlaylist: (name: string) => Promise<{ playlistId: string; name: string } | null>;
  /**
   * Reconcile currentSongIndex with the song actually loaded on the active
   * deck. Used to close the UI/audio drift window when a crossfade, visibility
   * recovery, or other async event advances the deck before the store catches
   * up. No-op when already in sync or the song isn't in the playlist.
   */
  syncIndexToActiveSong: (songId: string | null | undefined) => void;
}

export const useAudioStore = create<AudioState>()(
  persist(
  (set, get): AudioState => ({
    playlist: [],
    currentSongIndex: -1,
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    volume: 0.5,
    isShuffled: false,
    originalQueue: [],
    repeatMode: 'off',
    // AI DJ initial state (Story 3.9)
    aiDJEnabled: false,
    aiDJLastQueueTime: 0,
    aiQueuedSongIds: new Set<string>(),
    aiDripSongIds: new Set<string>(),
    nudgedSongIds: new Set<string>(),
    aiDJIsLoading: false,
    aiDJSeeding: false,
    aiDJError: null,
    aiDJRecentlyRecommended: [],
    aiDJArtistBatchCounts: new Map<string, {count: number; lastQueued: number}>(),
    aiDJArtistFatigueCooldowns: new Map<string, number>(),
    aiDJUserActionInProgress: false,
    aiDJNext: null,
    // Drip-feed recommendation model
    songsPlayedSinceLastRec: 0,
    // Crossfade initial state (default 0 = opt-in, user sets via Settings > Playback)
    crossfadeEnabled: true,
    crossfadeDuration: 0,
    lastClearedQueue: null,
    startSeq: 0,
    queueUndo: [],
    queueRedo: [],
    queuePanelOpen: false,
    recentlyPlayedIds: [],
    skipCounts: {},
    aiDJConsecutiveSkips: 0,
    aiDJSessionGenreCounts: {},
    aiDJRecommendationReasons: {},
    // Autoplay queueing initial state
    autoplayEnabled: false,
    autoplayBlendMode: 'crossfade',
    autoplayTransitionDuration: 4,
    autoplaySmartTransitions: true,
    autoplayIsLoading: false,
    autoplayTransitionActive: false,
    autoplayLastQueueTime: 0,
    autoplayQueuedSongIds: new Set<string>(),
    userQueuedSongIds: {},
    // WiFi reconnect recovery initial state
    wasPlayingBeforeUnload: false,
    pendingPlaybackResume: false,
    // Cross-device sync initial state — empty strings so server state always
    // wins on fresh load (these are not persisted to localStorage)
    queueUpdatedAt: '',
    positionUpdatedAt: '',
    playStateUpdatedAt: '',
    remoteDevice: null,
    isDevicePickerOpen: false,
    playsSinceLastProfileUpdate: 0,
    lastProfileUpdateAt: 0,
    lastKnownPosition: 0,
    lastKnownDuration: 0,
    _userPauseAt: 0,
    _lastAudioContextInterrupt: 0,
    _rehydratedCurrentTime: 0,
    radioSessionPlayCount: 0,
    isRadioSession: false,
    radioSeed: null,
    radioVariety: 'medium',
    radioTargetMinutes: null,
    radioDiscoveryArtists: [],

    setPlaylist: (songs: Song[]) => set({
      playlist: songs,
      currentSongIndex: 0,
      isShuffled: false,
      originalQueue: [],
      ...RADIO_RESET,
    }),

    playSong: (songId: string, newPlaylist?: Song[]) => {
      const state = get();
      // Gate: if another device is the active player, refuse to start a
      // competing local stream. Prompt the user to switch devices first
      // via the existing DevicePicker. Skip / next / prev still route
      // correctly via remote_command — only ad-hoc song-click is gated.
      if (state.remoteDevice && state.remoteDevice.isPlaying) {
        toast.warning('Another device is playing', {
          description: state.remoteDevice.deviceName
            ? `Active: ${state.remoteDevice.deviceName}. Switch device to play here.`
            : 'Switch device to play here.',
          action: {
            label: 'Switch device',
            onClick: () => get().setDevicePickerOpen(true),
          },
        });
        return;
      }
      let playlist: Song[] = newPlaylist || state.playlist;
      let index = playlist.findIndex((song: Song) => song.id === songId);

      if (index === -1) {
        // If newPlaylist provided, use it
        if (newPlaylist) {
          playlist = newPlaylist;
          index = playlist.findIndex((song: Song) => song.id === songId);
        }

        // If still not found, try to find in existing playlist
        if (index === -1) {
          const foundSong = state.playlist.find((s: Song) => s.id === songId);
          if (foundSong) {
            playlist = [foundSong];
            index = 0;
          } else {
            // Song not found anywhere, don't change state
            console.warn('Song not found:', songId);
            return;
          }
        }
      }

      // playSong may be handed a fresh playlist (full replacement) or a
      // single-song fallback — both cases wipe radio state. If the existing
      // queue is kept, radio continues (handled implicitly: state.playlist is
      // reused and RADIO_RESET is not applied).
      const replacing = playlist !== state.playlist;
      set({
        playlist,
        currentSongIndex: index,
        isPlaying: true,
        ...(replacing ? RADIO_RESET : { startSeq: ++starts }),
      });
    },

    playNow: (songId: string, song: Song) => {
      const state = get();
      // Gate: if another device is the active player, refuse to start a
      // competing local stream. See playSong for rationale.
      if (state.remoteDevice && state.remoteDevice.isPlaying) {
        toast.warning('Another device is playing', {
          description: state.remoteDevice.deviceName
            ? `Active: ${state.remoteDevice.deviceName}. Switch device to play here.`
            : 'Switch device to play here.',
          action: {
            label: 'Switch device',
            onClick: () => get().setDevicePickerOpen(true),
          },
        });
        return;
      }
      // Set user action flag to prevent AI DJ auto-refresh
      set({ aiDJUserActionInProgress: true });

      if (state.playlist.length === 0 || state.currentSongIndex === -1) {
        // No existing playlist, just play the song
        set({
          playlist: [song],
          currentSongIndex: 0,
          isPlaying: true,
          isShuffled: false,
          originalQueue: [],
          ...RADIO_RESET,
          userQueuedSongIds: { [song.id]: 'now' },
        });
      } else {
        // Replace the currently playing song with the new song
        // but keep the entire rest of the queue intact
        const newPlaylist = [
          ...state.playlist.slice(0, state.currentSongIndex),
          song,
          ...state.playlist.slice(state.currentSongIndex + 1)
        ];

        set({
          playlist: newPlaylist,
          currentSongIndex: state.currentSongIndex,
          isPlaying: true,
          startSeq: ++starts,
          userQueuedSongIds: tagUser(state.userQueuedSongIds, [song], 'now'),
        });
      }
      
      // Clear the flag after a short delay
      setTimeout(() => {
        set({ aiDJUserActionInProgress: false });
      }, 2000);
    },

    markUserPause: () => set({ _userPauseAt: Date.now() }),

    setIsPlaying: (playing: boolean) => {
      const { isPlaying, remoteDevice, playlist, currentSongIndex } = get();
      // Play here, while another device plays: go on from where it is now. The time we have for
      // its song is from when we last heard from it.
      const takesOver = playing && !isPlaying && !!remoteDevice?.isPlaying;
      const at = takesOver ? takeOverAt(remoteDevice, playlist[currentSongIndex]) : null;
      set({
        isPlaying: playing,
        wasPlayingBeforeUnload: playing,
        ...(at != null ? { currentTime: at, lastKnownPosition: at } : {}),
        // This device is the player from here on: the other one stops once it hears so.
        ...(takesOver ? { remoteDevice: { ...remoteDevice, isPlaying: false } } : {}),
      });
    },

    setCurrentTime: (time: number) => set({ currentTime: time, lastKnownPosition: time }),

    setDuration: (dur: number) => set({ duration: dur, lastKnownDuration: dur }),

    setVolume: (vol: number) => set({ volume: vol }),

    nextSong: (userSkip?: boolean) => {
      const state = get();
      if (state.playlist.length === 0) return;

      // Track the current song as recently played (for "fewer repeats" shuffle)
      const currentSong = state.playlist[state.currentSongIndex];
      const updates: Partial<AudioState> = {};

      if (currentSong) {
        const MAX_RECENT = 200;
        updates.recentlyPlayedIds = [
          currentSong.id,
          ...state.recentlyPlayedIds.filter(id => id !== currentSong.id)
        ].slice(0, MAX_RECENT);

        // --- Skip detection ---
        // Use lastKnownPosition/Duration instead of state.currentTime/duration
        // because loadSong may have already reset currentTime to 0 on rapid skips.
        const pos = state.lastKnownPosition;
        const dur = state.lastKnownDuration;
        // A skip = user listened >5s but <30% of song duration
        const isSkip = pos > 5 && dur > 0 && pos / dur < 0.3;
        // A listen-through = user heard ≥80% of the song
        const isListenThrough = dur > 0 && pos / dur >= 0.8;

        if (isSkip) {
          // Increment global skip count (persisted)
          const newSkipCounts = { ...state.skipCounts };
          newSkipCounts[currentSong.id] = (newSkipCounts[currentSong.id] || 0) + 1;
          updates.skipCounts = newSkipCounts;
          Object.assign(updates, learnFrom(state, currentSong, 'skipped'));
        } else if (isListenThrough) {
          Object.assign(updates, learnFrom(state, currentSong, 'heard'));
        }
      }

      // Repeat-one: stay on the same song (reset position to retrigger playback)
      // But allow user-initiated skips to advance normally
      if (state.repeatMode === 'one' && !userSkip) {
        set({
          ...updates,
          currentTime: 0,
          lastKnownPosition: 0,
          lastKnownDuration: 0,
        });
        return;
      }

      const nextIndex = state.currentSongIndex + 1;

      // Drip-feed model: increment songs played counter when AI DJ is enabled
      updates.songsPlayedSinceLastRec = state.aiDJEnabled ? state.songsPlayedSinceLastRec + 1 : state.songsPlayedSinceLastRec;

      // Radio session: increment play counter for profile refresh trigger (Story 9.3)
      if (state.isRadioSession) {
        updates.radioSessionPlayCount = state.radioSessionPlayCount + 1;
      }

      // Reset last-known position/duration so the next song starts fresh
      updates.lastKnownPosition = 0;
      updates.lastKnownDuration = 0;

      // End of queue
      if (nextIndex >= state.playlist.length) {
        if (state.repeatMode === 'all') {
          // Repeat-all: from the top, in the same order, also when shuffled. The iOS player goes on
          // by itself in that order: a new shuffle here passed over songs and played others twice.
          set({
            ...updates,
            currentSongIndex: 0,
            isPlaying: true,
          });
        } else if (goesOnWithAIDJ(state)) {
          // This one plays on until then, or has just ended. The end of monitorQueueForAIDJ, or of More like this, goes on.
          if (userSkip && !state.aiDJNext) toast.info('Finding the next song…');
          set({ aiDJNext: { songId: currentSong.id, start: state.startSeq, ended: !userSkip, at: Date.now() } });
          void get().monitorQueueForAIDJ();
          return;
        } else {
          // No repeat: stop at end
          set({
            ...updates,
            currentSongIndex: 0,
            isPlaying: false,
          });
        }
      } else {
        set({
          ...updates,
          currentSongIndex: nextIndex,
        });
      }

      // Trigger AI DJ monitoring when song changes (but not on initial load or manual skips)
      if (state.aiDJEnabled && state.currentSongIndex > 0) {
        setTimeout(() => {
          get().monitorQueueForAIDJ().catch(error => {
            console.error('AI DJ monitoring error after nextSong:', error);
          });
        }, 100);
      }
    },

    previousSong: () => {
      const state = get();
      if (state.playlist.length === 0) return;
      if (state.currentSongIndex <= 0 && state.repeatMode !== 'all') {
        // First song, no repeat-all: nothing before it. Restart it rather than jump to the
        // last song (which leaves Up next empty). PlayerBar seeks on this event.
        if (typeof window !== 'undefined') window.dispatchEvent(new Event(RESTART_CURRENT_EVENT));
        return;
      }
      const newIndex = (state.currentSongIndex - 1 + state.playlist.length) % state.playlist.length;
      set({ currentSongIndex: newIndex });
    },

    clearPlaylist: () => set({
      playlist: [],
      currentSongIndex: -1,
      isPlaying: false,
      isShuffled: false,
      originalQueue: [],
      ...RADIO_RESET,
    }),
    addPlaylist: (songs: Song[]) => {
      set({
        playlist: songs,
        currentSongIndex: 0,
        isPlaying: true,
        isShuffled: false,
        originalQueue: [],
        ...RADIO_RESET,
      });
    },
    addPlaylistToQueue: (songs: Song[], replaceQueue: boolean = false) => {
      const state = get();
      if (replaceQueue) {
        // Replace entire queue with new playlist
        set({
          playlist: songs,
          currentSongIndex: 0,
          isPlaying: true,
          isShuffled: false,
          originalQueue: [],
          ...RADIO_RESET,
        });
      } else {
        // Append to existing queue
        const newPlaylist = [...state.playlist, ...songs];
        set({ playlist: newPlaylist });
        // If nothing was playing, start playing the first new song
        if (state.currentSongIndex === -1 && songs.length > 0) {
          set({ currentSongIndex: state.playlist.length, isPlaying: true });
        }
      }
    },

    // Add songs right after the currently playing song
    addToQueueNext: (songs: Song[]) => {
      const state = get();
      // Set user action flag to prevent AI DJ auto-refresh
      set({ aiDJUserActionInProgress: true });

      if (state.playlist.length === 0 || state.currentSongIndex === -1) {
        // No playlist exists, just set it
        set({ playlist: songs, currentSongIndex: 0, isPlaying: true, userQueuedSongIds: tagUser({}, songs, 'next') });
      } else {
        // Insert songs after current song
        const newPlaylist = [
          ...state.playlist.slice(0, state.currentSongIndex + 1),
          ...songs,
          ...state.playlist.slice(state.currentSongIndex + 1),
        ];

        set({
          playlist: newPlaylist,
          userQueuedSongIds: tagUser(state.userQueuedSongIds, songs, 'next'),
          ...recordEdit(state, `adding ${songsLabel(songs)}`, newPlaylist.slice(state.currentSongIndex + 1), { added: addedTags(state.userQueuedSongIds, songs, 'next') }),
        });
      }

      // Clear the flag after a short delay
      setTimeout(() => {
        set({ aiDJUserActionInProgress: false });
      }, 2000);
    },

    // Add songs to the end of the queue
    addToQueueEnd: (songs: Song[]) => {
      const state = get();
      // Set user action flag to prevent AI DJ auto-refresh
      set({ aiDJUserActionInProgress: true });

      if (state.playlist.length === 0 || state.currentSongIndex === -1) {
        // No playlist exists, just set it
        set({ playlist: songs, currentSongIndex: 0, isPlaying: true, userQueuedSongIds: tagUser({}, songs, 'end') });
      } else {
        // Append to end
        const newPlaylist = [...state.playlist, ...songs];

        set({
          playlist: newPlaylist,
          userQueuedSongIds: tagUser(state.userQueuedSongIds, songs, 'end'),
          ...recordEdit(state, `adding ${songsLabel(songs)}`, newPlaylist.slice(state.currentSongIndex + 1), { added: addedTags(state.userQueuedSongIds, songs, 'end') }),
        });
      }

      // Clear the flag after a short delay
      setTimeout(() => {
        set({ aiDJUserActionInProgress: false });
      }, 2000);
    },

    // Get the upcoming queue (songs after current, or all songs if nothing playing)
    getUpcomingQueue: () => {
      const state = get();
      // If nothing is playing, show entire playlist as upcoming
      if (state.currentSongIndex === -1) {
        return state.playlist;
      }
      // If on last song, no upcoming songs
      if (state.currentSongIndex >= state.playlist.length - 1) {
        return [];
      }
      return state.playlist.slice(state.currentSongIndex + 1);
    },

    // Remove a song from the queue by index
    removeFromQueue: (index: number) => {
      const state = get();
      if (index < 0 || index >= state.playlist.length) return;

      // Clean up recommendation reasons for the removed song
      const removedSong = state.playlist[index];
      let newReasons = state.aiDJRecommendationReasons;
      if (removedSong && removedSong.id in state.aiDJRecommendationReasons) {
        newReasons = { ...state.aiDJRecommendationReasons };
        delete newReasons[removedSong.id];
      }

      const newPlaylist = state.playlist.filter((_, i) => i !== index);
      let newIndex = state.currentSongIndex;

      // Adjust current index if needed
      if (index < state.currentSongIndex) {
        newIndex--;
      } else if (index === state.currentSongIndex) {
        // If removing current song, keep index but song will change
        newIndex = Math.min(newIndex, newPlaylist.length - 1);
      }

      set({
        playlist: newPlaylist,
        currentSongIndex: newPlaylist.length === 0 ? -1 : newIndex,
        isPlaying: newPlaylist.length === 0 ? false : state.isPlaying,
        aiDJRecommendationReasons: newReasons,
        ...(index > state.currentSongIndex
          ? recordEdit(state, `removing ${songLabel(removedSong)}`, newPlaylist.slice(state.currentSongIndex + 1))
          // Repeat all: it was up next too, a lap ahead.
          : index < state.currentSongIndex && state.repeatMode === 'all'
            ? recordEdit(state, `removing ${songLabel(removedSong)}`, state.playlist.slice(state.currentSongIndex + 1),
              { earlier: { song: removedSong, after: state.playlist[index - 1]?.id ?? null } })
            : {}),
      });
    },

    // Clear everything after the current song
    clearQueue: () => {
      const state = get();
      const upcomingSongs = state.getUpcomingQueue();
      
      // Save the cleared queue for undo (only if there are songs to clear)
      if (upcomingSongs.length > 0) {
        set({
          lastClearedQueue: {
            songs: upcomingSongs,
            timestamp: Date.now(),
          }
        });
      }
      
      if (state.currentSongIndex === -1) {
        set({ playlist: [], currentSongIndex: -1, isPlaying: false });
      } else {
        const currentSong = state.playlist[state.currentSongIndex];
        set({
          playlist: currentSong ? [currentSong] : [],
          currentSongIndex: currentSong ? 0 : -1,
          ...(upcomingSongs.length > 0 ? recordEdit(state, 'clearing Up next', []) : {}),
        });
      }
    },

    // Undo the last clear queue operation
    undoClearQueue: () => {
      const state = get();
      
      if (!state.lastClearedQueue) {
        console.warn('No cleared queue to undo');
        return;
      }
      
      // Check if the undo is within 5 minutes (300 seconds)
      const timeSinceClear = (Date.now() - state.lastClearedQueue.timestamp) / 1000;
      if (timeSinceClear > 300) {
        console.warn('Undo window expired (5 minutes)');
        set({ lastClearedQueue: null });
        return;
      }
      
      // Restore the cleared songs to the queue
      const edit = state.queueUndo.at(-1);
      if (edit?.after.length === 0 && canApply(state, edit)) {
        get().undoQueueEdit(); // it knows what you added since, and keeps that
      } else {
        const currentSong = state.currentSongIndex >= 0 ? state.playlist[state.currentSongIndex] : null;
        set({
          playlist: currentSong ? [currentSong, ...state.lastClearedQueue.songs] : state.lastClearedQueue.songs,
          currentSongIndex: currentSong ? 0 : -1,
          lastClearedQueue: null, // Clear the undo state after use
        });
      }

      toast.success('Queue restored', {
        description: `Restored ${state.lastClearedQueue.songs.length} songs to your queue`,
      });
    },

    // Reorder songs in the queue
    reorderQueue: (fromIndex: number, toIndex: number) => {
      const state = get();

      if (fromIndex < 0 || fromIndex >= state.playlist.length || toIndex < 0 || toIndex >= state.playlist.length) {
        return;
      }

      if (fromIndex === toIndex) return;

      const newPlaylist = [...state.playlist];
      const [movedSong] = newPlaylist.splice(fromIndex, 1);
      newPlaylist.splice(toIndex, 0, movedSong);

      // Adjust current index if needed
      let newCurrentIndex = state.currentSongIndex;

      if (fromIndex === state.currentSongIndex) {
        // The current song is being moved
        newCurrentIndex = toIndex;
      } else if (fromIndex < state.currentSongIndex && toIndex >= state.currentSongIndex) {
        // A song before current was moved to after current
        newCurrentIndex--;
      } else if (fromIndex > state.currentSongIndex && toIndex <= state.currentSongIndex) {
        // A song after current was moved to before current
        newCurrentIndex++;
      }

      set({
        playlist: newPlaylist,
        currentSongIndex: newCurrentIndex,
        ...(fromIndex > state.currentSongIndex && toIndex > state.currentSongIndex
          ? recordEdit(state, `moving ${songLabel(movedSong)}`, newPlaylist.slice(state.currentSongIndex + 1))
          : {}),
      });
    },

    undoQueueEdit: () => {
      const state = get();
      const edit = state.queueUndo.at(-1);
      if (!canApply(state, edit)) {
        if (edit) set({ queueUndo: [], queueRedo: [] });
        return null;
      }
      set({
        ...queueAfter(state, edit, 'undo'),
        userQueuedSongIds: tagsAfter(state.userQueuedSongIds, edit, 'undo'),
        lastClearedQueue: null,
        queueUndo: state.queueUndo.slice(0, -1),
        queueRedo: [...state.queueRedo, edit],
      });
      return edit.label;
    },

    redoQueueEdit: () => {
      const state = get();
      const edit = state.queueRedo.at(-1);
      if (!canApply(state, edit)) {
        if (edit) set({ queueUndo: [], queueRedo: [] });
        return null;
      }
      set({
        ...queueAfter(state, edit, 'redo'),
        userQueuedSongIds: tagsAfter(state.userQueuedSongIds, edit, 'redo'),
        queueUndo: [...state.queueUndo, edit],
        queueRedo: state.queueRedo.slice(0, -1),
      });
      return edit.label;
    },

    // Shuffle functionality
    toggleShuffle: () => {
      const state = get();
      if (state.isShuffled) {
        // Turn off: put what's still to come back in the original order.
        const current = state.playlist[state.currentSongIndex];
        const played = state.playlist.slice(0, state.currentSongIndex + 1);
        const upcoming = state.playlist.slice(state.currentSongIndex + 1);
        set({
          playlist: state.originalQueue.length > 0
            ? [...played, ...unshuffleUpcoming(upcoming, state.originalQueue, current?.id)]
            : state.playlist,
          isShuffled: false,
          originalQueue: [],
        });
      } else {
        get().shufflePlaylist();
      }
    },

    toggleRepeat: () => {
      const state = get();
      const modes: Array<'off' | 'all' | 'one'> = ['off', 'all', 'one'];
      const nextIndex = (modes.indexOf(state.repeatMode) + 1) % modes.length;
      set({ repeatMode: modes[nextIndex] });
    },

    shufflePlaylist: () => {
      const state = get();
      const upcomingCount = state.playlist.length - state.currentSongIndex - 1;
      if (upcomingCount <= 1) return;

      const currentSong = state.playlist[state.currentSongIndex];
      const upcomingSongs = state.playlist.slice(state.currentSongIndex + 1);
      const shuffledUpcoming = shuffleSongs(upcomingSongs, {
        recentlyPlayedIds: peekRecentlyPlayedIds(state.recentlyPlayedIds),
      });
      const newPlaylist = currentSong ? [currentSong, ...shuffledUpcoming] : shuffledUpcoming;

      set({
        playlist: newPlaylist,
        currentSongIndex: currentSong ? 0 : -1,
        isShuffled: true,
        // Keep the order from the first shuffle if this is a re-shuffle.
        originalQueue: state.isShuffled && state.originalQueue.length > 0
          ? state.originalQueue
          : state.playlist,
      });
    },

    playShuffled: (songs: Song[]) => {
      if (songs.length === 0) return;
      const shuffled = shuffleSongs(songs, {
        recentlyPlayedIds: peekRecentlyPlayedIds(get().recentlyPlayedIds),
      });
      get().playSong(shuffled[0].id, shuffled);
      // playSong refuses while another device is playing — leave state alone then.
      if (get().playlist !== shuffled) return;
      set({ isShuffled: true, originalQueue: songs });
    },

    // The AI DJ: asking for songs and adding them, More like this, seeding, Autoplay's queueing
    ...aiDJActions(set, get),

    setCrossfadeEnabled: (enabled: boolean) => {
      set({ crossfadeEnabled: enabled });
    },

    setCrossfadeDuration: (duration: number) => {
      set({ crossfadeDuration: duration });
    },

    toggleQueuePanel: () => {
      set(state => ({ queuePanelOpen: !state.queuePanelOpen }));
    },

    // Autoplay queueing actions
    setAutoplayEnabled: (enabled: boolean) => {
      set({ autoplayEnabled: enabled });

      // Sync to preferences store
      usePreferencesStore.getState().setRecommendationSettings({ autoplayEnabled: enabled })
        .catch(error => {
          console.error('Failed to sync autoplay setting to preferences:', error);
        });
    },

    setAutoplayBlendMode: (mode: 'crossfade' | 'silence' | 'reverb_tail') => {
      set({ autoplayBlendMode: mode });

      usePreferencesStore.getState().setRecommendationSettings({ autoplayBlendMode: mode })
        .catch(error => {
          console.error('Failed to sync autoplay blend mode to preferences:', error);
        });
    },

    setAutoplayTransitionDuration: (duration: number) => {
      set({ autoplayTransitionDuration: duration });

      usePreferencesStore.getState().setRecommendationSettings({ autoplayTransitionDuration: duration })
        .catch(error => {
          console.error('Failed to sync autoplay transition duration to preferences:', error);
        });
    },

    setAutoplaySmartTransitions: (enabled: boolean) => {
      set({ autoplaySmartTransitions: enabled });

      usePreferencesStore.getState().setRecommendationSettings({ autoplaySmartTransitions: enabled })
        .catch(error => {
          console.error('Failed to sync autoplay smart transitions to preferences:', error);
        });
    },

    setAutoplayTransitionActive: (active: boolean) => {
      set({ autoplayTransitionActive: active });
    },

    /**
     * Skip (remove) an autoplayed song from the queue
     * Provides feedback that the user didn't want this recommendation
     */
    skipAutoplayedSong: (songId: string) => {
      const state = get();
      const songIndex = state.playlist.findIndex(s => s.id === songId);

      if (songIndex === -1) {
        console.warn('🎶 Autoplay: Song not found in playlist');
        return;
      }

      // Don't allow skipping the current song
      if (songIndex === state.currentSongIndex) {
        console.warn('🎶 Autoplay: Cannot skip current song');
        return;
      }

      // Remove the song from playlist
      const newPlaylist = state.playlist.filter((_, i) => i !== songIndex);
      let newIndex = state.currentSongIndex;

      // Adjust current index if needed
      if (songIndex < state.currentSongIndex) {
        newIndex--;
      }

      // Record negative feedback for the skipped song
      const skippedSong = state.playlist[songIndex];
      if (skippedSong) {
        sendFeedback(skippedSong, 'thumbs_down', 'autoplay_skip').catch(err => console.warn('Failed to record skip feedback:', err));
      }

      set({
        playlist: newPlaylist,
        currentSongIndex: newPlaylist.length === 0 ? -1 : newIndex,
      });

      toast.success('Song removed from queue', {
        description: `"${skippedSong?.title || skippedSong?.name}" skipped`,
      });
    },

    // WiFi reconnect recovery action
    setWasPlayingBeforeUnload: (value: boolean) => set({ wasPlayingBeforeUnload: value }),

    // Cross-device sync actions
    applyServerState: (server, heardAt) => {
      const local = get();
      const merged: Partial<AudioState> = {};
      let changed = false;

      const localIsPlaying = local.isPlaying;

      // Queue fields (playlist, currentIndex, shuffle):
      //   - If local is NOT playing: accept if server timestamp >= local (standard merge).
      //   - If local IS playing: only accept if server timestamp is STRICTLY newer.
      //     This allows a remote device's explicit skip/next to propagate to the
      //     active player, while preventing equal-timestamp echoes from overwriting
      //     the playing device's own queue state. (Fix for: phone skip not affecting
      //     desktop playback — the old code blocked ALL queue updates when playing.)
      const acceptQueue = localIsPlaying
        ? server.queueUpdatedAt > (local.queueUpdatedAt ?? '')
        : server.queueUpdatedAt >= (local.queueUpdatedAt ?? '');

      if (acceptQueue) {
        merged.playlist = server.queue.map(fromSyncSong);
        merged.currentSongIndex = server.currentIndex;
        merged.isShuffled = server.isShuffled;
        merged.originalQueue = server.isShuffled ? (server.originalQueue ?? []).map(fromSyncSong) : [];
        merged.queueUpdatedAt = server.queueUpdatedAt;
        // Who added a song comes with it. From a page of before that it doesn't: then those that were in our queue keep it.
        const ours = new Set(local.playlist.map((x) => x.id));
        const both = new Set(server.queue.filter((x) => ours.has(x.id)).map((x) => x.id));
        const kept = (ids: Set<string>) => new Set([...ids].filter((id) => both.has(id)));
        merged.nudgedSongIds = kept(local.nudgedSongIds);
        Object.assign(merged, withSources(server.queue, {
          aiQueuedSongIds: kept(local.aiQueuedSongIds),
          aiDripSongIds: kept(local.aiDripSongIds),
          autoplayQueuedSongIds: kept(local.autoplayQueuedSongIds),
          userQueuedSongIds: Object.fromEntries(Object.entries(local.userQueuedSongIds).filter(([id]) => both.has(id))),
        }));
        changed = true;
      }

      // Position (currentTime):
      //   - Same logic: non-playing devices accept >= (catch up to active player),
      //     playing devices only accept strictly newer (remote seek override).
      const acceptPosition = localIsPlaying
        ? server.positionUpdatedAt > (local.positionUpdatedAt ?? '')
        : server.positionUpdatedAt >= (local.positionUpdatedAt ?? '');

      if (acceptPosition) {
        merged.currentTime = server.currentPositionMs / 1000;
        merged.positionUpdatedAt = server.positionUpdatedAt;
        changed = true;
      }

      // Volume: always accept from server if different
      if (server.volume !== local.volume) {
        merged.volume = server.volume;
        changed = true;
      }

      // Never auto-set isPlaying to true (browser autoplay policy)
      // Track the remote device state — show indicator if another device
      // is (or was recently) the active player
      if (server.activeDevice?.id) {
        const localDevice = typeof window !== 'undefined' ? getDeviceInfo() : null;
        if (localDevice && server.activeDevice.id !== localDevice.deviceId) {
          const currentSong = server.queue?.[server.currentIndex];
          const now = Date.now();
          const stamped = Date.parse(server.positionUpdatedAt) - (serverTime(now) - now); // on our clock
          merged.remoteDevice = {
            deviceId: server.activeDevice.id,
            deviceName: server.activeDevice.name,
            // We play, and started later: this is from before it heard so.
            isPlaying: server.isPlaying && !(localIsPlaying && server.playStateUpdatedAt < (local.playStateUpdatedAt ?? '')),
            songId: currentSong?.id ?? null,
            songName: currentSong?.title || currentSong?.name || null,
            artist: currentSong?.artist || null,
            currentPositionMs: server.currentPositionMs ?? undefined,
            durationMs: currentSong?.duration ? currentSong.duration * 1000 : undefined,
            // The stored position is from that device's last push, often the start of the song.
            updatedAt: heardAt ?? (stamped < now ? stamped : now),
            playStateUpdatedAt: server.playStateUpdatedAt,
          };
          changed = true;
        } else if (local.remoteDevice) {
          // Active device is this device — clear stale remote indicator
          merged.remoteDevice = null;
          changed = true;
        }
      } else if (local.remoteDevice) {
        // No active device on server — clear stale remote indicator
        merged.remoteDevice = null;
        changed = true;
      }

      if (changed) {
        set(merged);
      }
    },

    setRemoteDevice: (device) => set({ remoteDevice: device }),

    setDevicePickerOpen: (open: boolean) => set({ isDevicePickerOpen: open }),

    recordPlayForProfileTrigger: () => {
      const PROFILE_REFRESH_PLAY_THRESHOLD = 10;
      const PROFILE_REFRESH_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4h
      const state = get();
      const nextCount = state.playsSinceLastProfileUpdate + 1;
      const now = Date.now();
      const cooledDown = now - state.lastProfileUpdateAt >= PROFILE_REFRESH_COOLDOWN_MS;
      if (nextCount >= PROFILE_REFRESH_PLAY_THRESHOLD && cooledDown) {
        // Optimistically reset both counters BEFORE the fetch so concurrent
        // plays during the recompute don't queue a second update.
        set({ playsSinceLastProfileUpdate: 0, lastProfileUpdateAt: now });
        console.log(`👤 [ProfileTrigger] Threshold reached (${nextCount} plays since last update, ${Math.round((now - state.lastProfileUpdateAt) / 3_600_000)}h cooldown) — recomputing AI DJ profile`);
        fetch('/api/profile/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ daysBack: 14 }),
        })
          .then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
          .then((data) => {
            console.log('👤 [ProfileTrigger] Profile update succeeded:', data?.data ?? data);
          })
          .catch((err) => {
            console.warn('👤 [ProfileTrigger] Profile update failed (will retry on next threshold):', err);
            // Roll back the cooldown so the next play retries sooner.
            set({ lastProfileUpdateAt: state.lastProfileUpdateAt });
          });
      } else {
        set({ playsSinceLastProfileUpdate: nextCount });
      }
    },

    incrementRadioPlayCount: () => set((state) => ({
      radioSessionPlayCount: state.radioSessionPlayCount + 1,
    })),

    setIsRadioSession: (isRadio: boolean) => set({ isRadioSession: isRadio }),

    syncIndexToActiveSong: (songId: string | null | undefined) => {
      if (!songId) return;
      const state = get();
      if (state.playlist[state.currentSongIndex]?.id === songId) return;
      const actualIndex = state.playlist.findIndex((s) => s.id === songId);
      if (actualIndex < 0) return;
      console.log(`[SYNC] Correcting currentSongIndex ${state.currentSongIndex} → ${actualIndex} (deck has ${songId})`);
      set({ currentSongIndex: actualIndex });
    },

    startRadio: async (seed: SeededRadioSeed, opts: StartRadioOptions = {}) => {
      // Gate: same as playSong/playNow — refuse to start a competing local
      // stream when another device is the active player. Surface the
      // existing DevicePicker so the user can transfer explicitly.
      const initialState = get();
      if (initialState.remoteDevice && initialState.remoteDevice.isPlaying) {
        toast.warning('Another device is playing', {
          description: initialState.remoteDevice.deviceName
            ? `Active: ${initialState.remoteDevice.deviceName}. Switch device to start radio here.`
            : 'Switch device to start radio here.',
          action: {
            label: 'Switch device',
            onClick: () => get().setDevicePickerOpen(true),
          },
        });
        return;
      }
      // The play() below runs after a ~4s fetch, outside the tap. On a cold
      // iOS launch that's refused unless the decks are unlocked now, while
      // this call is still inside the gesture (#311).
      unlockAudioForGesture();
      const variety = opts.variety ?? 'medium';
      const targetMinutes = opts.targetMinutes ?? null;
      // Gate AI DJ auto-refresh while the queue is being replaced. Released
      // 2s after we finish — same cadence as playNow / addToQueue actions —
      // so the monitor can't fire against a half-settled queue.
      const asked = ++starts;
      set({ aiDJUserActionInProgress: true, startSeq: asked });
      try {
        const res = await fetch('/api/radio/seeded', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            seed,
            variety,
            ...(targetMinutes != null ? { targetMinutes } : {}),
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err?.message || `Failed to start radio (${res.status})`);
        }
        const json = await res.json();
        if (get().startSeq !== asked) {
          toast.info('Radio not started', { description: 'You started something else meanwhile' });
          return;
        }
        const songs: Song[] = json?.data?.songs ?? [];
        const label: string = json?.data?.seedInfo?.label ?? 'Radio';
        const discoveryArtists: RadioDiscoveryArtist[] = json?.data?.discoveryArtists ?? [];
        if (songs.length === 0) {
          toast.warning('No songs found for this radio seed');
          return;
        }
        get().setPlaylist(songs);
        set({
          isPlaying: true,
          isRadioSession: true,
          radioSeed: seed,
          radioVariety: variety,
          radioTargetMinutes: targetMinutes,
          radioSessionPlayCount: 0,
          radioDiscoveryArtists: discoveryArtists,
        });
        toast.success(`Radio started — ${label}`);
      } catch (err) {
        console.error('[startRadio] failed:', err);
        toast.error(err instanceof Error ? err.message : 'Failed to start radio');
      } finally {
        setTimeout(() => set({ aiDJUserActionInProgress: false }), 2000);
      }
    },

    saveRadioAsPlaylist: async (name: string) => {
      const state = get();
      const songIds = state.playlist.map((s) => s.id).filter(Boolean);
      if (songIds.length === 0) {
        toast.warning('Queue is empty — nothing to save');
        return null;
      }
      try {
        const res = await fetch('/api/playlists/create-from-ids', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, songIds }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err?.message || `Failed to save playlist (${res.status})`);
        }
        const json = await res.json();
        const playlistId: string | undefined = json?.data?.playlistId;
        const savedName: string = json?.data?.name ?? name;
        toast.success(`Saved as "${savedName}"`);
        return playlistId ? { playlistId, name: savedName } : null;
      } catch (err) {
        console.error('[saveRadioAsPlaylist] failed:', err);
        toast.error(err instanceof Error ? err.message : 'Failed to save playlist');
        return null;
      }
    },
  }),
  {
    name: 'audio-player-storage',
    storage: createJSONStorage(() => localStorage),
    // Only persist essential playback state, not transient state
    partialize: (state) => ({
      // Per-device user preferences only — server owns queue/position/timestamps
      volume: state.volume,
      aiDJEnabled: state.aiDJEnabled,
      aiDJRecentlyRecommended: state.aiDJRecentlyRecommended,
      crossfadeEnabled: state.crossfadeEnabled,
      crossfadeDuration: state.crossfadeDuration,
      autoplayEnabled: state.autoplayEnabled,
      autoplayBlendMode: state.autoplayBlendMode,
      autoplayTransitionDuration: state.autoplayTransitionDuration,
      autoplaySmartTransitions: state.autoplaySmartTransitions,
      recentlyPlayedIds: state.recentlyPlayedIds,
      skipCounts: state.skipCounts,
      playsSinceLastProfileUpdate: state.playsSinceLastProfileUpdate,
      lastProfileUpdateAt: state.lastProfileUpdateAt,
    }),
    // Only preferences are persisted — queue/position come from server on mount
    onRehydrateStorage: () => (state) => {
      if (state) {
        // Reset transient state
        state.aiDJIsLoading = false;
        state.aiDJSeeding = false;
        state.aiDJError = null;
        state.aiDJUserActionInProgress = false;
        state._userPauseAt = 0;
        state.songsPlayedSinceLastRec = 0;
        state.radioSessionPlayCount = 0;
        state.isRadioSession = false;
        state.radioSeed = null;
        state.radioVariety = 'medium';
        state.radioTargetMinutes = null;
        state.aiQueuedSongIds = new Set<string>();
        state.aiDripSongIds = new Set<string>();
        state.autoplayIsLoading = false;
        state.autoplayTransitionActive = false;
        state.autoplayQueuedSongIds = new Set<string>();
        state.userQueuedSongIds = {};
        state.aiDJConsecutiveSkips = 0;
        state.aiDJSessionGenreCounts = {};
        state.aiDJRecommendationReasons = {};
        state.lastKnownPosition = 0;
        state.lastKnownDuration = 0;
        // Clean up expired AI DJ recommendations
        const now = Date.now();
        if (state.aiDJRecentlyRecommended?.length) {
          state.aiDJRecentlyRecommended = state.aiDJRecentlyRecommended.filter(
            rec => now - rec.timestamp < 28800000
          );
        }
        // LRU eviction for skipCounts: keep top 500
        if (state.skipCounts && Object.keys(state.skipCounts).length > 500) {
          const sorted = Object.entries(state.skipCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 500);
          state.skipCounts = Object.fromEntries(sorted);
        }
      }
    },
  }
  )
);
