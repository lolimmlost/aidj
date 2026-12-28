import { createFileRoute, redirect } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, FlaskConical, Loader2, Play, Settings2 } from 'lucide-react';
import { loginRedirect } from '~/lib/auth/login-redirect';
import { PageLayout } from '@/components/ui/page-layout';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DEMO_CRATE, findSongs, getCachedAnalysis, isPhone, listCrates, MAX_STRETCH, syncGridsToServer } from '@/lib/dj-lab/crate';
import { loadSets, replayRecipe, setWhen, syncSets, type SavedSet } from '@/lib/dj-lab/sets';
import { fitOctave, meterName } from '@/lib/dj-lab/analysis';
import type { LabEngine, ReplayEntry } from '@/lib/dj-lab/engine';
import { loadVotes } from '@/lib/dj-lab/votes';
import { labLog, labLogSid, startLabLog } from '@/lib/dj-lab/log';
import { announceTakeOver, clearResumePoint, onTakeOver, resumeSnapshot, subscribeResume, type ResumePoint } from '@/lib/dj-lab/resume';
import { planResume } from '@/lib/dj-lab/resume-plan';
import { watchAppPlayer } from '@/lib/dj-lab/app-player';
import { autoPicker } from '@/lib/dj-lab/pick';
import { useCrate, useHydrated, useLabEngine, useStarredIds } from '@/components/dj-lab/useLab';
import { LabMix } from '@/components/dj-lab/LabMix';
import { LabAB } from '@/components/dj-lab/LabAB';
import { LabVotes } from '@/components/dj-lab/LabVotes';
import { LiveBar } from '@/components/dj-lab/LiveBar';
import { RecentSets } from '@/components/dj-lab/RecentSets';
import { SetReview } from '@/components/dj-lab/SetReview';
import { ResumeBanner } from '@/components/dj-lab/ResumeBanner';
import { TempoWindow } from '@/components/dj-lab/TempoWindow';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useGlassUi } from '@/lib/hooks/useGlassUi';
import { GlassLabOverview } from '@/components/dj-lab/GlassLabOverview';
import { useKnownBook } from '@/components/dj-lab/KnownExits';
import { exitsFrom, savedRecipe, takeOf, takeRecipe } from '@/lib/dj-lab/known-takes';
import { canonicalNavidromeId } from '@/lib/utils/navidrome-id';
import { SetTimeline } from '@/components/dj-lab/SetTimeline';
import { DemoSetCard } from '@/components/dj-lab/DemoSetCard';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { demoLabSet, demoSetEntries } from '@/lib/demo/lab-set';

const stretchPct = (setBpm: number, bpm: number) => {
  const pct = (setBpm / bpm - 1) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
};

export const Route = createFileRoute('/dj/lab')({
  beforeLoad: async ({ context, location }) => {
    if (!context.user) throw loginRedirect(location);
    // admin-only while it's a prototype (#345); the public demo shows it to every guest
    if (context.user.role !== 'admin' && !isDemoMode()) throw redirect({ to: '/dj' });
  },
  component: DJLab,
});

const CRATE_KEY = 'aidj:dj-lab:crate';

let takeOverWatched = false;
/** Another window of the app resumed this set (#439): stop this copy, so it never plays twice. */
function watchTakeOver(engine: LabEngine) {
  if (takeOverWatched) return;
  takeOverWatched = true;
  onTakeOver(labLogSid(), () => {
    if (engine.getSnapshot().status === 'idle') return;
    labLog('set moved to another window');
    engine.stop();
  });
}

