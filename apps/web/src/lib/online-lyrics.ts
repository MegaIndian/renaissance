/**
 * Lyrics from LrcLib through the hub (F41), for a song the server has none for. Loaded with the
 * lyrics screen only. The hub asks LrcLib and keeps one cache for the house; this side remembers,
 * per song and on this device, which LrcLib record the listener settled on or that they hid them.
 */
import { OnlineLyricsAnswer } from '@renaissance/core/lrclib';
import type { LyricsMatch } from '@renaissance/core/lrclib';
import { useSyncExternalStore } from 'react';

/** A failed lookup, naming what failed: Jellyfin (reading the song on the hub) or LrcLib. */
export class OnlineLyricsError extends Error {
  readonly service: 'jellyfin' | 'lrclib';
  constructor(service: 'jellyfin' | 'lrclib') {
    super(`${service} did not answer the lyrics lookup`);
    this.name = 'OnlineLyricsError';
    this.service = service;
  }
}

async function errorBody(res: Response): Promise<{ error?: string; service?: string }> {
  try {
    return (await res.json()) as { error?: string; service?: string };
  } catch {
    return {};
  }
}

/**
 * The hub's answer. A song the hub cannot find, a hub with LrcLib off for the house, and a hub
 * that does not know this sign-in (no hub for this listener) all have no matches. Anything else is
 * an `OnlineLyricsError`: the screen offers a retry and nothing is kept.
 */
export async function fetchOnlineLyrics(
  hubUrl: string,
  token: string,
  trackId: string,
  signal?: AbortSignal,
): Promise<OnlineLyricsAnswer> {
  const res = await fetch(`${hubUrl}/lyrics/${encodeURIComponent(trackId)}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
    ...(signal ? { signal } : {}),
  });
  if (res.ok) return OnlineLyricsAnswer.parse(await res.json());
  if (res.status === 401 || res.status === 404) return { matches: [], canSave: false };
  const body = await errorBody(res);
  if (res.status === 503 && body.error === 'lrclib_off') return { matches: [], canSave: false };
  // The hub's sign-in check and its song lookup both go to Jellyfin.
  const jellyfin = body.service === 'jellyfin' || body.error === 'jellyfin_unreachable';
  throw new OnlineLyricsError(jellyfin ? 'jellyfin' : 'lrclib');
}

const CHOICE_KEY = 'renaissance.lyrics.choice';
/** Songs remembered at most; the oldest choice goes first. */
const KEEP = 500;
/** The listener hid this song's online lyrics. */
export const HIDDEN = -1;
/** No choice: the hub's first match. */
export const FIRST = 0;

/** Per song, the LrcLib record id chosen (ids are positive), or `HIDDEN`. */
type Choices = Record<string, number>;
const listeners = new Set<() => void>();
let cache: Choices | null = null;

function read(): Choices {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(CHOICE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    cache =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.fromEntries(
            Object.entries(parsed).filter(([, v]) => Number.isInteger(v) && (v as number) >= -1),
          )
        : {};
  } catch {
    cache = {};
  }
  return cache;
}

/** The record chosen for a song, `HIDDEN`, or `FIRST` when the listener never chose. */
export function lyricsChoice(trackId: string): number {
  return read()[trackId] ?? FIRST;
}

export function setLyricsChoice(trackId: string, choice: number): void {
  const next: Choices = { ...read() };
  delete next[trackId];
  if (choice !== FIRST) next[trackId] = choice;
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - KEEP))) delete next[key];
  cache = next;
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify(next));
  } catch {
    /* private window: the choice lasts the session */
  }
  for (const listener of listeners) listener();
}

/**
 * Where the chosen record is among the matches: the first when nothing was chosen or the record is
 * no longer offered (the hub's list changes when its cache is refreshed).
 */
export function chosenIndex(matches: readonly LyricsMatch[], choice: number): number {
  const at = matches.findIndex((m) => m.id === choice);
  return at === -1 ? 0 : at;
}

function subscribeChoices(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLyricsChoice(trackId: string): number {
  return useSyncExternalStore(subscribeChoices, () => lyricsChoice(trackId));
}

/** Tests: forget the remembered choices. */
export function resetLyricsChoices(): void {
  cache = null;
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

/** Whether the browser says it is online; no lookup is made while it is not. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine);
}
