/**
 * The Discover swipe deck on the web (F88): which cards it deals, and the cards skipped lately, a
 * soft "not for me" kept in localStorage per hub user for a month (core's `deckSongs` reads them).
 * A hard Not for me stays the hub's hide.
 */
import { addDeckSkip, deckSongs, pruneDeckSkips } from '@renaissance/core/discover-deck';
import type { DeckSkip } from '@renaissance/core/discover-deck';
import type { CatalogueSong, DiscoverPick, MusicRequest } from '@renaissance/core';

import { hubStore, rowStatus } from './hub';
import type { AddState, RowStatus } from './hub';

/** One card: a song with a sample, what to say under it, and the pick it came from (for Not for me). */
export interface DeckCard {
  song: CatalogueSong;
  note?: string | undefined;
  pick?: DiscoverPick | undefined;
}

/**
 * Whether Add would add: not yet asked for, a failed ask, or a song Discover fetched by itself
 * (adding keeps it, and the hub's clean-up then leaves it).
 */
export function addable(status: RowStatus): boolean {
  if (status.kind === 'none' || status.kind === 'failed') return true;
  return (
    (status.kind === 'ready' || status.kind === 'onItsWay') && status.request?.origin === 'discover'
  );
}

/**
 * The cards the deck deals from the page's songs: those with a sample that Add would still add,
 * less the ones skipped lately (core's `deckSongs`), in page order.
 */
export function dealDeck(
  cards: readonly DeckCard[],
  adds: ReadonlyMap<string, AddState>,
  requests: ReadonlyMap<string, MusicRequest>,
  now = Date.now(),
): DeckCard[] {
  return deckSongs(
    cards
      .filter((c) => addable(rowStatus({ kind: 'song', item: c.song }, adds, requests)))
      .map((c) => ({ ...c, id: c.song.id, artist: c.song.artist, preview: c.song.preview })),
    readDeckSkips(now),
    now,
  );
}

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

function writeDeckSkips(skips: DeckSkip[]): void {
  try {
    localStorage.setItem(key(), JSON.stringify(skips));
  } catch {
    // Private mode: the skip lasts as long as the deck on screen.
  }
}

/** Remembers one skipped card. */
export function recordDeckSkip(song: { id: string; artist: string }, now = Date.now()): void {
  writeDeckSkips(addDeckSkip(readDeckSkips(now), song, now));
}

/** Takes a skip back (the toast's Undo). */
export function forgetDeckSkip(id: string): void {
  writeDeckSkips(readDeckSkips().filter((s) => s.id !== id));
}
