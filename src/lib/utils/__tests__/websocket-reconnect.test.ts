import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReconnectingWebSocket, WS_UNAUTHORIZED } from '../websocket';

/** A socket that opens on the next tick and then does whatever the test tells the server to do. */
class FakeSocket {
  static OPEN = 1;
  static made: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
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
});
