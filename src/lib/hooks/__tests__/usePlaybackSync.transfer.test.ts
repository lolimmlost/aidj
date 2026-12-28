// @vitest-environment jsdom
/**
 * #584: a transfer started the song on the new device at 0:00 instead of
 * where the other device was. Covers both sides of the handoff.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../auth/auth-client', () => ({ default: { useSession: () => ({ data: null }) } }));

import { useAudioStore } from '@/lib/stores/audio';
import { registerHandoffSeekApplier, resetHandoffState, type HandoffSeekRequest } from '@/lib/services/playback-handoff';
import type { PlaybackStateResponse, SyncSong } from '@/lib/types/sync';
import { fromSyncSong } from '@/lib/types/sync';
import { __setPlaybackSocketForTests, handleIncomingMessage } from '../usePlaybackSync';

const NOW = Date.parse('2026-12-11T01:29:54.000Z');
const PHONE = 'phone-device';
const DESKTOP = 'desktop-device';

const song: SyncSong = { id: 'song-28', name: 'Song 28', title: 'Song 28', albumId: 'album', duration: 200, track: 1, artist: 'Artist' };

function serverState(over: Partial<PlaybackStateResponse> = {}): PlaybackStateResponse {
  return {
    queue: [song],
    originalQueue: [],
    currentIndex: 0,
    currentPositionMs: 0,
    isPlaying: true,
    volume: 1,
    isShuffled: false,
    activeDevice: { id: PHONE, name: 'iPhone', type: 'mobile' },
    queueUpdatedAt: '2026-12-11T01:29:49.000Z',
    // the desktop's last push: the song change, 5 s before the pull
    positionUpdatedAt: '2026-12-11T01:29:49.000Z',
    playStateUpdatedAt: '2026-12-11T01:29:54.000Z',
    updatedAt: '2026-12-11T01:29:54.000Z',
    ...over,
  };
}

let seeks: HandoffSeekRequest[];

function mockServer(state: PlaybackStateResponse) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => state })));
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  resetHandoffState();
  seeks = [];
  registerHandoffSeekApplier((req) => { seeks.push(req); return true; });
  useAudioStore.setState({
    playlist: [fromSyncSong(song)],
    currentSongIndex: 0,
    currentTime: 0,
    isPlaying: false,
    queueUpdatedAt: '2026-12-11T01:29:49.000Z',
    positionUpdatedAt: '2026-12-11T01:29:49.000Z',
    remoteDevice: { deviceId: DESKTOP, deviceName: 'Desktop', isPlaying: true },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __setPlaybackSocketForTests(null);
});

describe('transfer to this device (#584)', () => {
  it('continues from the stored position plus the time the source kept playing', async () => {
    mockServer(serverState());
    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, PHONE);
    await flush();
    const s = useAudioStore.getState();
    expect(s.isPlaying).toBe(true);
    expect(s.currentTime).toBeCloseTo(5, 1);
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 5 }]);
  });

  it('uses the exact handoff when the source sends it before the state arrives', async () => {
    mockServer(serverState());
    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, PHONE);
    handleIncomingMessage({
      type: 'state',
      payload: {
        deviceId: DESKTOP,
        isPlaying: false,
        queue: [song],
        currentIndex: 0,
        currentPositionMs: 83_400,
        handoff: { songId: 'song-28', positionMs: 83_400, targetDeviceId: PHONE },
      },
    }, PHONE);
    await flush();
    expect(useAudioStore.getState().currentTime).toBeCloseTo(83.4, 1);
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 83.4 }]);
  });

  it('uses the position in the transfer message when the source started the transfer', async () => {
    mockServer(serverState());
    handleIncomingMessage({
      type: 'transfer',
      payload: { targetDeviceId: PHONE, play: true, position: { songId: 'song-28', positionMs: 83_000 } },
    }, PHONE);
    await flush();
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 83 }]);
  });

  it('corrects an estimated start when the late handoff says otherwise', async () => {
    mockServer(serverState());
    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, PHONE);
    await flush();
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 5 }]);
    // The desktop had been seeked to 1:00: its handoff lands after we started
    handleIncomingMessage({
      type: 'state',
      payload: {
        deviceId: DESKTOP,
        isPlaying: false,
        queue: [song],
        currentIndex: 0,
        currentPositionMs: 60_000,
        handoff: { songId: 'song-28', positionMs: 60_000, targetDeviceId: PHONE },
      },
    }, PHONE);
    expect(seeks[1]).toEqual({ songId: 'song-28', shiftSec: -55 });
  });

  it('ignores a handoff meant for another device', async () => {
    mockServer(serverState());
    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, PHONE);
    handleIncomingMessage({
      type: 'state',
      payload: {
        deviceId: DESKTOP,
        isPlaying: false,
        queue: [song],
        currentIndex: 0,
        handoff: { songId: 'song-28', positionMs: 83_400, targetDeviceId: 'tablet' },
      },
    }, PHONE);
    await flush();
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 5 }]);
  });

  it('does not extrapolate when the source was paused', async () => {
    useAudioStore.setState({ remoteDevice: { deviceId: DESKTOP, deviceName: 'Desktop', isPlaying: false } });
    mockServer(serverState({ currentPositionMs: 42_000, positionUpdatedAt: '2026-12-11T01:20:00.000Z' }));
    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, PHONE);
    await flush();
    expect(seeks).toEqual([{ songId: 'song-28', positionSec: 42 }]);
  });
});

describe('transfer away from this device (#584)', () => {
  it('pauses and sends the target its exact position', () => {
    const sent: Array<Record<string, unknown>> = [];
    __setPlaybackSocketForTests({ readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)) } as unknown as WebSocket);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    useAudioStore.setState({ isPlaying: true, currentTime: 83.2, remoteDevice: null, positionUpdatedAt: '2026-12-11T01:29:49.000Z' });

    handleIncomingMessage({ type: 'transfer', payload: { targetDeviceId: PHONE, play: true } }, DESKTOP);

    const s = useAudioStore.getState();
    expect(s.isPlaying).toBe(false);
    expect(s.positionUpdatedAt).toBe(new Date(NOW).toISOString());
    const handoffMsg = sent.find((m) => (m.payload as { handoff?: unknown })?.handoff);
    expect(handoffMsg?.type).toBe('state_update');
    const payload = handoffMsg?.payload as { handoff: unknown; isPlaying: boolean; currentPositionMs: number };
    expect(payload.handoff).toEqual({ songId: 'song-28', positionMs: 83_200, targetDeviceId: PHONE });
    expect(payload.isPlaying).toBe(false);
    expect(payload.currentPositionMs).toBe(83_200);
  });
});
