/**
 * Per-profile collections as the routes see them (F86): list the caller's (or, for an admin, the
 * whole house's), add an item the server already has (instant, nothing fetched), take one out.
 * What is not on the server yet goes through `POST /requests`, whose Ready files it in the asker's
 * collection and in every watcher's (pipeline.ts `finish`).
 */
import type { AddedBy, CollectionItem, CollectionKind, Profile } from '@renaissance/core';

import type { Stores } from '../db/index.js';
import { PLACEHOLDER_PREFIX } from '../db/index.js';
import type { JellyfinItem, JellyfinLibrary } from '../jellyfin/library.js';
import { toHit } from '../jellyfin/library.js';
import { sameItem } from '../requests/service.js';

/** Placeholders looked up in Jellyfin per list call, and how often per profile. */
export const RESOLVE_BATCH = 5;
export const RESOLVE_EVERY_MS = 60_000;

export type AddResult =
  | { kind: 'added'; item: CollectionItem }
  | { kind: 'already'; item: CollectionItem }
  /** Jellyfin does not list the id for this caller: not on the server (ask for it instead). */
  | { kind: 'not_in_library' }
  /** On the server, but not a song, album or artist (a film, a folder). */
  | { kind: 'not_music' };

export function kindOf(item: JellyfinItem): CollectionKind | undefined {
  if (item.Type === 'Audio') return 'track';
  if (item.Type === 'MusicAlbum') return 'album';
  if (item.Type === 'MusicArtist') return 'artist';
  return undefined;
}

export function createCollectionService(deps: {
  stores: Stores;
  library: JellyfinLibrary;
  now?: () => number;
}) {
  const { stores, library } = deps;
  const now = deps.now ?? Date.now;
  const lastResolve = new Map<string, number>();
  /** Where each profile's next look-up starts, so rows Jellyfin never lists don't block the rest. */
  const cursor = new Map<string, number>();

  /**
   * A request Jellyfin had not listed by Ready is filed under its catalogue id; the next lists
   * look it up again (a few at a time, once a minute per profile) and file it under the Jellyfin
   * id, so the apps can match it to the library. Each round starts after the last row the round
   * before looked at, and wraps to the oldest once it reaches the newest.
   */
  async function settle(profile: string | null): Promise<void> {
    if (!library.configured) return;
    const key = profile ?? '*';
    if (now() - (lastResolve.get(key) ?? -Infinity) < RESOLVE_EVERY_MS) return;
    lastResolve.set(key, now());
    const rows = stores.collection.placeholders(profile, RESOLVE_BATCH, cursor.get(key) ?? 0);
    cursor.set(key, rows.length < RESOLVE_BATCH ? 0 : (rows.at(-1)?.id ?? 0));
    for (const row of rows) {
      if (row.kind === 'artist') continue;
      const id = row.item.slice(row.item.lastIndexOf(':') + 1);
      const input: Parameters<JellyfinLibrary['find']>[0] = {
        kind: row.kind,
        title: row.title,
        artist: row.artist,
      };
      if (row.item.startsWith(`${PLACEHOLDER_PREFIX}recording:`)) input.recordingId = id;
      if (row.item.startsWith(`${PLACEHOLDER_PREFIX}release-group:`)) input.releaseGroupId = id;
      const found = await library.find(input).catch(() => undefined);
      if (found) stores.collection.resolve(row.id, found.item.Id);
    }
  }

  return {
    /** The caller's collection, newest first; `house` is every profile's (admins only). */
    async list(profile: Profile, scope: 'mine' | 'house' = 'mine'): Promise<CollectionItem[]> {
      const house = scope === 'house' && profile.role === 'admin';
      await settle(house ? null : profile.id);
      if (!house) return stores.collection.list(profile.id);
      // Whose each row is, by the profile's Jellyfin name (stored on every signed-in call).
      const names = new Map(stores.profiles.list().map((p) => [p.id, p.name]));
      return stores.collection.listHouse().map((row) => {
        const name = names.get(row.profile);
        return name ? { ...row, profileName: name } : row;
      });
    },

    /**
     * Files an item the server already has in the caller's collection: one row, nothing fetched.
     * Idempotent. The item is looked up with the caller's own token, so a profile files only what
     * Jellyfin lets it play, and its title and artist are Jellyfin's, never the client's.
     */
    async add(profile: Profile, token: string, itemId: string): Promise<AddResult> {
      const held = stores.collection.list(profile.id).find((c) => c.item === itemId);
      if (held) return { kind: 'already', item: held };
      const found = await library.item(token, itemId);
      if (!found) return { kind: 'not_in_library' };
      const kind = kindOf(found);
      if (!kind) return { kind: 'not_music' };
      const hit = toHit(found);
      const artist = kind === 'artist' ? found.Name : (hit.artist ?? found.Name);
      // A song Discover fetched that someone now keeps: the 14-day clean-up leaves it alone.
      if (kind === 'track')
        for (const r of stores.requests.listByOrigin('discover'))
          if (sameItem({ kind: 'track', title: found.Name, artist }, r))
            stores.requests.setOrigin(r.id, 'discover-kept');
      const item = stores.collection.add({
        profile: profile.id,
        item: found.Id,
        kind,
        title: found.Name,
        artist,
        ...(kind === 'track' && hit.album ? { album: hit.album } : {}),
        addedBy: profile.id,
        source: 'add',
      });
      return { kind: 'added', item };
    },

    /**
     * Who else brought each item onto the server (F87): names only, and only for items the
     * caller's own Jellyfin account lists (the library is the whole house's; a library hidden from
     * this profile stays hidden). What is still on its way stays on the asker's list. Jellyfin
     * away answers none.
     */
    async addedBy(profile: Profile, token: string): Promise<AddedBy[]> {
      const all = stores.collection.addedBy(profile.id);
      if (all.length === 0 || !library.configured) return [];
      const seen = await library
        .visible(
          token,
          all.map((a) => a.item),
        )
        .catch(() => new Set<string>());
      return all.filter((a) => seen.has(a.item));
    },

    /** Takes the item out of the caller's collection; the file and everyone else's rows stay. */
    remove(profile: Profile, id: number): CollectionItem | undefined {
      return stores.collection.remove(id, profile.id);
    },
  };
}

export type CollectionService = ReturnType<typeof createCollectionService>;
