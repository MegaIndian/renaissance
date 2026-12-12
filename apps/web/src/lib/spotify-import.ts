/**
 * Spotify sign-in import (F59) on the web: the PKCE sign-in with the person's own client id, the
 * read of what they picked, and the match against the cached library through the CSV import's
 * matcher (F58). The access token lives in this module's memory only: it is never written to
 * storage, never sent to the hub, and is gone on reload. The PKCE verifier and `state` sit in
 * sessionStorage for the one round trip to Spotify and are removed when the answer is read.
 * Only the import screen's Spotify chunk loads this module.
 */
import type { Artist } from '@renaissance/core';
import { buildMatchIndex, matchPlaylist } from '@renaissance/core/playlist-import';
import type { CsvTrack } from '@renaissance/core/playlist-import';
import {
  LIKED_SONGS_PATH,
  SPOTIFY_ACCOUNTS_URL,
  SPOTIFY_API_URL,
  SpotifyError,
  authorizeUrl,
  codeChallenge,
  createSpotifyClient,
  createState,
  createVerifier,
  exchangeCode,
  isSpotifyClientId,
  matchFollowedArtists,
  playlistItemsPath,
  readAll,
  readCallback,
  readSources,
  sameState,
  spotifyRows,
} from '@renaissance/core/spotify';
import type {
  FollowedArtists,
  SpotifyPlaylist,
  SpotifySources,
  SpotifyToken,
} from '@renaissance/core/spotify';
import type { TFunction } from 'i18next';

import { broadcastLibraryChange, libraryStore, patchItems } from './library';
import { libraryIsrcs } from './playlist-import';
import type { ImportResult } from './playlist-import';
import { sessionKey, sessionStore } from './session';
import { toast } from './toast';

/**
 * Spotify's hosts, unless a build points them at the local stand-in (`e2e/lib/spotify-standin.ts`,
 * for trying the screen by hand; the e2e tests route Spotify's real hosts to it instead).
 */
const accountsUrl =
  (import.meta.env['VITE_SPOTIFY_ACCOUNTS_URL'] as string | undefined) || SPOTIFY_ACCOUNTS_URL;
const apiUrl = (import.meta.env['VITE_SPOTIFY_API_URL'] as string | undefined) || SPOTIFY_API_URL;

const CLIENT_ID_KEY = 'renaissance.spotify.clientId';
const PENDING_KEY = 'renaissance.spotify.pending';
/** A sign-in that took longer than this at Spotify starts again. */
const PENDING_MAX_AGE_MS = 10 * 60_000;
/** A token this close to its end is treated as gone, so a long read does not die half way. */
const TOKEN_MARGIN_MS = 5 * 60_000;

/** The one address Spotify sends the browser back to; the person registers it in their app. */
export function spotifyRedirectUri(origin: string = location.origin): string {
  return `${origin}/import`;
}

/** The client id is not a secret (it is in every authorize URL), so it is remembered here. */
export function savedClientId(): string {
  try {
    const id = localStorage.getItem(CLIENT_ID_KEY) ?? '';
    return isSpotifyClientId(id) ? id : '';
  } catch {
    return '';
  }
}

export function saveClientId(id: string): void {
  try {
    localStorage.setItem(CLIENT_ID_KEY, id.trim());
  } catch {
    // Private mode: the id lasts for this visit only.
  }
}

export function forgetClientId(): void {
  try {
    localStorage.removeItem(CLIENT_ID_KEY);
  } catch {
    // Nothing kept.
  }
}

let token: SpotifyToken | null = null;
/** Whose Renaissance session the token was won in: another user in this tab never sees it. */
let tokenOwner: string | null = null;

function currentOwner(): string | null {
  const { session } = sessionStore.get();
  return session ? sessionKey(session) : null;
}

/**
 * The access token while it is good; null once it is near its end, the person signed out of
 * Spotify, or the Renaissance session it was won in has ended.
 */
export function spotifyToken(now = Date.now()): SpotifyToken | null {
  if (token && (tokenOwner === null || tokenOwner !== currentOwner())) signOutSpotify();
  return token && token.expiresAt - TOKEN_MARGIN_MS > now ? token : null;
}

export function signOutSpotify(): void {
  token = null;
  tokenOwner = null;
}

