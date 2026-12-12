/**
 * Per-profile collections (F86, ADR 0009 point 2): which Jellyfin items each profile holds and how
 * each got there. One row per profile and item; the file itself is on the server once, whoever
 * asked for it. Jellyfin stays the source of truth for the files and their details: the title and
 * artist kept here are what the row said when it was filed, for the house list and the logs.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { AddedBy, CollectionItem, CollectionKind, CollectionSource } from '@renaissance/core';

import type { NewCollectionItem } from '../contracts.js';

interface Row {
  id: number;
  profile: string;
  item: string;
  kind: CollectionKind;
  title: string;
  artist: string;
  album: string | null;
  added_by: string;
  added_at: string;
  source: CollectionSource;
}

const toItem = (r: Row): CollectionItem => ({
  id: r.id,
  profile: r.profile,
  item: r.item,
  kind: r.kind,
  title: r.title,
  artist: r.artist,
  ...(r.album === null ? {} : { album: r.album }),
  addedBy: r.added_by,
  addedAt: r.added_at,
  source: r.source,
});

/** The catalogue id a Ready request is filed under until Jellyfin lists the item. */
export const PLACEHOLDER_PREFIX = 'mb:';

export function collectionStore(db: DatabaseSync, now: () => Date = () => new Date()) {
  // A second add of the same item keeps the first row (its source and date): idempotent.
  const insert = db.prepare(`
    INSERT INTO collection (profile, item, kind, title, artist, album, added_by, added_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (profile, item) DO NOTHING
  `);
  const byItem = db.prepare('SELECT * FROM collection WHERE profile = ? AND item = ?');
  const byProfile = db.prepare('SELECT * FROM collection WHERE profile = ? ORDER BY id DESC');
  const house = db.prepare('SELECT * FROM collection ORDER BY id DESC');
  const byId = db.prepare('SELECT * FROM collection WHERE id = ?');
  const remove = db.prepare('DELETE FROM collection WHERE id = ? AND profile = ? RETURNING *');
  const placeholders = db.prepare(
    `SELECT * FROM collection WHERE item LIKE '${PLACEHOLDER_PREFIX}%' AND (? IS NULL OR profile = ?) AND id > ? ORDER BY id LIMIT ?`,
  );
  // A Ready row's `added_by` is the asker, on the watchers' rows too, so any row filed under the
  // Jellyfin id names them, whoever's placeholder resolved first or was removed. The oldest such
  // row per item stands; the name is the one the profile has now.
  const arrivals = db.prepare(`
    SELECT c.item AS item, p.name AS name FROM collection c JOIN profiles p ON p.id = c.added_by
    WHERE c.source = 'request' AND c.item NOT LIKE '${PLACEHOLDER_PREFIX}%'
      AND c.id = (SELECT MIN(f.id) FROM collection f WHERE f.item = c.item AND f.source = 'request')
      AND c.added_by <> ?
    ORDER BY c.id DESC
  `);
  const swap = db.prepare('UPDATE OR IGNORE collection SET item = ? WHERE id = ?');
  const drop = db.prepare('DELETE FROM collection WHERE id = ?');

  return {
    /** Idempotent: adding what the profile already holds returns the row it has. */
    add(input: NewCollectionItem): CollectionItem {
      insert.run(
        input.profile,
        input.item,
        input.kind,
        input.title,
        input.artist,
        input.album ?? null,
        input.addedBy,
        now().toISOString(),
        input.source,
      );
      return toItem(byItem.get(input.profile, input.item) as unknown as Row);
    },
    /** Whether the profile holds this item. */
    has(profile: string, item: string): boolean {
      return byItem.get(profile, item) !== undefined;
    },
    /** The profile's collection, newest first. */
    list(profile: string): CollectionItem[] {
      return (byProfile.all(profile) as unknown as Row[]).map(toItem);
    },
    /** Every profile's, newest first (admins only; the route checks the role). */
    listHouse(): CollectionItem[] {
      return (house.all() as unknown as Row[]).map(toItem);
    },
    get(id: number): CollectionItem | undefined {
      const row = byId.get(id) as unknown as Row | undefined;
      return row ? toItem(row) : undefined;
    },
    /** Takes an item out of this profile's collection only; the file stays on the server. */
    remove(id: number, profile: string): CollectionItem | undefined {
      const row = remove.get(id, profile) as unknown as Row | undefined;
      return row ? toItem(row) : undefined;
    },
    /**
     * Who brought each item onto the server with a request (F87): the asker its Ready was filed
     * for, by name, leaving out the items `viewer` brought in.
     */
    addedBy(viewer: string): AddedBy[] {
      return arrivals.all(viewer) as unknown as AddedBy[];
    },
    /** Placeholder rows after row `after` (0 for the first), oldest first. */
    placeholders(profile: string | null, limit: number, after = 0): CollectionItem[] {
      return (placeholders.all(profile, profile, after, limit) as unknown as Row[]).map(toItem);
    },
    /**
     * Files a placeholder row under the Jellyfin id it now has. When the profile already holds that
     * id (added by hand in the meantime) the placeholder goes and the older row stands.
     */
    resolve(id: number, item: string): CollectionItem | undefined {
      const changed = swap.run(item, id).changes;
      if (Number(changed) === 0) {
        drop.run(id);
        return undefined;
      }
      return this.get(id);
    },
  };
}

export type CollectionStore = ReturnType<typeof collectionStore>;
