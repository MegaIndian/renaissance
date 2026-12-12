import { createHash } from 'node:crypto';

import { SpotifyError } from '@renaissance/core/spotify';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STANDIN_CLIENT_ID, createSpotifyStandin } from '../../e2e/lib/spotify-standin';
import type { StandinOptions, StandinTrack } from '../../e2e/lib/spotify-standin';
import { signInFake } from '../test/fakes';
import { libraryStore } from './library';
import {
  favoriteArtists,
  finishSignIn,
  loadSources,
  runSpotifyImport,
  saveClientId,
  savedClientId,
  signOutSpotify,
  spotifyRedirectUri,
  spotifyToken,
  startSignIn,
} from './spotify-import';
import { toastStore } from './toast';

const t = ((key: string, options?: Record<string, unknown>) =>
  options ? `${key} ${JSON.stringify(options)}` : key) as unknown as TFunction;

/** The stand-in with this page's redirect address registered, as the person's app would have it. */
function makeStandin(options: StandinOptions = {}) {
  return createSpotifyStandin({ redirectUris: [spotifyRedirectUri()], ...options });
}

/** Sign in through the stand-in: authorize, follow its redirect, exchange the code. */
async function signIn(standin = makeStandin()) {
  let authorize = '';
  await startSignIn(STANDIN_CLIENT_ID, (url) => {
    authorize = url;
  });
  const answer = await standin.handle({ method: 'GET', url: authorize });
  const back = new URL(answer.headers['location'] ?? '');
  const result = await finishSignIn(back.search, { fetch: standin.fetch });
  return { standin, authorize: new URL(authorize), back, result };
}

function storedText(): string {
  const all: string[] = [];
  for (const store of [localStorage, sessionStorage]) {
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i) ?? '';
      all.push(key, store.getItem(key) ?? '');
    }
  }
  return all.join('\n');
}

