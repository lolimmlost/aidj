import type { Song } from '@/lib/types/song';
import { toast } from '@/lib/toast';
import type { AudioState } from './audio';
import { addSongs, songsAhead, tooLate } from './ai-dj-answer';
import { sendFeedback } from './ai-dj-feedback';
import { aiDJLog } from './ai-dj-log';
import { askForSongs, buildRequest, stillResting } from './ai-dj-request';
import { RULES, type BusyFlag, type Way } from './ai-dj-rules';
import { usePreferencesStore, type RecommendationSettings } from './preferences';

type AIDJActions = Pick<AudioState,
  'setAIUserActionInProgress' | 'setAIDJEnabled' | 'monitorQueueForAIDJ' | 'nudgeMoreLikeThis' | 'seedQueueWithRecommendations' | 'triggerAutoplayQueueing'>;

const settingsNow = () => usePreferencesStore.getState().preferences.recommendationSettings;

/** Why the AI DJ is off, or null: its own switch, and the two in the settings. */
function whyOff(s: Pick<AudioState, 'aiDJEnabled'>): string | null {
  const { aiEnabled, aiDJEnabled } = settingsNow();
  return !s.aiDJEnabled ? 'off' : !aiEnabled ? 'AI off in settings' : !aiDJEnabled ? 'AI DJ off in settings' : null;
}

/**
 * Next on the last song, or its end: the songs of the AI DJ, or of More like this while that looks, come next, as soon
 * as they are found. Without that Next did nothing there, or stopped the music.
 */
export function goesOnWithAIDJ(s: Pick<AudioState, 'playlist' | 'currentSongIndex' | 'repeatMode' | 'aiDJEnabled' | 'aiDJIsLoading'>): boolean {
  return s.playlist.length > 0 && s.currentSongIndex === s.playlist.length - 1 && s.repeatMode === 'off' && (s.aiDJIsLoading || !whyOff(s));
}

/** Seeding asks once per song, so for the nearest few only: over a long list (liked songs) it took minutes. */
const SEEDS_MAX = 5;

/** The songs ahead to find one for each: `density` in every ten, not the AI DJ's own. */
export function seedSongs(ahead: Song[], density: number, picked: Set<string>): Song[] {
  const every = Math.floor(10 / density); // 2: every fifth
  return ahead.filter((song, i) => i % every === 0 && !picked.has(song.id)).slice(0, SEEDS_MAX);
}

/** What the AI DJ has to do now, if anything: a refill when few songs are left (`minAhead`: the iPhone wants more of them), else a drip. */
export function whatIsDue(s: Pick<AudioState, 'playlist' | 'currentSongIndex' | 'songsPlayedSinceLastRec' | 'aiDJConsecutiveSkips'>, settings: RecommendationSettings, minAhead = 0) {
  const ahead = songsAhead(s);
  const threshold = Math.max(settings.aiDJQueueThreshold ?? 2, minAhead - 1);
  // One song every few you play, further apart when you keep skipping them.
  const skips = s.aiDJConsecutiveSkips;
  const dripEvery = (settings.aiDJDripInterval ?? 3) * (skips >= 5 ? 3 : skips >= 3 ? 2 : 1);
  const way: Way | null = ahead <= threshold ? 'refill' : s.songsPlayedSinceLastRec >= dripEvery ? 'drip' : null;
  return { way, counts: { ahead, threshold, played: s.songsPlayedSinceLastRec, dripEvery } };
}

/** The AI DJ is asked once more when what held it up is over: nothing else would, before the next song. */
let askAgain: ReturnType<typeof setTimeout> | undefined;

