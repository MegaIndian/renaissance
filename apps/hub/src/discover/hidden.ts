import type { DatabaseSync } from 'node:sqlite';

/** Artists a profile turned down on Discover; they never come back (F88). */
export function hiddenArtists(db: DatabaseSync, now: () => Date = () => new Date()) {
  const add = db.prepare(
    'INSERT INTO discover_hidden (profile, artist_id, name, hidden_at) VALUES (?, ?, ?, ?) ON CONFLICT (profile, artist_id) DO NOTHING',
  );
  const list = db.prepare(
    'SELECT artist_id AS artistId, name FROM discover_hidden WHERE profile = ? ORDER BY hidden_at',
  );
  return {
    add(profile: string, artistId: string, name: string): void {
      add.run(profile, artistId, name, now().toISOString());
    },
    list(profile: string): { artistId: string; name: string }[] {
      return list.all(profile) as unknown as { artistId: string; name: string }[];
    },
  };
}
export type HiddenArtists = ReturnType<typeof hiddenArtists>;