beforeEach(() => {
  signOutSpotify();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the Spotify sign-in (PKCE)', () => {
  it('sends the S256 challenge of a fresh verifier and comes back signed in, the token in memory only', async () => {
    signInFake();
    const { authorize, back, result, standin } = await signIn();
    expect(authorize.origin).toBe('https://accounts.spotify.com');
    expect(authorize.searchParams.get('redirect_uri')).toBe(spotifyRedirectUri());
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(back.pathname).toBe('/import');
    expect(result).toEqual({ kind: 'signedIn' });
    const token = spotifyToken();
    expect(token?.accessToken).toBeTruthy();
    expect(standin.tokens.has(token?.accessToken ?? '')).toBe(true);
    // Neither the token nor the spent verifier is left in any storage.
    expect(storedText()).not.toContain(token?.accessToken ?? '?');
    expect(sessionStorage.length).toBe(0);
  });

  it('keeps the verifier and state for the round trip, and the challenge is SHA-256 of that verifier', async () => {
    let url = '';
    await startSignIn(STANDIN_CLIENT_ID, (u) => {
      url = u;
    });
    const pending = JSON.parse(sessionStorage.getItem('renaissance.spotify.pending') ?? '{}') as {
      verifier: string;
      state: string;
    };
    const params = new URL(url).searchParams;
    expect(params.get('state')).toBe(pending.state);
    expect(params.get('code_challenge')).toBe(
      createHash('sha256').update(pending.verifier).digest('base64url'),
    );
    expect(url).not.toContain(pending.verifier);
  });

  it('refuses an answer whose state is not this tab’s, and spends the pending sign-in', async () => {
    const standin = makeStandin();
    let authorize = '';
    await startSignIn(STANDIN_CLIENT_ID, (url) => {
      authorize = url;
    });
    const back = new URL(
      (await standin.handle({ method: 'GET', url: authorize })).headers['location'] ?? '',
    );
    const forged = new URLSearchParams(back.search);
    forged.set('state', 'not-the-one');
    expect(await finishSignIn(`?${forged}`, { fetch: standin.fetch })).toEqual({
      kind: 'failed',
      reason: 'state',
    });
    // The real answer after that finds nothing pending: one try per sign-in.
    expect(await finishSignIn(back.search, { fetch: standin.fetch })).toEqual({
      kind: 'failed',
      reason: 'state',
    });
    expect(spotifyToken()).toBeNull();
    expect(standin.log.some((r) => r.path === '/api/token')).toBe(false);
  });

  it('an answer replayed after a sign-in is refused', async () => {
    const { back, standin } = await signIn();
    signOutSpotify();
    expect(await finishSignIn(back.search, { fetch: standin.fetch })).toEqual({
      kind: 'failed',
      reason: 'state',
    });
  });

  it('a sign-in older than ten minutes starts again; a cancel at Spotify says so', async () => {
    const standin = makeStandin();
    let authorize = '';
    await startSignIn(STANDIN_CLIENT_ID, (url) => {
      authorize = url;
    });
    const back = new URL(
      (await standin.handle({ method: 'GET', url: authorize })).headers['location'] ?? '',
    );
    expect(
      await finishSignIn(back.search, {
        fetch: standin.fetch,
        now: () => Date.now() + 11 * 60_000,
      }),
    ).toEqual({ kind: 'failed', reason: 'expired' });

    const denying = makeStandin({ deny: true });
    await startSignIn(STANDIN_CLIENT_ID, (url) => {
      authorize = url;
    });
    const refused = new URL(
      (await denying.handle({ method: 'GET', url: authorize })).headers['location'] ?? '',
    );
    expect(await finishSignIn(refused.search, { fetch: denying.fetch })).toEqual({
      kind: 'failed',
      reason: 'denied',
    });
  });

  it('a wrong verifier or client id is refused at the token step', async () => {
    const standin = makeStandin();
    let authorize = '';
    await startSignIn(STANDIN_CLIENT_ID, (url) => {
      authorize = url;
    });
    const back = new URL(
      (await standin.handle({ method: 'GET', url: authorize })).headers['location'] ?? '',
    );
    const pending = JSON.parse(
      sessionStorage.getItem('renaissance.spotify.pending') ?? '{}',
    ) as Record<string, unknown>;
    sessionStorage.setItem(
      'renaissance.spotify.pending',
      JSON.stringify({ ...pending, verifier: 'x'.repeat(86) }),
    );
    expect(await finishSignIn(back.search, { fetch: standin.fetch })).toEqual({
      kind: 'failed',
      reason: 'refused',
    });
  });

  it('a page without an answer is left alone', async () => {
    expect(await finishSignIn('')).toEqual({ kind: 'none' });
    expect(await finishSignIn('?section=x')).toEqual({ kind: 'none' });
  });

  it('remembers only a well-formed client id', () => {
    expect(savedClientId()).toBe('');
    saveClientId('nope');
    expect(savedClientId()).toBe('');
    saveClientId(` ${STANDIN_CLIENT_ID} `);
    expect(savedClientId()).toBe(STANDIN_CLIENT_ID);
  });
});

const fakeSong = (name: string, over: Partial<StandinTrack> = {}): StandinTrack => ({
  name,
  artists: ['Kevin MacLeod'],
  album: 'Royalty Free',
  durationMs: 120_000,
  ...over,
});