/** The AI DJ's part of the audio store. */
export function aiDJActions(set: (change: Partial<AudioState>) => void, get: () => AudioState): AIDJActions {
  const busy = (way: Way, on: boolean): Partial<Record<BusyFlag, boolean>> => ({ [RULES.busy[way]]: on });

  const nothingFound = (way: Way, song: Song) => {
    const { error, toast: say } = RULES.nothing[way];
    set({ ...busy(way, false), ...(error ? { aiDJError: error } : {}) });
    if (say) toast[say.kind](say.title, { description: say.text(song) });
  };

  const failed = (way: Way, error: unknown, attrs: { trigger?: Way; ms?: number } = {}) => {
    const { title, text, isAIDJError, retry, log } = RULES.failed[way];
    const message = error instanceof Error ? error.message : text;
    console.error(`${RULES.name[way]} Error:`, message);
    if (log) aiDJLog('warn', log, { ...attrs, error: message });
    set({ ...busy(way, false), ...(isAIDJError ? { aiDJError: message } : {}) });
    const askNow = () => {
      set({ aiDJError: null });
      get().monitorQueueForAIDJ().catch(err => {
        console.error('AI DJ retry failed:', err);
      });
    };
    toast.error(title, { description: message, ...(retry ? { action: { label: 'Retry', onClick: askNow } } : {}) });
  };

  /** The last song was left meanwhile (nextSong): on with what comes now, unless something else was started. */
  const goOn = () => {
    const left = get().aiDJNext;
    if (!left) return;
    set({ aiDJNext: null });
    const s = get();
    if (s.startSeq !== left.start || s.playlist[s.currentSongIndex]?.id !== left.songId) return;
    // A phone that was locked meanwhile gets the answer when it wakes: too late to start music.
    const soon = Date.now() - left.at < 60_000;
    if (soon && songsAhead(s) > 0) s.nextSong(!left.ended);
    else if (left.ended) set({ currentSongIndex: 0, isPlaying: false }); // nothing found: stop at the end
  };

  return {
    setAIUserActionInProgress: (inProgress) => set({ aiDJUserActionInProgress: inProgress }),

    setAIDJEnabled: (enabled, opts) => {
      set({ aiDJEnabled: enabled, aiDJError: null });

      // Also update preferences to keep them in sync — unless this call is itself a copy of them (#486)
      if (opts?.save !== false) {
        usePreferencesStore.getState().setRecommendationSettings({ aiDJEnabled: enabled })
          .catch(error => {
            console.error('Failed to sync AI DJ setting to preferences:', error);
          });
      }

      // If enabled, trigger monitoring and potentially seeding
      if (enabled) {
        const state = get();
        if (settingsNow().aiDJSeedQueueEnabled) {
          console.log('🌱 AI DJ enabled with seeding - seeding queue');
          state.seedQueueWithRecommendations().catch(error => {
            console.error('Queue seeding error:', error);
          });
        }
        state.monitorQueueForAIDJ().catch(error => {
          console.error('AI DJ monitoring error:', error);
        });
      }
    },

    monitorQueueForAIDJ: async (opts) => {
      const state = get();
      const ahead = songsAhead(state);
      const skipped = (reason: string) => aiDJLog('info', 'skipped', { reason, ahead, minAhead: opts?.minAhead });
      const later = (ms: number) => {
        clearTimeout(askAgain);
        askAgain = setTimeout(() => void get().monitorQueueForAIDJ(opts), ms);
      };

      const off = whyOff(state);
      if (off) return skipped(off);
      // The device that plays asks. The songs two of them got would replace each other in the queue.
      if (state.remoteDevice?.isPlaying && !state.isPlaying) return skipped('another device plays');
      if (state.aiDJIsLoading) return skipped('already loading');
      const settings = settingsNow();

      if (state.aiDJConsecutiveSkips === 5) {
        toast.info('AI DJ is backing off', {
          description: 'Try adjusting your preferences in Settings',
        });
      }
      const { way, counts } = whatIsDue(state, settings, opts?.minAhead);
      if (!way) return aiDJLog('info', 'waiting', counts);

      // Skip if user is manually adding songs or giving feedback (that lasts 2 s)
      if (state.aiDJUserActionInProgress) {
        later(2500);
        return skipped('user action in progress');
      }

      // A pause of 10 s. Not with nothing left to play: the songs of a moment ago were for another list,
      // or have been skipped already.
      const wait = 10_000 - (Date.now() - state.aiDJLastQueueTime);
      if (ahead > 0 && wait > 0) {
        const remainingSec = Math.ceil(wait / 1000);
        console.log(`🎵 AI DJ: Cooldown active, ${remainingSec}s remaining`);
        aiDJLog('info', 'skipped', { reason: 'cooldown', remainingSec, ...counts });
        return later(wait);
      }
      clearTimeout(askAgain);

      console.log(`🎵 AI DJ: ${way === 'drip' ? 'Drip interval reached' : 'Queue needs refill'}, fetching recommendation...`);
      const startedAt = Date.now();
      const took = () => Date.now() - startedAt;
      aiDJLog('info', 'fetching', { trigger: way, ...counts });
      set({ aiDJIsLoading: true, aiDJError: null });

      let again = false;
      try {
        const song = state.playlist[state.currentSongIndex];
        if (!song) {
          console.warn('🎵 AI DJ: No current song, skipping');
          set({ aiDJIsLoading: false });
          return;
        }
        const resting = stillResting(state.aiDJArtistFatigueCooldowns, startedAt);
        if (resting.size !== state.aiDJArtistFatigueCooldowns.size) set({ aiDJArtistFatigueCooldowns: resting });

        const answer = await askForSongs(way, buildRequest(way, state, settings, song, startedAt));
        if (answer.recommendations.length === 0) {
          console.warn('🎵 AI DJ: No recommendations generated');
          aiDJLog('warn', 'nothing found', { trigger: way, ms: took() });
          return nothingFound(way, song);
        }

        // The queue as it is now: songs may have been skipped, or a list started, while we waited.
        const live = get();
        const { change, added } = addSongs(way, live, answer.recommendations, { now: startedAt, resting: answer.artistFatigueCooldowns });
        const late = whyOff(live) ?? tooLate(way, state, live, song, counts.threshold) ?? (added.length === 0 ? 'queued meanwhile' : null);
        if (late) {
          aiDJLog('info', 'dropped', { trigger: way, reason: late, ahead: songsAhead(live) });
          set({ aiDJIsLoading: false, aiDJError: null });
          // A short one needs songs too, and nobody could ask for them until now.
          again = late === 'new list' && live.playlist.length > 0 && whatIsDue(live, settingsNow(), opts?.minAhead).way === 'refill';
          return;
        }
        const at = change.playlist.indexOf(added[0]);
        if (way === 'drip') console.log(`🎵 AI DJ: Drip recommendation inserted at position ${at} (plays next)`);
        const tired = Object.keys(answer.artistFatigueCooldowns ?? {}).filter((artist) => !resting.has(artist.toLowerCase()));
        if (tired.length > 0) console.log(`⚠️ Artists added to fatigue cooldown: ${tired.join(', ')}`);
        set({ ...change, aiDJIsLoading: false, aiDJError: null });
        aiDJLog('info', 'added', {
          trigger: way,
          count: added.length,
          // Places after the song playing: 1 = plays next.
          at: at - live.currentSongIndex,
          aheadAfter: songsAhead({ ...live, ...change }),
          ids: added.map((x) => x.id).join(','),
          ms: took(),
        });

        if (!answer.skipAutoRefresh) {
          console.log(`✅ AI DJ: Added ${added.length} songs to queue`);
          toast.success(`✨ AI DJ added ${added.length} ${added.length === 1 ? 'song' : 'songs'} to your queue`);
        }
      } catch (error) {
        failed(way, error, { trigger: way, ms: took() });
      } finally {
        if (again) void get().monitorQueueForAIDJ(opts);
        else goOn();
      }
    },

    /**
     * More like this, for the song playing: how you steer the AI DJ. It is a thumbs-up for that song too, and the
     * songs are mixed in with the next few (Settings → AI DJ → More like this) without waiting for the AI DJ's pause.
     */
    nudgeMoreLikeThis: async () => {
      const state = get();
      // (?) Nothing says so, though the queue's button has just said that it is looking.
      if (state.aiDJIsLoading) {
        console.log('🎵 Nudge: Already loading, skipping');
        return;
      }
      const song = state.playlist[state.currentSongIndex];
      if (!song) {
        console.warn('🎵 Nudge: No current song');
        toast.error('No song playing', { description: 'Play a song first to get similar recommendations' });
        return;
      }

      console.log(`🎵 Nudge: Getting more songs like "${song.artist} - ${song.title || song.name}"`);
      set({ aiDJIsLoading: true, aiDJError: null });

      try {
        try {
          await sendFeedback(song, 'thumbs_up', 'nudge');
          console.log('🎵 Nudge: Recorded positive feedback for learning');
        } catch (feedbackError) {
          // Don't fail the nudge if feedback recording fails
          console.warn('🎵 Nudge: Failed to record feedback (non-critical):', feedbackError);
        }

        const settings = settingsNow();
        const { recommendations } = await askForSongs('nudge', buildRequest('nudge', state, settings, song, Date.now()));
        if (recommendations.length === 0) return nothingFound('nudge', song);

        // The queue as it is now: the song may have moved on, or a new list started, meanwhile.
        const live = get();
        const { change, added } = addSongs('nudge', live, recommendations, { now: Date.now(), spread: settings.moreLikeThisSpread });
        if (added.length === 0 || tooLate('nudge', state, live, song)) {
          set({ aiDJIsLoading: false, aiDJError: null });
          toast.info('No songs added', {
            description: added.length === 0 ? 'They are already in your queue' : 'You started something else meanwhile',
          });
          return;
        }
        set({ ...change, aiDJIsLoading: false, aiDJError: null });
        toast.success(`✨ Added ${added.length} similar songs`, {
          description: `Blended into queue based on "${song.artist}"`,
        });
      } catch (error) {
        failed('nudge', error);
      } finally {
        // Still on the last song: the AI DJ looks, which it couldn't meanwhile.
        if (goesOnWithAIDJ(get())) void get().monitorQueueForAIDJ();
        else goOn();
      }
    },

    /** Puts AI DJ songs in between those ahead, at once: one for every few (Settings → AI DJ), each right after the song it was found for. */
    seedQueueWithRecommendations: async () => {
      const state = get();
      if (state.aiDJSeeding) {
        console.log('🌱 Seed Queue: Already loading, skipping');
        return;
      }
      const settings = settingsNow();
      if (!settings.aiDJSeedQueueEnabled) {
        console.log('🌱 Seed Queue: Seeding disabled, skipping');
        return;
      }
      const upcoming = state.playlist.slice(state.currentSongIndex + 1);
      if (upcoming.length < 3) {
        console.log('🌱 Seed Queue: Not enough songs in queue to seed');
        toast.info('Queue too short', { description: 'Add more songs to enable queue seeding' });
        return;
      }

      console.log(`🌱 Seed Queue: Starting to seed ${upcoming.length} upcoming songs`);
      set({ aiDJSeeding: true, aiDJError: null });

      try {
        const seeds = seedSongs(upcoming, settings.aiDJSeedDensity ?? 2, state.aiQueuedSongIds);
        if (seeds.length === 0) {
          console.log('🌱 Seed Queue: No valid seed points found');
          aiDJLog('info', 'seeding skipped', { reason: 'no seed points', ahead: upcoming.length });
          set({ aiDJSeeding: false });
          return;
        }

        console.log(`🌱 Seed Queue: Found ${seeds.length} seed points`);
        const startedAt = Date.now();
        const took = () => Date.now() - startedAt;
        aiDJLog('info', 'seeding', { points: seeds.length, ahead: upcoming.length });

        // All at once. One that fails leaves the others alone.
        const results = await Promise.allSettled(seeds.map(async (seed) => {
          const { recommendations } = await askForSongs('seed', buildRequest('seed', state, settings, seed, startedAt));
          return { seed, song: recommendations?.[0] };
        }));
        const songs: Song[] = [];
        const seedOf = new Map<string, string>();
        for (const r of results) {
          if (r.status === 'rejected') console.warn('🌱 Seed Queue: a recommendation failed:', r.reason);
          else if (r.value.song && !seedOf.has(r.value.song.id)) {
            songs.push(r.value.song);
            seedOf.set(r.value.song.id, r.value.seed.id);
          }
        }
        const failures = results.filter((r) => r.status === 'rejected').length;

        if (songs.length === 0) {
          console.log('🌱 Seed Queue: No recommendations found');
          aiDJLog('info', 'seeded', { added: 0, failed: failures, ms: took() });
          return nothingFound('seed', seeds[0]);
        }

        // The queue as it is now: it may have changed while we waited.
        const live = get();
        const late = tooLate('seed', state, live, seeds[0]);
        if (late) {
          aiDJLog('info', 'seeded', { added: 0, reason: late, ms: took() });
          set({ aiDJSeeding: false });
          return;
        }
        const { change, added } = addSongs('seed', live, songs, { now: Date.now(), seedOf });
        aiDJLog('info', 'seeded', { added: added.length, failed: failures, ms: took() });
        set({ ...change, aiDJSeeding: false, aiDJError: null });

        console.log(`🌱 Seed Queue: Successfully seeded ${added.length} recommendations`);
        if (added.length > 0) toast.success(`🌱 Seeded ${added.length} AI recommendations`, {
          description: 'Recommendations have been scattered throughout your queue',
        });
      } catch (error) {
        failed('seed', error);
      }
    },

    /** Autoplay: more songs on the last one of a list. */
    triggerAutoplayQueueing: async () => {
      const state = get();
      if (!state.autoplayEnabled) {
        console.log('🎶 Autoplay: Disabled, skipping');
        return;
      }
      if (state.autoplayIsLoading) {
        console.log('🎶 Autoplay: Already loading, skipping');
        return;
      }
      if (state.currentSongIndex !== state.playlist.length - 1) {
        console.log('🎶 Autoplay: Not on last song, skipping');
        return;
      }
      if (Date.now() - state.autoplayLastQueueTime < 30_000) {
        console.log('🎶 Autoplay: Cooldown active, skipping');
        return;
      }
      const song = state.playlist[state.currentSongIndex];
      if (!song) {
        console.log('🎶 Autoplay: No current song, skipping');
        return;
      }

      console.log('🎶 Autoplay: Triggering queue refill...');
      set({ autoplayIsLoading: true });

      try {
        const { recommendations } = await askForSongs('autoplay', buildRequest('autoplay', state, settingsNow(), song, Date.now()));
        if (recommendations.length === 0) {
          console.log('🎶 Autoplay: No recommendations available');
          return nothingFound('autoplay', song);
        }
        // (?) Into the queue as it was when it asked: what changed meanwhile is lost.
        const { change, added } = addSongs('autoplay', state, recommendations, { now: Date.now() });
        set({ ...change, autoplayIsLoading: false });
        console.log(`🎶 Autoplay: Added ${added.length} songs to queue`);
        toast.success(`🎶 Autoplay added ${added.length} ${added.length === 1 ? 'song' : 'songs'}`);
      } catch (error) {
        failed('autoplay', error);
      }
    },
  };
}
