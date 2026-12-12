/**
 * ListenBrainz (F60): the person's user token, checked once, then `submit-listens` for "playing
 * now" and single listens. https://listenbrainz.readthedocs.io/en/latest/users/api/core.html
 */
import type { ScrobbleSong } from '@renaissance/core/scrobble';

import type { Fetch } from '../http.js';
import { version } from '../version.js';
import { ScrobbleSendError } from './errors.js';

export interface ListenBrainzClient {
  /** The account name for a token, or null when ListenBrainz says the token is not valid. */
  validate(token: string): Promise<string | null>;
  playingNow(token: string, song: ScrobbleSong): Promise<void>;
  listen(token: string, song: ScrobbleSong, listenedAt: number): Promise<void>;
}

export function listenBrainzClient(options: {
  url: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): ListenBrainzClient {
  const doFetch = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');

  async function call<T>(
    path: string,
    token: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<{ status: number; body: T | undefined }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    let res: Response;
    let text: string;
    // The timer covers the body too: a service that sends headers and stalls must not hold the queue.
    try {
      res = await doFetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          accept: 'application/json',
          authorization: `Token ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      text = await res.text();
    } catch {
      throw new ScrobbleSendError('listenbrainz', 'unreachable', 'ListenBrainz did not answer');
    } finally {
      clearTimeout(timer);
    }
    let parsed: T | undefined;
    try {
      parsed = JSON.parse(text) as T;
    } catch {
      parsed = undefined;
    }
    if (!res.ok && !okStatuses.includes(res.status)) {
      const code =
        res.status === 401 || res.status === 403
          ? 'reconnect'
          : res.status === 429
            ? 'rate_limited'
            : res.status >= 500
              ? 'unreachable'
              : res.status === 400
                ? 'rejected'
                : 'failed';
      throw new ScrobbleSendError('listenbrainz', code, `ListenBrainz answered ${res.status}`);
    }
    return { status: res.status, body: parsed };
  }

  const metadata = (song: ScrobbleSong) => ({
    artist_name: song.artist,
    track_name: song.title,
    ...(song.album ? { release_name: song.album } : {}),
    additional_info: {
      duration_ms: Math.round(song.duration * 1000),
      ...(song.trackNumber ? { tracknumber: song.trackNumber } : {}),
      ...(song.albumArtist ? { release_artist_name: song.albumArtist } : {}),
      submission_client: 'Renaissance',
      submission_client_version: version,
      media_player: 'Renaissance',
    },
  });

  return {
    async validate(token) {
      const res = await call<{ valid?: boolean; user_name?: string }>(
        '/1/validate-token',
        token,
        undefined,
        [400, 401],
      );
      return res.status === 200 && res.body?.valid === true && res.body.user_name
        ? res.body.user_name
        : null;
    },
    async playingNow(token, song) {
      await call('/1/submit-listens', token, {
        listen_type: 'playing_now',
        payload: [{ track_metadata: metadata(song) }],
      });
    },
    async listen(token, song, listenedAt) {
      await call('/1/submit-listens', token, {
        listen_type: 'single',
        payload: [{ listened_at: listenedAt, track_metadata: metadata(song) }],
      });
    },
  };
}