describe('reading and matching', () => {
  it('reads every page of the picked lists, waits out a 429, and matches with the CSV matcher', async () => {
    signInFake();
    const standin = makeStandin({
      playlists: [
        {
          id: 'a',
          name: 'Mine',
          own: true,
          tracks: [
            fakeSong('Sneaky Snitch'),
            ...Array.from({ length: 120 }, (_, i) => fakeSong(`Nowhere ${i}`)),
          ],
        },
        { id: 'b', name: 'Theirs', own: false, tracks: [fakeSong('Carefree')] },
      ],
      liked: [fakeSong('Carefree'), fakeSong('Monkeys Spinning Monkeys')],
      artists: ['Kevin MacLeod', 'Lee Rosevere'],
      rateLimitOnce: { match: 'offset=100', retryAfter: 0 },
    });
    vi.stubGlobal('fetch', standin.fetch);
    await signIn(standin);
    const sources = await loadSources(new AbortController().signal);
    expect(sources.playlists.map((p) => [p.name, p.readable, p.total])).toEqual([
      ['Mine', true, 121],
      ['Theirs', false, 1],
    ]);
    expect(sources.likedTotal).toBe(2);
    expect(sources.artists.map((a) => a.name)).toEqual(['Kevin MacLeod', 'Lee Rosevere']);

    const progress: string[] = [];
    const result = await runSpotifyImport(
      { playlists: sources.playlists, liked: true, artists: true },
      sources,
      {
        signal: new AbortController().signal,
        likedName: 'Liked Songs',
        onProgress: (p) =>
          progress.push(
            p.phase === 'reading'
              ? `read ${p.name} ${p.done}/${p.total}${p.waitSeconds !== undefined ? ' wait' : ''}`
              : `match ${p.done}/${p.total}`,
          ),
      },
    );
    expect(result.unreadable).toEqual(['Theirs']);
    expect(result.playlists.map((p) => [p.name, p.rows.length])).toEqual([
      ['Mine', 121],
      ['Liked Songs', 2],
    ]);
    const mine = result.playlists[0]!;
    expect(mine.rows[0]).toMatchObject({ status: 'matched', track: { id: 't1' } });
    expect(mine.rows.filter((r) => r.status === 'missing')).toHaveLength(120);
    expect(result.playlists[1]!.rows.map((r) => r.status)).toEqual(['matched', 'matched']);
    expect(result.artists?.inLibrary.map((m) => m.artist.id)).toEqual(['a1']);
    expect(result.artists?.missing.map((a) => a.name)).toEqual(['Lee Rosevere']);
    expect(progress).toContain('read Mine 100/121');
    expect(progress).toContain('read Mine 100/121 wait');
    expect(progress).toContain('read Mine 121/121');
    expect(progress.at(-1)).toBe('match 123/123');
    // Every API call carried the token, and only to the API.
    expect(standin.log.filter((r) => r.path.startsWith('/v1/')).every((r) => r.bearer)).toBe(true);
    expect(standin.log.some((r) => r.path.startsWith('/playlists/b/items'))).toBe(false);
  });

  it('a 401 mid-read ends the sign-in', async () => {
    signInFake();
    const standin = makeStandin();
    vi.stubGlobal('fetch', standin.fetch);
    await signIn(standin);
    standin.tokens.clear();
    await expect(loadSources(new AbortController().signal)).rejects.toMatchObject({
      reason: 'unauthorized',
    });
    expect(spotifyToken()).toBeNull();
    await expect(loadSources(new AbortController().signal)).rejects.toBeInstanceOf(SpotifyError);
  });

  it('cancel stops the read', async () => {
    signInFake();
    const standin = makeStandin();
    vi.stubGlobal('fetch', standin.fetch);
    await signIn(standin);
    const sources = await loadSources(new AbortController().signal);
    const controller = new AbortController();
    controller.abort();
    await expect(
      runSpotifyImport({ playlists: sources.playlists, liked: false, artists: false }, sources, {
        signal: controller.signal,
        likedName: 'Liked',
        onProgress: () => undefined,
      }),
    ).rejects.toMatchObject({ reason: 'cancelled' });
  });
});

describe('favoriteArtists', () => {
  it('favourites the artists that are not yet, with one toast whose undo takes them back', async () => {
    const { calls } = signInFake();
    const artist = libraryStore.get().snapshot.artists[0]!;
    expect(await favoriteArtists([artist, { ...artist, id: 'x', isFavorite: true }], t)).toBe(1);
    expect(calls.favorites).toEqual([{ id: 'a1', favorite: true }]);
    expect(libraryStore.get().snapshot.artists[0]?.isFavorite).toBe(true);
    const toast = toastStore.get();
    expect(toast?.message).toBe('import.spotifySignIn.favorited {"count":1}');
    toast?.undo?.();
    await vi.waitFor(() => expect(calls.favorites).toHaveLength(2));
    expect(calls.favorites[1]).toEqual({ id: 'a1', favorite: false });
    await vi.waitFor(() => expect(libraryStore.get().snapshot.artists[0]?.isFavorite).toBe(false));
  });

  it('rolls back the ones the server refused and says it failed', async () => {
    const { calls } = signInFake({ fail: { favorites: true } });
    const artist = libraryStore.get().snapshot.artists[0]!;
    expect(await favoriteArtists([artist], t)).toBe(0);
    expect(calls.favorites).toEqual([]);
    expect(libraryStore.get().snapshot.artists[0]?.isFavorite).toBe(false);
    expect(toastStore.get()?.message).toBe('error.failed');
  });
});
