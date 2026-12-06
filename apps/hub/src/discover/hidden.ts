import type { DatabaseSync } from 'node:sqlite';

/**
 * Songs a profile turned down on Discover (`dz:track:<id>`); they never come back (F88). The
 * column is still called `artist_id`: rows from before 2026-12-06 hold `dz:artist:<id>` and keep
 * that artist's songs out, as they were asked to.
 */
export function hiddenItems(db: DatabaseSync, now: () => Date = () => new Date()) {
  const add = db.prepare(
    'INSERT INTO discover_hidden (profile, artist_id, name, hidden_at) VALUES (?, ?, ?, ?) ON CONFLICT (profile, artist_id) DO NOTHING',
  );
  const list = db.prepare(
    'SELECT artist_id AS id, name FROM discover_hidden WHERE profile = ? ORDER BY hidden_at',
  );
  return {
    add(profile: string, id: string, name: string): void {
      add.run(profile, id, name, now().toISOString());
    },
    list(profile: string): { id: string; name: string }[] {
      return list.all(profile) as unknown as { id: string; name: string }[];
    },
  };
}
export type HiddenItems = ReturnType<typeof hiddenItems>;
