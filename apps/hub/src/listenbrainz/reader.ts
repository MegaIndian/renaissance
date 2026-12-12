/**
 * ListenBrainz reads for the "From ListenBrainz" mix (F49): a profile's recording recommendations,
 * the playlists made for it, one playlist's songs and recording names. Every call carries the
 * person's own token (ListenBrainz allows these reads without one, but a token gets that account's
 * rate limit) and gives back the raw JSON; `@renaissance/core/listenbrainz-mix` reads it.
 * https://listenbrainz.readthedocs.io/en/latest/users/api/
 */
import type { Fetch } from '../http.js';

/** What went wrong, in the words the route answers with: refused token, busy, or not there. */
export type ListenBrainzReadCode = 'reconnect' | 'rate_limited' | 'unreachable' | 'failed';

export class ListenBrainzReadError extends Error {
  readonly code: ListenBrainzReadCode;
  constructor(code: ListenBrainzReadCode, message: string) {
    super(message);
    this.name = 'ListenBrainzReadError';
    this.code = code;
  }
}

/** Ids per metadata call; 50 MBIDs keep the URL far under any server's limit. */
export const METADATA_CHUNK = 50;
/** Largest answer read; a weekly playlist with metadata is a few hundred kB at most. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The body as text, cancelled once it passes the cap (a chunked answer has no length to check). */
async function readCapped(res: Response, path: string): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ListenBrainzReadError('failed', `ListenBrainz answer too large on ${path}`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export interface ListenBrainzReader {
  /** Ranked recording ids for `user`, or null when ListenBrainz has none for that account yet. */
  recommendations(user: string, token: string, count: number): Promise<unknown>;
  createdFor(user: string, token: string): Promise<unknown>;
  playlist(id: string, token: string): Promise<unknown>;
  /** Names for recording ids: one object keyed by MBID, merged over as many calls as it takes. */
  recordings(ids: readonly string[], token: string): Promise<Record<string, unknown>>;
}

export function listenBrainzReader(options: {
  url: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): ListenBrainzReader {
  const doFetch = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, '');

  async function get(
    path: string,
    params: Record<string, string>,
    token: string,
    empty: number[] = [],
  ): Promise<unknown> {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    let res: Response;
    let text: string;
    try {
      res = await doFetch(url.toString(), {
        headers: { accept: 'application/json', authorization: `Token ${token}` },
        signal: controller.signal,
      });
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > MAX_BODY_BYTES) {
        await res.body?.cancel().catch(() => undefined);
        throw new ListenBrainzReadError('failed', `ListenBrainz answer too large on ${path}`);
      }
      text = await readCapped(res, path);
    } catch (error) {
      if (error instanceof ListenBrainzReadError) throw error;
      throw new ListenBrainzReadError('unreachable', 'ListenBrainz did not answer');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 204 || empty.includes(res.status)) return null;
    if (!res.ok) {
      const code: ListenBrainzReadCode =
        // 401 is the token; a 403 on a read is one playlist kept private, not the account.
        res.status === 401
          ? 'reconnect'
          : res.status === 429
            ? 'rate_limited'
            : res.status >= 500
              ? 'unreachable'
              : 'failed';
      // The path names the call; the token is in a header and never in a message.
      throw new ListenBrainzReadError(code, `ListenBrainz answered ${res.status} on ${path}`);
    }
    try {
      return text.length ? (JSON.parse(text) as unknown) : null;
    } catch {
      throw new ListenBrainzReadError(
        'failed',
        `ListenBrainz sent something unreadable on ${path}`,
      );
    }
  }

  const user = (name: string) => encodeURIComponent(name);

  return {
    // A user with no recommendations yet gets 204; a name ListenBrainz does not know gets 404.
    recommendations: (name, token, count) =>
      get(
        `/1/cf/recommendation/user/${user(name)}/recording`,
        { count: String(count) },
        token,
        [404],
      ),
    createdFor: (name, token) =>
      get(`/1/user/${user(name)}/playlists/createdfor`, { count: '25' }, token, [404]),
    playlist: (id, token) => get(`/1/playlist/${encodeURIComponent(id)}`, {}, token, [404]),
    async recordings(ids, token) {
      // No prototype: a key named `__proto__` in an answer stays a plain key.
      const out = Object.create(null) as Record<string, unknown>;
      for (let i = 0; i < ids.length; i += METADATA_CHUNK) {
        const chunk = ids.slice(i, i + METADATA_CHUNK);
        const body = await get(
          '/1/metadata/recording/',
          { recording_mbids: chunk.join(','), inc: 'artist release' },
          token,
        );
        if (body && typeof body === 'object') Object.assign(out, body);
      }
      return out;
    },
  };
}