function DJLab() {
  // Glass design (phones): GlassLabOverview replaces the slim live bar
  const glass = useGlassUi();
  const { engine, snap } = useLabEngine();
  const [crateId, setCrateId] = useState<string | null>(null);
  const [tab, setTab] = useState('mix');
  // set tempo follows the opener unless you type one
  const [tempoManual, setTempoManual] = useState(false);
  const crates = useQuery({ queryKey: ['dj-lab', 'crates'], queryFn: listCrates, staleTime: 5 * 60_000 });
  const crate = useCrate(crateId);
  const pool = useMemo(
    () => crate.songs.filter((s) => crate.analyses.has(s.id)).map((s) => ({ song: s, analysis: crate.analyses.get(s.id)! })),
    [crate],
  );

  useEffect(() => {
    try {
      // a demo guest starts on the whole demo library
      setCrateId(localStorage.getItem(CRATE_KEY) ?? (isDemoMode() ? DEMO_CRATE : null));
    } catch {
      // no storage: pick again
    }
  }, []);

  useEffect(() => watchAppPlayer(engine), [engine]);
  // copy this device's analyses to the server once (the queue's beat sync and other devices read them)
  useEffect(() => {
    void syncGridsToServer();
  }, []);
  useEffect(() => watchTakeOver(engine), [engine]);
  useEffect(() => engine.loadDefaults(), [engine]);
  useEffect(() => startLabLog(), []);
  // a copy of every saved set on the server, for offline renders (#392)
  useEffect(() => syncSets(), []);

  // auto-lock: a transition you liked first, then the best pick in the tempo window, and so on (autoPick)
  const starred = useStarredIds();
  // Set prep: your known transitions. A pair you picked a take for mixes with that take (any lock: yours,
  // the queue's or auto-lock's; your picker choices still win), and auto-lock goes for your proven exits first.
  const { data: book } = useKnownBook();
  useEffect(() => {
    if (!book?.length) {
      engine.setKnownTakes(null);
      return;
    }
    const analyses = new Map(pool.map((p) => [canonicalNavidromeId(p.song.id), p.analysis]));
    engine.setKnownTakes((fromId, toId) => {
      const from = canonicalNavidromeId(fromId);
      const to = canonicalNavidromeId(toId);
      const take = takeOf(book.find((r) => r.fromSongId === from && r.toSongId === to));
      return take ? takeRecipe(take, analyses.get(to), savedRecipe(loadSets(), from, to, take)) : undefined;
    });
  }, [engine, book, pool]);
  useEffect(() => {
    const proven = (fromId: string) => {
      const ids = new Map(pool.map((p) => [canonicalNavidromeId(p.song.id), p.song.id]));
      return exitsFrom(book ?? [], fromId)
        .filter((r) => r.status === 'proven')
        .map((r) => ids.get(r.toSongId))
        .filter((id): id is string => !!id);
    };
    // the picker reads the engine's state at each pick, not this render's copy of it (see autoPicker, #390)
    engine.setPicker(autoPicker(engine.getSnapshot, pool, starred, proven));
    // the set may start before the crate is analysed: pick as soon as there's something to pick
    engine.maybeAutoLock();
  }, [engine, pool, starred, book, snap.setBpm, snap.mode, snap.autoLock, snap.status, snap.now, snap.next, snap.defaults.tempoDown, snap.defaults.tempoUp]);

  const chooseCrate = (id: string) => {
    setCrateId(id);
    try {
      localStorage.setItem(CRATE_KEY, id);
    } catch {
      // ignore
    }
  };

  const live = snap.status !== 'idle';

  // When a set stops, offer to review its transitions (Proven / Needs work, or swipe away).
  const [reviewSet, setReviewSet] = useState<SavedSet | null>(null);
  const wasLiveRef = useRef(false);
  useEffect(() => {
    const isLive = snap.status === 'playing' || snap.status === 'paused';
    if (wasLiveRef.current && snap.status === 'idle') {
      const last = loadSets()[0];
      const n = last ? last.tracks.filter((t, i) => i > 0 && t.kind).length : 0;
      if (last && n > 0) {
        toast(`Set saved · ${n} transition${n === 1 ? '' : 's'}`, {
          description: 'Mark the good ones proven while they’re fresh',
          duration: 15_000,
          action: { label: 'Review', onClick: () => setReviewSet(last) },
        });
      }
    }
    wasLiveRef.current = isLive;
  }, [snap.status]);
  const hydrated = useHydrated();
  const phone = hydrated && isPhone();
  // mid-set the setup folds into one line
  const [setupOpen, setSetupOpen] = useState(false);
  const showSetup = !live || setupOpen;
  const crateName = crates.data?.find((c) => c.id === crateId)?.name;
  const scanText = crate.loading
    ? 'Loading crate…'
    : crate.error
      ? `Crate failed: ${crate.error}`
      : crate.songs.length
        ? `${crate.done}/${crate.songs.length} analysed${crate.failed ? `, ${crate.failed} failed` : ''}${crate.waiting ? `, ${crate.waiting} wait for the set to end` : ''}${crate.tooLong ? `, ${crate.tooLong} too long to mix` : ''}${crate.scanning && !crate.waiting ? '…' : ''}`
        : '';
  const openers = useMemo(
    () =>
      tempoManual
        ? pool
            // a set tempo near half or double a track's still lets it open, counted at that octave
            .map((p) => ({ ...p, analysis: fitOctave(p.analysis, snap.setBpm) }))
            .filter((p) => Math.abs(snap.setBpm / p.analysis.bpm - 1) <= MAX_STRETCH)
            .sort((x, y) => Math.abs(snap.setBpm / x.analysis.bpm - 1) - Math.abs(snap.setBpm / y.analysis.bpm - 1))
        : [...pool].sort((x, y) => x.analysis.bpm - y.analysis.bpm),
    [pool, snap.setBpm, tempoManual],
  );
  // a long crate gets a filter
  const [query, setQuery] = useState('');
  const shownOpeners = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? openers.filter((p) => `${p.song.title} ${p.song.artist}`.toLowerCase().includes(q)) : openers;
  }, [openers, query]);
  const startSet = (p: (typeof pool)[number]) => {
    // Auto: the set runs at the opener's own tempo, so it plays unstretched
    if (!tempoManual) engine.setSetBpm(Math.round(p.analysis.bpm * 10) / 10);
    clearResumePoint();
    void engine.start(p.song);
  };
  // a saved set played again: same songs, order, tempo and mode; auto-lock follows it. `from` starts it at
  // that song (Continue / Start here, #569), at `fromBar` when given (where it was mixed in last time).
  const [replaying, setReplaying] = useState<string | null>(null);
  const replaySet = async (set: SavedSet, from = 0, fromBar?: number) => {
    // inside the tap: iOS only lets a tap start the audio
    engine.unlockAudio();
    setReplaying(set.id);
    try {
      const tracks = set.tracks.slice(from);
      const songs = await findSongs(tracks, crate.songs);
      const entries: ReplayEntry[] = [];
      tracks.forEach((t, i) => {
        const song = songs[i];
        if (song && !entries.some((e) => e.song.id === song.id)) entries.push({ song, recipe: replayRecipe(t) });
      });
      if (!entries.length) {
        toast.error("None of that set's songs are in the library any more");
        return;
      }
      const lost = tracks.length - entries.length;
      if (lost) toast.warning(`${lost} of ${tracks.length} songs weren't found: the replay skips them`);
      engine.setMode(set.mode);
      engine.setSetBpm(set.setBpm);
      setTempoManual(true);
      if (!snap.autoLock) engine.setAutoLock(true);
      const [first, ...rest] = entries;
      clearResumePoint();
      // the opener of a continued set starts where it came in, if it's still the song that was there
      const bar = from > 0 && first.song.id === tracks[0].id ? fromBar : undefined;
      if (from > 0) labLog('continue set', { set: set.id, from: from + 1, of: set.tracks.length, song: `${first.song.artist} – ${first.song.title}`, fromBar: bar });
      void engine.start(first.song, bar, { name: setWhen(set.startedAt), entries: rest, of: set.id });
    } catch (e) {
      toast.error(`Couldn't replay: ${(e as Error).message}`);
    } finally {
      setReplaying(null);
    }
  };
  // the demo's ready-made set: plays on its own and goes round (VITE_DEMO_MODE)
  const playDemoSet = () => {
    // inside the tap: iOS only lets a tap start the audio
    engine.unlockAudio();
    const [first, ...rest] = demoSetEntries();
    if (!first) return;
    engine.setMode(demoLabSet.mode);
    engine.setSetBpm(demoLabSet.setBpm);
    setTempoManual(true);
    if (!snap.autoLock) engine.setAutoLock(true);
    clearResumePoint();
    labLog('demo set', { songs: rest.length + 1 });
    void engine.start(first.song, undefined, { name: demoLabSet.name, entries: rest, loop: true });
  };
  // the page went away mid-set, or the set is open in another window (#439): offer to pick it back up
  const resumePoint = useSyncExternalStore(subscribeResume, resumeSnapshot, () => null);
  const [resuming, setResuming] = useState(false);
  const resumeSet = async (point: ResumePoint) => {
    // inside the tap: iOS only lets a tap start the audio
    engine.unlockAudio();
    setResuming(true);
    try {
      const plan = await planResume(point, crate.songs, { findSongs, getCachedAnalysis, loadSets, setWhen });
      if (!plan) {
        toast.error("Couldn't find the song that was playing");
        return;
      }
      // the other window stops its copy first, so the set never plays twice
      announceTakeOver(labLogSid());
      labLog('resume set', { reason: point.reason, song: point.song, pos: point.pos, fromBar: plan.fromBar, next: plan.entries[0] && `${plan.entries[0].song.artist} – ${plan.entries[0].song.title}` });
      if (plan.mode) engine.setMode(plan.mode);
      if (plan.setBpm) {
        engine.setSetBpm(plan.setBpm);
        setTempoManual(true);
      }
      if (plan.entries.length && !snap.autoLock) engine.setAutoLock(true);
      clearResumePoint();
      void engine.start(plan.song, plan.fromBar, plan.entries.length ? { name: plan.name, entries: plan.entries } : undefined);
    } catch (e) {
      toast.error(`Couldn't resume: ${(e as Error).message}`);
    } finally {
      setResuming(false);
    }
  };
  // localStorage only after hydration: the server render has no votes
  const voteCount = useMemo(() => (hydrated ? loadVotes().length : 0), [hydrated, tab]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <PageLayout
      title="Transition Lab"
      icon={<FlaskConical className="h-5 w-5" />}
      compact
      backLink="/dj"
      backLabel="DJ Tools"
    >
      <div className="mx-auto max-w-3xl space-y-3">
        {!live && resumePoint && (
          <ResumeBanner point={resumePoint} busy={resuming} onResume={() => void resumeSet(resumePoint)} onDismiss={clearResumePoint} />
        )}
        {live && snap.now && (glass ? (
          <>
            {/* Glass UI (phones): canvas draft AD; desktop keeps the slim live bar */}
            <div className="md:hidden">
              <GlassLabOverview
                engine={engine}
                snap={snap}
                pool={pool}
                crateName={crateName}
                afterDeck={<SetTimeline engine={engine} snap={snap} className="glass-surface rounded-[20px] p-3" />}
              />
            </div>
            <div className="hidden md:contents">
              <LiveBar engine={engine} snap={snap} />
            </div>
          </>
        ) : (
          <LiveBar engine={engine} snap={snap} />
        ))}
        {live && snap.now && (
          // the glass overview (phones) shows it under the playing deck instead
          <Card className={cn('p-3', glass && 'max-md:hidden')}>
            <SetTimeline engine={engine} snap={snap} />
          </Card>
        )}
        {!live && isDemoMode() && demoLabSet.tracks.length > 0 && <DemoSetCard set={demoLabSet} onPlay={playDemoSet} />}
        <Card className="space-y-2 p-2.5">
          {live && (
            <button
              type="button"
              onClick={() => setSetupOpen(!setupOpen)}
              aria-expanded={showSetup}
              className="flex w-full items-center gap-2 text-left text-xs text-muted-foreground"
            >
              <span className="min-w-0 flex-1 truncate tabular-nums">
                <span className="font-medium text-foreground">{crateName ?? 'Crate'}</span> · {snap.setBpm} BPM ·{' '}
                {snap.mode === 'dropchain' ? 'drop-chain' : 'classic'} · −{snap.defaults.tempoDown}…+{snap.defaults.tempoUp} %
                {snap.autoLock ? ' · auto-lock' : ''}
                {crate.scanning ? ` · ${scanText}` : ''}
              </span>
              <Settings2 className="size-3.5 shrink-0" />
              <ChevronDown className={cn('size-4 shrink-0 transition-transform', showSetup && 'rotate-180')} />
            </button>
          )}
          {showSetup && (
            <>
              <div className="flex items-center gap-2">
                <Select value={crateId ?? undefined} onValueChange={chooseCrate}>
                  <SelectTrigger
                    size="sm"
                    aria-label="Crate"
                    className="min-w-0 flex-1 *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate"
                  >
                    <SelectValue placeholder={crates.isLoading ? 'Loading playlists…' : 'Pick a crate (playlist)'} />
                  </SelectTrigger>
                  <SelectContent>
                    {crates.data?.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                        {c.songCount ? ` · ${c.songCount}` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  type="number"
                  inputMode="decimal"
                  min={70}
                  max={190}
                  step={1}
                  value={live || tempoManual ? snap.setBpm : ''}
                  placeholder="Auto"
                  disabled={live}
                  aria-label="Set tempo (BPM)"
                  title="Set tempo: blank = the opener's own tempo"
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setTempoManual(true);
                    if (v >= 70 && v <= 190) engine.setSetBpm(v);
                  }}
                  className="h-8 w-20"
                />
                <span className="text-xs text-muted-foreground">
                  {tempoManual && !live ? (
                    <button type="button" className="text-primary" onClick={() => setTempoManual(false)}>
                      auto
                    </button>
                  ) : (
                    'BPM'
                  )}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
                <div className="flex rounded-md border p-0.5" role="group" aria-label="Recipe">
                  {(['dropchain', 'classic'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => engine.setMode(m)}
                      aria-pressed={snap.mode === m}
                      className={cn('rounded px-2 py-0.5 text-[11px] font-medium', snap.mode === m ? 'bg-primary text-primary-foreground' : 'text-muted-foreground')}
                    >
                      {m === 'dropchain' ? 'Drop-chain' : 'Classic'}
                    </button>
                  ))}
                </div>
                <label className="flex items-center gap-1.5" title="Lock the best next song automatically">
                  <Switch checked={snap.autoLock} onCheckedChange={(v) => engine.setAutoLock(v)} />
                  Auto-lock
                </label>
                <label className="flex items-center gap-1.5" title="The first song runs to its end before the first transition">
                  <Switch checked={snap.defaults.openerPlaysOut} onCheckedChange={(v) => engine.setDefaults({ openerPlaysOut: v })} />
                  Opener plays out
                </label>
                <label className="flex items-center gap-1.5" title="Short builds (8 bars at most) and a 2-bar cut before each drop. Off: 16-bar swaps and a 4-bar cut">
                  <Switch checked={snap.defaults.hard} onCheckedChange={(v) => engine.setDefaults({ hard: v })} />
                  Hard
                </label>
                <label className="flex items-center gap-1.5" title="Next songs come in on their first drop instead of their main drop">
                  <Switch checked={snap.defaults.preferFirstDrop} onCheckedChange={(v) => engine.setDefaults({ preferFirstDrop: v })} />
                  1st drops
                </label>
                {phone && (
                  <label className="flex items-center gap-1.5" title="Hold the tracks in mono: half the memory, so long sets don't get the page closed. Applies from the next track.">
                    <Switch checked={snap.defaults.phoneMono} onCheckedChange={(v) => engine.setDefaults({ phoneMono: v })} />
                    Mono (saves memory)
                  </label>
                )}
                {scanText && <span className="ml-auto tabular-nums">{scanText}</span>}
              </div>
              {crate.scanning && crate.songs.length > 0 && (
                <div className="h-1 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={crate.done} aria-valuemax={crate.songs.length} aria-label="Crate analysis">
                  <div className="h-full rounded-full bg-primary/70 transition-[width]" style={{ width: `${((crate.done + crate.failed) / crate.songs.length) * 100}%` }} />
                </div>
              )}
              <TempoWindow
                down={snap.defaults.tempoDown}
                up={snap.defaults.tempoUp}
                playing={snap.now ? snap.now.analysis.bpm * snap.now.rate : snap.setBpm}
                onChange={(down, up) => engine.setDefaults({ tempoDown: down, tempoUp: up })}
              />
            </>
          )}
          {snap.message && <p className="text-xs text-muted-foreground">{snap.message}</p>}
        </Card>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="w-full">
            <TabsTrigger value="mix" className="flex-1">
              Mix
            </TabsTrigger>
            <TabsTrigger value="ab" className="flex-1">
              A/B
            </TabsTrigger>
            <TabsTrigger value="votes" className="flex-1">
              Votes{voteCount ? ` (${voteCount})` : ''}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="mix" className="mt-3">
            {live && snap.now ? (
              <LabMix engine={engine} snap={snap} pool={pool} />
            ) : snap.status === 'loading' ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" /> {snap.message ?? 'Loading…'}
              </p>
            ) : (
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold">
                    Pick the opener{openers.length ? <span className="font-normal text-muted-foreground"> · {openers.length}, slowest first</span> : null}
                  </h3>
                </div>
                {crate.scanning && phone && (
                  <p className="text-[11px] text-muted-foreground">On a phone the scan pauses while a set plays: let it finish for the most picks.</p>
                )}
                {openers.length > 12 && (
                  <Input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter by title or artist"
                    aria-label="Filter openers"
                    className="h-8"
                  />
                )}
                {!crateId && <p className="text-sm text-muted-foreground">Pick a crate first. Its tracks get analysed in the background (once, then cached).</p>}
                {crateId && !openers.length && !crate.loading && (
                  <p className="text-sm text-muted-foreground">
                    {tempoManual ? `No analysed track within ±8 % of ${snap.setBpm} BPM yet.` : 'No analysed tracks yet.'}
                  </p>
                )}
                {!tempoManual && openers.length > 0 && (
                  <p className="text-xs text-muted-foreground">The set runs at the opener's tempo. Type a set tempo to stretch everything to it.</p>
                )}
                {shownOpeners.length > 0 && (
                  <ul className="divide-y overflow-hidden rounded-lg border">
                    {shownOpeners.slice(0, 200).map((p) => (
                      <li key={p.song.id}>
                        <button
                          type="button"
                          onClick={() => startSet(p)}
                          className="group flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors hover:bg-muted/50 active:bg-muted"
                          aria-label={`Start a set with ${p.song.title}`}
                        >
                          <span className="grid size-7 shrink-0 place-items-center rounded-full border text-muted-foreground transition-colors group-hover:border-primary group-hover:bg-primary group-hover:text-primary-foreground">
                            <Play className="size-3" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{p.song.title}</span>
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {p.song.artist} · {p.analysis.drops.length} {p.analysis.drops.length === 1 ? 'drop' : 'drops'}
                              {tempoManual ? ` · plays at ${snap.setBpm} (${stretchPct(snap.setBpm, p.analysis.bpm)}${p.analysis.meter ? `, ${meterName(p.analysis)}` : ''})` : ''}
                            </span>
                          </span>
                          <span className="shrink-0 rounded bg-muted px-1.5 text-[11px] leading-5 tabular-nums text-muted-foreground">{(p.analysis.bpm / (p.analysis.meter ?? 1)).toFixed(1)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {query && !shownOpeners.length && <p className="text-xs text-muted-foreground">Nothing matches “{query}”.</p>}
                <RecentSets onReplay={(set, from, fromBar) => void replaySet(set, from, fromBar)} replaying={replaying} />
              </section>
            )}
          </TabsContent>

          <TabsContent value="ab" className="mt-3">
            <LabAB engine={engine} snap={snap} pool={pool} />
          </TabsContent>

          <TabsContent value="votes" className="mt-3">
            <LabVotes />
          </TabsContent>
        </Tabs>
      </div>
      <SetReview set={reviewSet} onClose={() => setReviewSet(null)} />
    </PageLayout>
  );
}