interface Pending {
  state: string;
  verifier: string;
  clientId: string;
  redirectUri: string;
  at: number;
}

/** Read and remove the pending sign-in: each verifier and state are good for one answer. */
function takePending(): Pending | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Pending>;
    if (
      typeof value.state === 'string' &&
      typeof value.verifier === 'string' &&
      typeof value.clientId === 'string' &&
      typeof value.redirectUri === 'string' &&
      typeof value.at === 'number'
    ) {
      return value as Pending;
    }
  } catch {
    // Not ours.
  }
  return null;
}

/** Off to Spotify's consent page, with a fresh verifier and state kept for the way back. */
export async function startSignIn(
  clientId: string,
  go: (url: string) => void = (url) => location.assign(url),
): Promise<void> {
  const verifier = createVerifier();
  const state = createState();
  const redirectUri = spotifyRedirectUri();
  const pending: Pending = {
    state,
    verifier,
    clientId: clientId.trim(),
    redirectUri,
    at: Date.now(),
  };
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  go(
    authorizeUrl({
      clientId: pending.clientId,
      redirectUri,
      state,
      challenge: await codeChallenge(verifier),
      accountsUrl,
    }),
  );
}

export type SignInFailure = 'denied' | 'state' | 'expired' | 'refused' | 'network' | 'server';

export type FinishResult =
  { kind: 'none' } | { kind: 'signedIn' } | { kind: 'failed'; reason: SignInFailure };

/**
 * The way back from Spotify: `search` is the page's query. A `state` that is not the one this tab
 * sent (another tab's, a forged link, a reused answer) is refused before any code is exchanged.
 */
export async function finishSignIn(
  search: string,
  { fetch: fetchFn = globalThis.fetch, now = Date.now } = {},
): Promise<FinishResult> {
  const callback = readCallback(search);
  if (callback.kind === 'none') return { kind: 'none' };
  const pending = takePending();
  if (
    !pending ||
    !sameState(pending.state, callback.state) ||
    pending.redirectUri !== spotifyRedirectUri()
  ) {
    return { kind: 'failed', reason: 'state' };
  }
  if (now() - pending.at > PENDING_MAX_AGE_MS) return { kind: 'failed', reason: 'expired' };
  if (callback.kind === 'error') {
    return { kind: 'failed', reason: callback.error === 'access_denied' ? 'denied' : 'refused' };
  }
  try {
    tokenOwner = currentOwner();
    token = await exchangeCode({
      clientId: pending.clientId,
      code: callback.code,
      redirectUri: pending.redirectUri,
      verifier: pending.verifier,
      accountsUrl,
      fetch: fetchFn,
      now,
    });
    return { kind: 'signedIn' };
  } catch (error) {
    const reason = error instanceof SpotifyError ? error.reason : 'server';
    return {
      kind: 'failed',
      reason: reason === 'network' || reason === 'refused' ? reason : 'server',
    };
  }
}

function client(signal: AbortSignal, onWait?: (seconds: number) => void) {
  const current = spotifyToken();
  if (!current) throw new SpotifyError('unauthorized');
  return createSpotifyClient({ token: current, apiUrl, signal, ...(onWait ? { onWait } : {}) });
}

/** Ends the in-memory sign-in when Spotify says the token is no good. */
function dropTokenOn(error: unknown): never {
  if (error instanceof SpotifyError && error.reason === 'unauthorized') token = null;
  throw error;
}

/** The person's playlists, Liked Songs count and followed artists. */
export async function loadSources(
  signal: AbortSignal,
  onWait?: (seconds: number) => void,
): Promise<SpotifySources> {
  return readSources(client(signal, onWait)).catch(dropTokenOn);
}

export interface Selection {
  playlists: SpotifyPlaylist[];
  liked: boolean;
  artists: boolean;
}

export type RunProgress =
  | { phase: 'reading'; name: string; done: number; total: number; waitSeconds?: number }
  | { phase: 'matching'; done: number; total: number };

export interface SpotifyImportResult {
  /** One per playlist read, Liked Songs last, in the shape the CSV import reviews. */
  playlists: ImportResult[];
  /** Playlists Spotify would not share the songs of. */
  unreadable: string[];
  /** Followed artists against the library, when they were picked. */
  artists: FollowedArtists | null;
}

