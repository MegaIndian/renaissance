import type { DatabaseSync } from 'node:sqlite';

import type { NowPlayingInput, NowPlayingPosition } from '@renaissance/core';

export interface StoredNowPlaying extends NowPlayingInput {
  at: string;
}

/**
 * What each profile is listening to (one row each): the device that holds the session, its queue,
 * the second and whether it plays. Kept so the next device opened picks up where this one is.
 */
export function nowPlayingStore(db: DatabaseSync, now: () => Date = () => new Date()) {
  const read = db.prepare('SELECT state, at FROM now_playing WHERE profile = ?');
  const write = db.prepare(
    `INSERT INTO now_playing (profile, device, state, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (profile) DO UPDATE SET device = excluded.device, state = excluded.state, at = excluded.at`,
  );
  const get = (profile: string): StoredNowPlaying | undefined => {
    const row = read.get(profile) as { state: string; at: string } | undefined;
    if (!row) return undefined;
    try {
      return { ...(JSON.parse(row.state) as NowPlayingInput), at: row.at };
    } catch {
      return undefined;
    }
  };
  /** The device takes the session with this state. */
  const set = (profile: string, input: NowPlayingInput): StoredNowPlaying => {
    const at = now().toISOString();
    write.run(profile, input.device, JSON.stringify(input), at);
    return { ...input, at };
  };
  return {
    get,
    set,
    /**
     * The position and play state, only from the device that holds the session: a device another
     * one took over from gets `undefined` and does not write over it.
     */
    move(profile: string, input: NowPlayingPosition): StoredNowPlaying | undefined {
      const current = get(profile);
      if (!current || current.device !== input.device) return undefined;
      const { queue, device, deviceName } = current;
      return set(profile, {
        device,
        ...(deviceName ? { deviceName } : {}),
        queue,
        position: input.position,
        playing: input.playing,
      });
    },
  };
}
export type NowPlayingStore = ReturnType<typeof nowPlayingStore>;
