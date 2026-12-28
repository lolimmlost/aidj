import { createFileRoute } from "@tanstack/react-router";
import { getConfig } from '@/lib/config/config';
import { getAuthToken, subsonicToken, subsonicSalt } from '@/lib/services/navidrome';
import { requireSession } from '@/lib/utils/api-response';
import { createHash } from 'crypto';
import { canonicalNavidromeId } from '@/lib/utils/navidrome-id';
import * as Sentry from '@sentry/tanstackstart-react';

/**
 * The iOS native player (AVPlayer, user agent AppleCoreMedia) makes its own
 * byte-range requests, unlike WebKit's <audio>. Log each one to Sentry Logs
 * (never the upstream URL: it carries the Subsonic token) so stream-level
 * failures like -11821 "Cannot Decode" can be matched to what was served.
 */
function logNativeStream(request: Request, songId: string, details: Record<string, string | number | boolean | null>) {
  if (!/AppleCoreMedia/i.test(request.headers.get('user-agent') ?? '')) return;
  try {
    Sentry.logger.info('[STREAM] native request', {
      audio_engine: 'native',
      songId,
      range: request.headers.get('range') ?? 'none',
      ...details,
    });
  } catch { /* logging must never break streaming */ }
}

export const Route = createFileRoute("/api/navidrome/stream/$id")({
  server: {
    handlers: {
  async GET({ request, params }) {
    const session = await requireSession(request);
    if (session instanceof Response) return session;

    console.log('Stream route hit:', request.url);
    
    const config = getConfig();
    if (!config.navidromeUrl) {
      console.error('Navidrome URL not configured');
      return new Response('Navidrome not configured', { status: 500 });
    }

    await getAuthToken();

    if (!subsonicToken || !subsonicSalt) {
      console.error('Subsonic authentication missing');
      return new Response('Not authenticated', { status: 401 });
    }

    // an id cached before Navidrome 0.64 re-encoded it streams too
    const songId = canonicalNavidromeId(params.id);
    
    console.log('Song ID from params:', songId);
    
    if (!songId || songId.length < 10) {
      console.error('Invalid song ID:', songId);
      return new Response('Invalid song ID', { status: 400 });
    }

    // Build Subsonic stream URL
    // Do NOT force format=mp3 or maxBitRate — transcoding produces chunked
    // transfer with no Content-Length, so the browser reports duration=Infinity
    // and the 'ended' event never fires (causing the song to loop).
    // Serving the original file preserves Content-Length and correct duration.
    // TODO: Reimplement quality selection and transcoding. Needs a solution that
    // preserves Content-Length (e.g. pre-transcode, or parse duration from the
    // stream headers/metadata so the player can handle chunked transfers).
    const streamUrl = new URL(`${config.navidromeUrl}/rest/stream`);
    streamUrl.searchParams.set('id', songId);
    streamUrl.searchParams.set('client', 'MusicApp');
    streamUrl.searchParams.set('version', '1.16.0');
    streamUrl.searchParams.set('c', 'MusicApp');
    streamUrl.searchParams.set('f', 'raw');

    // Subsonic authentication parameters
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const salt = subsonicSalt;
    const tokenHash = createHash('md5')
      .update(`${subsonicToken}${timestamp}${salt}`)
      .digest('hex');
    
    streamUrl.searchParams.set('u', config.navidromeUsername || 'admin');
    streamUrl.searchParams.set('t', subsonicToken);
    streamUrl.searchParams.set('s', salt);
    streamUrl.searchParams.set('ts', timestamp);
    streamUrl.searchParams.set('token', tokenHash);
    streamUrl.searchParams.set('v', '1.16.0');

    // Copy additional query params from request
    const requestUrl = new URL(request.url);
    for (const [key, value] of requestUrl.searchParams) {
      if (!streamUrl.searchParams.has(key)) {
        streamUrl.searchParams.set(key, value);
      }
    }

    console.log('Built stream URL with song ID:', songId);

    // Prepare headers for Navidrome
    const headers = new Headers();
    const range = request.headers.get('range');
    if (range) {
      headers.set('Range', range);
      console.log('Forwarding range request:', range);
    }
    
    headers.set('User-Agent', 'MusicApp/1.0');
    headers.set('Accept', '*/*');

    try {
      // Pipe the client's AbortSignal to the upstream fetch so that when the
      // browser cancels a stream (e.g. inactive deck src cleared on crossfade
      // abort, or song skip) the connection to Navidrome is released instead
      // of sitting open until the file finishes. After many songs these
      // orphaned connections exhaust Navidrome's pool and new streams stop
      // reaching readyState >= 3 within the 5s canplaythrough window.
      const response = await fetch(streamUrl.toString(), {
        method: 'GET',
        headers,
        signal: request.signal,
      });

      console.log('Navidrome response:', response.status, response.statusText);
      console.log('Content-Type:', response.headers.get('content-type'));
      console.log('Content-Length:', response.headers.get('content-length') || 'unknown');

      const contentType = response.headers.get('content-type') || '';
      logNativeStream(request, songId, {
        upstreamStatus: response.status,
        contentType: contentType || 'none',
        contentLength: response.headers.get('content-length') ?? 'none',
        contentRange: response.headers.get('content-range') ?? 'none',
        acceptRanges: response.headers.get('accept-ranges') ?? 'none',
        transferEncoding: response.headers.get('transfer-encoding') ?? 'none',
      });

      if (!response.ok || contentType.includes('xml') || contentType.includes('html')) {
        let errorText = '(no body)';
        try {
          errorText = await response.text();
        } catch {
          // Ignore text extraction error for binary responses
        }
        console.error('Navidrome stream failed:', response.status, contentType, errorText);
        // Subsonic errors come as <error code="70" message="..."/>; never log the URL.
        const subsonicError = /<error[^>]*code="(\d+)"[^>]*message="([^"]*)"/.exec(errorText);
        logNativeStream(request, songId, {
          failed: true,
          subsonicCode: subsonicError ? Number(subsonicError[1]) : null,
          subsonicMessage: subsonicError ? subsonicError[2].slice(0, 160) : errorText.slice(0, 160),
        });
        return new Response(`Stream failed: ${response.status} - ${errorText}`, {
          status: response.ok ? 502 : response.status,
          headers: { 'Content-Type': 'text/plain' }
        });
      }

      const clonedHeaders = new Headers(response.headers);

      // Essential CORS headers for browser audio playback
      clonedHeaders.set('Access-Control-Allow-Origin', '*');
      clonedHeaders.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
      clonedHeaders.set('Access-Control-Allow-Headers', 'Range, *');
      clonedHeaders.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');

      // Streaming headers
      clonedHeaders.set('Cache-Control', 'no-cache');
      clonedHeaders.set('Accept-Ranges', 'bytes');

      // Ensure proper content type for audio
      clonedHeaders.set('Content-Type', contentType || 'audio/mpeg');

      console.log('Proxying audio stream, content-type:', contentType);

      return new Response(response.body, {
        status: response.status,
        headers: clonedHeaders,
      });
      
    } catch (error) {
      // Client-cancelled requests are expected (crossfade abort, skip) — don't
      // pollute logs or treat them as server errors.
      if (error instanceof Error && error.name === 'AbortError') {
        return new Response(null, { status: 499 });
      }
      logNativeStream(request, songId, { proxyError: String(error).slice(0, 200) });
      console.error('Proxy fetch error:', error);
      return new Response(`Proxy error: ${String(error)}`, { status: 500 });
    }
  },

  OPTIONS() {
    const headers = new Headers();
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    headers.set('Access-Control-Max-Age', '86400');
    
    return new Response(null, { status: 204, headers });
  },
    },
  },
});