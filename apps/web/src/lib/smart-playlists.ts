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
import { useEffect, useMemo, useState } from 'react';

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

/**
 * Replace one account's list and write it down; false when storage refused (the change lasts the
 * session). Nothing happens when another account is signed in by now (an undo pressed after a switch
 * of user must not put one person's playlist in another's list).
 */
function write(key: string | null, playlists: SmartPlaylist[]): boolean {
  follow();
  if (!key || key !== smartStore.get().key) return false;
  smartStore.set({ key, playlists });
  try {
    localStorage.setItem(key, JSON.stringify(playlists));
    return true;
  } catch {
    return false;
  }
}

/** The signed-in account's key and list, read together so an undo writes back to the same one. */
function current(): SmartState {
  follow();
  return smartStore.get();
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useSmartPlaylists(): SmartPlaylist[] {
  return useStoreValue(smartStore).playlists;
}

/** The current hour, kept fresh while the screen is open, so "this year" and "in the last 30 days" move on. */
function useHour(): number {
  const [hour, setHour] = useState(() => Math.floor(Date.now() / 3_600_000));
  useEffect(() => {
    const timer = setInterval(() => setHour(Math.floor(Date.now() / 3_600_000)), 60_000);
    return () => clearInterval(timer);
  }, []);
  return hour;
}

/** The songs a definition picks from the library now; recomputed when either changes, and hourly. */
export function useSmartTracks(definition: SmartDefinition | undefined): Track[] {
  const snapshot = useSnapshot();
  const hour = useHour();
  return useMemo(
    () =>
      definition ? evaluateSmartPlaylist(definition, snapshot.tracks, { now: new Date() }) : [],
    // `hour` only invalidates: the evaluation reads the clock itself.
    [definition, snapshot.tracks, hour],
  );
}

/** Save a new playlist, or the changes to one; says so with an undo. */
export function saveSmartPlaylist(
  definition: SmartDefinition,
  t: TFunction,
  id?: string,
): SmartPlaylist | null {
  const { key, playlists: list } = current();
  if (!key) return null;
  const at = new Date().toISOString();
  const previous = id ? list.find((p) => p.id === id) : undefined;
  // Built from the definition alone, so a setting the editor removed (a limit) does not survive.
  const saved: SmartPlaylist = previous
    ? { ...definition, id: previous.id, createdAt: previous.createdAt, updatedAt: at }
    : { ...definition, id: newId(), createdAt: at, updatedAt: at };
  const stored = write(
    key,
    previous ? list.map((p) => (p.id === saved.id ? saved : p)) : [saved, ...list],
  );
  toast(
    stored
      ? t(previous ? 'smart.saved' : 'smart.created', { name: saved.name })
      : t('smart.notStored'),
    {
      undo: () => {
        const now = smartStore.get().playlists;
        write(
          key,
          previous
            ? now.map((p) => (p.id === saved.id ? previous : p))
            : now.filter((p) => p.id !== saved.id),
        );
      },
    },
  );
  return saved;
}

/** Another random pick (a new seed): with a limit, other songs make it in. Undo brings the last back. */
export function reshuffleSmart(playlist: SmartPlaylist, t: TFunction): void {
  const { key, playlists: list } = current();
  const next = { ...playlist, seed: playlist.seed + 1, updatedAt: new Date().toISOString() };
  if (
    !write(
      key,
      list.map((p) => (p.id === playlist.id ? next : p)),
    )
  )
    return;
  toast(t('smart.reshuffled', { name: playlist.name }), {
    undo: () =>
      void write(
        key,
        smartStore.get().playlists.map((p) => (p.id === playlist.id ? playlist : p)),
      ),
  });
}

/** A copy just after the original, named "… (copy)"; undo removes it. */
export function duplicateSmart(playlist: SmartPlaylist, t: TFunction): SmartPlaylist {
  const { key, playlists: list } = current();
  const copy = duplicateSmartPlaylist(
    playlist,
    newId(),
    t('smart.copyName', { name: playlist.name }),
    new Date(),
  );
  const at = list.findIndex((p) => p.id === playlist.id);
  write(key, [...list.slice(0, at + 1), copy, ...list.slice(at + 1)]);
  toast(t('smart.duplicated', { name: copy.name }), {
    undo: () =>
      void write(
        key,
        smartStore.get().playlists.filter((p) => p.id !== copy.id),
      ),
  });
  return copy;
}

/** Delete; undo puts it back where it was. */
export function deleteSmart(playlist: SmartPlaylist, t: TFunction): void {
  const { key, playlists: list } = current();
  const at = list.findIndex((p) => p.id === playlist.id);
  if (at < 0) return;
  write(
    key,
    list.filter((p) => p.id !== playlist.id),
  );
  toast(t('smart.deleted', { name: playlist.name }), {
    undo: () => {
      const now = smartStore.get().playlists.filter((p) => p.id !== playlist.id);
      write(key, [...now.slice(0, at), playlist, ...now.slice(at)]);
    },
  });
}
