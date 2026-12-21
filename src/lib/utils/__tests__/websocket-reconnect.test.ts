import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReconnectingWebSocket, WS_UNAUTHORIZED } from '../websocket';

/** A socket that opens on the next tick and then does whatever the test tells the server to do. */
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static made: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e?: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.made.push(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send() {}
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe('createReconnectingWebSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.made = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stops when the server says the user is not signed in', async () => {
    createReconnectingWebSocket('ws://x/ws/playback');
    await vi.advanceTimersByTimeAsync(1);
    FakeSocket.made[0].close(WS_UNAUTHORIZED);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(FakeSocket.made).toHaveLength(1);
  });

  it('backs off when every connection is closed as soon as it opens', async () => {
    createReconnectingWebSocket('ws://x/ws/playback', { maxRetries: 10 });
    // the server accepts and closes at once, every time (the 2 s loop of 2026-12-10)
    for (let t = 0; t < 2 * 60; t++) {
      for (const s of FakeSocket.made) if (s.readyState === 1) s.close(1006);
      await vi.advanceTimersByTimeAsync(1000);
    }
    // backoff 1, 2, 4, 8, 16, 30 s…: a handful in two minutes, not ~60
    expect(FakeSocket.made.length).toBeLessThanOrEqual(8);
  });

  it('starts the backoff over after a connection that stayed up', async () => {
    createReconnectingWebSocket('ws://x/ws/playback');
    await vi.advanceTimersByTimeAsync(1);
    FakeSocket.made[0].close(1006);
    await vi.advanceTimersByTimeAsync(2100); // first retry after 1–2 s
    expect(FakeSocket.made).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(6000); // stays open past the 5 s mark
    FakeSocket.made[1].close(1006);
    await vi.advanceTimersByTimeAsync(2100);
    expect(FakeSocket.made).toHaveLength(3);
  });

  it('reconnects a socket that says it is open but has gone silent (iOS kills it while suspended)', async () => {
    createReconnectingWebSocket('ws://x/ws/playback', { staleMs: 75_000 });
    await vi.advanceTimersByTimeAsync(1);
    const first = FakeSocket.made[0];
    // still "open", answering heartbeats for a minute, then nothing (the app was suspended)
    for (let t = 0; t < 2; t++) { await vi.advanceTimersByTimeAsync(30_000); first.onmessage?.({ data: '{}' }); }
    expect(FakeSocket.made).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(FakeSocket.made).toHaveLength(2);
    expect(first.readyState).toBe(3); // the dead one is closed, without a second reconnect from it
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.made).toHaveLength(2);
  });

  it('revive() reconnects at once when silent or given up, and leaves a healthy socket alone', async () => {
    const ws = createReconnectingWebSocket('ws://x/ws/playback', { staleMs: 75_000 });
    await vi.advanceTimersByTimeAsync(1);
    ws.revive();
    expect(FakeSocket.made).toHaveLength(1); // healthy: nothing to do
    // suspended: timers didn't run, the clock moved on
    vi.setSystemTime(Date.now() + 5 * 60_000);
    ws.revive();
    expect(FakeSocket.made).toHaveLength(2);
  });
});
