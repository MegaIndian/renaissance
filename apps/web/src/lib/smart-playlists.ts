/**
 * Smart playlists on the web (F17): the saved definitions per server and user in localStorage, and
 * the songs each one picks from the library this browser holds, recomputed whenever the library
 * changes (a sync, a play, a heart), so the list is live.
 *
 * The definitions stay in this browser. Jellyfin has no smart playlists to keep them in, its rules
 * would run on this device's copy of the library anyway, and the hub keeps keys, not people's data.
 * "Save as a normal playlist" (on the smart playlist's page) writes the current songs to Jellyfin.
 * Each account has its own key (`renaissance.smart.<server>:<user>`), so another household member
 * signing in on this browser never sees them (F86). Loaded only by the screens that show them.
 */
import { createStore } from '@renaissance/core';
import type { Session, Track } from '@renaissance/core';
import {
  duplicateSmartPlaylist,
  evaluateSmartPlaylist,
  parseSmartPlaylists,
} from '@renaissance/core/smart-playlists';
import type { SmartDefinition, SmartPlaylist } from '@renaissance/core/smart-playlists';
import type { TFunction } from 'i18next';
import { useMemo } from 'react';

import { useSnapshot } from './queries';
import { sessionKey, sessionStore } from './session';
import { toast } from './toast';
import { useStoreValue } from './useStore';

const PREFIX = 'renaissance.smart.';

interface SmartState {
  /** The storage key of the account the list belongs to; null signed out. */
  key: string | null;
  playlists: SmartPlaylist[];
}

export const smartStore = createStore<SmartState>({ key: null, playlists: [] });

export function storageKey(session: Session): string {
  return `${PREFIX}${sessionKey(session)}`;
}

function read(key: string): SmartPlaylist[] {
  try {
    const raw = localStorage.getItem(key);
    return raw ? parseSmartPlaylists(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

/** Load the signed-in account's list when the account changes. */
function follow(): void {
  const session = sessionStore.get().session;
  const key = session ? storageKey(session) : null;
  if (key !== smartStore.get().key) smartStore.set({ key, playlists: key ? read(key) : [] });
}
follow();
sessionStore.subscribe(follow);

// Another tab of this browser changed the list: show its version.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    const { key } = smartStore.get();
    if (key && event.key === key) smartStore.set({ key, playlists: read(key) });
  });
}

/** Replace the list and write it down; false when storage refused (the change lasts the session). */
function write(playlists: SmartPlaylist[]): boolean {
  follow();
  const { key } = smartStore.get();
  if (!key) return false;
  smartStore.set({ key, playlists });
  try {
    localStorage.setItem(key, JSON.stringify(playlists));
    return true;
  } catch {
    return false;
  }
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useSmartPlaylists(): SmartPlaylist[] {
  return useStoreValue(smartStore).playlists;
}

export function findSmartPlaylist(id: string | undefined): SmartPlaylist | undefined {
  return smartStore.get().playlists.find((p) => p.id === id);
}

/** The songs a definition picks from the library now; recomputed when either changes. */
export function useSmartTracks(definition: SmartDefinition | undefined): Track[] {
  const snapshot = useSnapshot();
  return useMemo(
    () =>
      definition ? evaluateSmartPlaylist(definition, snapshot.tracks, { now: new Date() }) : [],
    [definition, snapshot.tracks],
  );
}

/** Save a new playlist, or the changes to one; says so with an undo. */
export function saveSmartPlaylist(
  definition: SmartDefinition,
  t: TFunction,
  id?: string,
): SmartPlaylist | null {
  follow();
  const list = smartStore.get().playlists;
  const at = new Date().toISOString();
  const previous = id ? list.find((p) => p.id === id) : undefined;
  const saved: SmartPlaylist = previous
    ? { ...previous, ...definition, updatedAt: at }
    : { ...definition, id: newId(), createdAt: at, updatedAt: at };
  if (!smartStore.get().key) return null;
  const stored = write(
    previous ? list.map((p) => (p.id === saved.id ? saved : p)) : [saved, ...list],
  );
  toast(
    stored
      ? t(previous ? 'smart.saved' : 'smart.created', { name: saved.name })
      : t('smart.notStored'),
    {
      undo: () =>
        previous
          ? void write(smartStore.get().playlists.map((p) => (p.id === saved.id ? previous : p)))
          : void write(smartStore.get().playlists.filter((p) => p.id !== saved.id)),
    },
  );
  return saved;
}

/** A copy just after the original, named "… (copy)"; undo removes it. */
export function duplicateSmart(playlist: SmartPlaylist, t: TFunction): SmartPlaylist {
  const copy = duplicateSmartPlaylist(
    playlist,
    newId(),
    t('smart.copyName', { name: playlist.name }),
    new Date(),
  );
  const list = smartStore.get().playlists;
  const at = list.findIndex((p) => p.id === playlist.id);
  write([...list.slice(0, at + 1), copy, ...list.slice(at + 1)]);
  toast(t('smart.duplicated', { name: copy.name }), {
    undo: () => void write(smartStore.get().playlists.filter((p) => p.id !== copy.id)),
  });
  return copy;
}

/** Delete; undo puts it back where it was. */
export function deleteSmart(playlist: SmartPlaylist, t: TFunction): void {
  const list = smartStore.get().playlists;
  const at = list.findIndex((p) => p.id === playlist.id);
  if (at < 0) return;
  write(list.filter((p) => p.id !== playlist.id));
  toast(t('smart.deleted', { name: playlist.name }), {
    undo: () => {
      const now = smartStore.get().playlists.filter((p) => p.id !== playlist.id);
      write([...now.slice(0, at), playlist, ...now.slice(at)]);
    },
  });
}
