/**
 * Last.fm (F60): the web auth flow and the two scrobbling calls, signed with the app's API secret,
 * which never leaves the hub. https://www.last.fm/api/webauth and /api/scrobbling.
 */
import { createHash } from 'node:crypto';

import type { ScrobbleSong } from '@renaissance/core/scrobble';

import type { Fetch } from '../http.js';
import { ScrobbleSendError } from './errors.js';

/**
 * `api_sig`: every parameter but `format` and `callback`, sorted by name, each name followed by its
 * value, then the secret, MD5 of the UTF-8 bytes, hex.
 */
export function lastfmSignature(params: Record<string, string>, secret: string): string {
  const text = Object.keys(params)
    .filter((k) => k !== 'format' && k !== 'callback')
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join('');
  return createHash('md5')
    .update(text + secret, 'utf8')
    .digest('hex');
}

/** Last.fm's error codes, mapped to what the queue does with them. */
export function lastfmErrorKind(code: number): ScrobbleSendError['code'] {
  switch (code) {
    case 9: // invalid session key
    case 4: // authentication failed
    case 14: // token not authorised
    case 15: // token expired
      return 'reconnect';
    case 10: // invalid API key
    case 26: // API key suspended
    case 13: // invalid method signature: a wrong LASTFM_API_SECRET
      return 'hub_config';
    case 11: // service offline
    case 16: // temporarily unavailable
      return 'unreachable';
    case 29:
      return 'rate_limited';
    case 6: // invalid parameters
    case 7: // invalid resource
      return 'rejected';
    default:
      return 'failed';
  }
}

export interface LastfmClient {
  /** The Last.fm page the browser goes to; Last.fm sends it back to `callback` with `token`. */
  authUrl(callback: string): string;
  /** Trades the token for a session key that does not expire, and the account name. */
  getSession(token: string): Promise<{ key: string; name: string }>;
  updateNowPlaying(sessionKey: string, song: ScrobbleSong): Promise<void>;
  /** `ignored` when Last.fm took the call but did not count the song (too old, filtered). */
  scrobble(
    sessionKey: string,
    song: ScrobbleSong,
    timestamp: number,
  ): Promise<'accepted' | 'ignored'>;
}

export function lastfmClient(options: {
  apiKey: string;
  apiSecret: string;
  apiUrl: string;
  authUrl: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): LastfmClient {
  const doFetch = options.fetch ?? fetch;

  async function call<T>(params: Record<string, string>): Promise<T> {
    const all: Record<string, string> = { ...params, api_key: options.apiKey };
    all.api_sig = lastfmSignature(all, options.apiSecret);
    all.format = 'json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    let res: Response;
    let text: string;
    // The timer covers the body too: a service that sends headers and stalls must not hold the queue.
    try {
      res = await doFetch(options.apiUrl, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(all).toString(),
        signal: controller.signal,
      });
      text = await res.text();
    } catch {
      throw new ScrobbleSendError('lastfm', 'unreachable', 'Last.fm did not answer');
    } finally {
      clearTimeout(timer);
    }
    let body: { error?: number; message?: string } & Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      /* not JSON: judged by the status below */
    }
    if (typeof body.error === 'number') {
      throw new ScrobbleSendError(
        'lastfm',
        lastfmErrorKind(body.error),
        `Last.fm error ${body.error}`,
      );
    }
    if (!res.ok) {
      throw new ScrobbleSendError(
        'lastfm',
        res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'unreachable' : 'failed',
        `Last.fm answered ${res.status}`,
      );
    }
    return body as T;
  }

  const songParams = (song: ScrobbleSong, suffix = ''): Record<string, string> => {
    const p: Record<string, string> = {
      [`artist${suffix}`]: song.artist,
      [`track${suffix}`]: song.title,
      [`duration${suffix}`]: String(Math.round(song.duration)),
    };
    if (song.album) p[`album${suffix}`] = song.album;
    if (song.albumArtist) p[`albumArtist${suffix}`] = song.albumArtist;
    if (song.trackNumber) p[`trackNumber${suffix}`] = String(song.trackNumber);
    return p;
  };

  return {
    authUrl(callback) {
      const url = new URL(options.authUrl);
      url.searchParams.set('api_key', options.apiKey);
      url.searchParams.set('cb', callback);
      return url.toString();
    },
    async getSession(token) {
      const body = await call<{ session?: { key?: string; name?: string } }>({
        method: 'auth.getSession',
        token,
      });
      const key = body.session?.key;
      const name = body.session?.name;
      if (!key || !name) throw new ScrobbleSendError('lastfm', 'failed', 'Last.fm sent no session');
      return { key, name };
    },
    async updateNowPlaying(sessionKey, song) {
      await call({ method: 'track.updateNowPlaying', sk: sessionKey, ...songParams(song) });
    },
    async scrobble(sessionKey, song, timestamp) {
      const body = await call<{
        scrobbles?: { '@attr'?: { accepted?: number | string; ignored?: number | string } };
      }>({
        method: 'track.scrobble',
        sk: sessionKey,
        ...songParams(song, '[0]'),
        'timestamp[0]': String(timestamp),
      });
      const ignored = Number(body.scrobbles?.['@attr']?.ignored ?? 0);
      return ignored > 0 ? 'ignored' : 'accepted';
    },
  };
}
