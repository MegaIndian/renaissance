/**
 * The Discover swipe deck's memory on the web (F88): the cards skipped lately, a soft "not for me"
 * kept in localStorage per hub user for a month (core's `deckSongs` reads them). A hard Not for me
 * stays the hub's hide.
 */
import { addDeckSkip, pruneDeckSkips } from '@renaissance/core/discover-deck';
import type { DeckSkip } from '@renaissance/core/discover-deck';

import { hubStore } from './hub';

const PREFIX = 'renaissance.discoverDeckSkips';

function key(): string {
  return `${PREFIX}:${hubStore.get().userId ?? ''}`;
}

function isSkip(value: unknown): value is DeckSkip {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === 'string' && typeof v.artist === 'string' && typeof v.at === 'number';
}

/** The skips still in force for the signed-in hub user; none when storage is refused. */
export function readDeckSkips(now = Date.now()): DeckSkip[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key()) ?? '[]');
    return Array.isArray(raw) ? pruneDeckSkips(raw.filter(isSkip), now) : [];
  } catch {
    return [];
  }
}

/** Remembers one skipped card. */
export function recordDeckSkip(song: { id: string; artist: string }, now = Date.now()): void {
  const next = addDeckSkip(readDeckSkips(now), song, now);
  try {
    localStorage.setItem(key(), JSON.stringify(next));
  } catch {
    // Private mode: the skip lasts as long as the deck on screen.
  }
}