/**
 * Read every picked list from Spotify, then match them against the library in one pass of the
 * CSV import's matcher. Rejects with a `SpotifyError` (`cancelled` when `signal` aborts) or core's
 * `MatchCancelledError`.
 */
export async function runSpotifyImport(
  selection: Selection,
  sources: SpotifySources,
  {
    signal,
    likedName,
    onProgress,
  }: { signal: AbortSignal; likedName: string; onProgress: (progress: RunProgress) => void },
): Promise<SpotifyImportResult> {
  let reading: Extract<RunProgress, { phase: 'reading' }> = {
    phase: 'reading',
    name: '',
    done: 0,
    total: 0,
  };
  const spotify = client(signal, (waitSeconds) => onProgress({ ...reading, waitSeconds }));
  const lists: { name: string; tracks: CsvTrack[]; skipped: number }[] = [];
  const unreadable: string[] = [];
  const read = async (name: string, path: string, total: number): Promise<void> => {
    reading = { phase: 'reading', name, done: 0, total };
    onProgress(reading);
    let entries: unknown[];
    try {
      entries = await readAll(spotify, path, {
        onPage: ({ read: done, total: told }) => {
          reading = { phase: 'reading', name, done, total: told ?? total };
          onProgress(reading);
        },
      });
    } catch (error) {
      if (error instanceof SpotifyError && error.reason === 'forbidden') {
        unreadable.push(name);
        return;
      }
      dropTokenOn(error);
    }
    lists.push({ name, ...spotifyRows(entries) });
  };
  for (const playlist of selection.playlists) {
    await read(playlist.name, playlistItemsPath(playlist.id), playlist.total);
  }
  if (selection.liked) await read(likedName, LIKED_SONGS_PATH, sources.likedTotal);

  const total = lists.reduce((n, list) => n + list.tracks.length, 0);
  onProgress({ phase: 'matching', done: 0, total });
  const withIsrc = lists.some((list) => list.tracks.some((t) => t.isrc));
  const isrcs = withIsrc ? await libraryIsrcs(signal) : new Map<string, string>();
  const { snapshot } = libraryStore.get();
  const index = buildMatchIndex(snapshot.tracks, isrcs);
  const playlists: ImportResult[] = [];
  let offset = 0;
  for (const list of lists) {
    const rows = await matchPlaylist(list.tracks, index, {
      signal,
      onProgress: ({ done }) => onProgress({ phase: 'matching', done: offset + done, total }),
    });
    offset += list.tracks.length;
    playlists.push({ name: list.name, rows, skipped: list.skipped });
  }
  return {
    playlists,
    unreadable,
    artists: selection.artists ? matchFollowedArtists(sources.artists, snapshot.artists) : null,
  };
}

function setFavorite(ids: ReadonlySet<string>, favorite: boolean, broadcast: boolean): void {
  patchItems(
    'artist',
    (item) =>
      ids.has(item.id) && item.isFavorite !== favorite ? { ...item, isFavorite: favorite } : item,
    { broadcast },
  );
}

/**
 * Favourite these library artists on the server, one after the other, with one toast and one undo
 * for the lot. Artists that are favourites already are left alone. Resolves to how many it changed.
 */
export async function favoriteArtists(
  artists: readonly Artist[],
  t: TFunction,
  favorite = true,
): Promise<number> {
  const { adapter, session } = sessionStore.get();
  const todo = [...new Map(artists.map((a) => [a.id, a])).values()].filter(
    (a) => a.isFavorite !== favorite,
  );
  if (!adapter || !session || !todo.length) return 0;
  setFavorite(new Set(todo.map((a) => a.id)), favorite, false);
  const done: Artist[] = [];
  const failed = new Set<string>();
  for (const artist of todo) {
    try {
      await adapter.favorites.set(session, artist.id, favorite);
      done.push({ ...artist, isFavorite: favorite });
    } catch {
      failed.add(artist.id);
    }
  }
  if (failed.size) setFavorite(failed, !favorite, false);
  broadcastLibraryChange();
  if (!done.length) {
    toast(t('error.failed'), { tone: 'danger' });
    return 0;
  }
  toast(
    t(favorite ? 'import.spotifySignIn.favorited' : 'import.spotifySignIn.unfavorited', {
      count: done.length,
    }),
    favorite ? { undo: () => void favoriteArtists(done, t, false) } : {},
  );
  return done.length;
}
