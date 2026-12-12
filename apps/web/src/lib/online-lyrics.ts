/**
 * Lyrics from LrcLib through the hub (F41), for a song the server has none for. Loaded with the
 * lyrics screen only. The hub asks LrcLib and keeps one cache for the house; this side remembers,
 * per song and on this device, which of the matches the listener settled on or that they hid them.
 */
import { OnlineLyricsAnswer } from '@renaissance/core/lrclib';
import { useSyncExternalStore } from 'react';

/**
 * The hub's answer. A song the hub cannot find, a hub with LrcLib off, and a hub that does not
 * know this sign-in (no hub for this listener) all have no matches; anything else is a failure.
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
  if (res.status === 401 || res.status === 404 || res.status === 503)
    return { matches: [], canSave: false };
  if (!res.ok) throw new Error(`the hub answered ${res.status}`);
  return OnlineLyricsAnswer.parse(await res.json());
}

const CHOICE_KEY = 'renaissance.lyrics.choice';
/** Songs remembered at most; the oldest choice goes first. */
const KEEP = 500;
/** The listener hid this song's online lyrics. */
export const HIDDEN = -1;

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

/** Which match to show for a song: its index, or `HIDDEN`. The first is the default. */
export function lyricsChoice(trackId: string): number {
  return read()[trackId] ?? 0;
}

export function setLyricsChoice(trackId: string, choice: number): void {
  const next: Choices = { ...read() };
  delete next[trackId];
  if (choice !== 0) next[trackId] = choice;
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

export function useLyricsChoice(trackId: string): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => lyricsChoice(trackId),
  );
}

/** Tests: forget the remembered choices. */
export function resetLyricsChoices(): void {
  cache = null;
}

/** Whether the browser says it is online; no lookup is made while it is not. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener('online', listener);
      window.addEventListener('offline', listener);
      return () => {
        window.removeEventListener('online', listener);
        window.removeEventListener('offline', listener);
      };
    },
    () => navigator.onLine,
  );
}
