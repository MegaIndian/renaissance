import type { DatabaseSync } from 'node:sqlite';

import { cacheStore } from './cache.js';
import { openDatabase } from './database.js';
import { errorLog } from './errors.js';
import { hiddenItems } from '../discover/hidden.js';
import { nowPlayingStore } from './now-playing.js';
import { profileStore } from './profiles.js';
import { requestStore } from './requests.js';

/**
 * The household database's stores that F61 uses. The schema (database.ts) also holds the
 * collection, rules and usage tables; their stores arrive with F86, F80 and F76.
 */
export interface Stores {
  db: DatabaseSync;
  profiles: ReturnType<typeof profileStore>;
  requests: ReturnType<typeof requestStore>;
  cache: ReturnType<typeof cacheStore>;
  /** Artists turned down on Discover (F88). */
  hidden: ReturnType<typeof hiddenItems>;
  /** Problems the player reported and the hub's own warnings and errors. */
  errors: ReturnType<typeof errorLog>;
  /** What each profile is listening to, for the next device opened. */
  nowPlaying: ReturnType<typeof nowPlayingStore>;
  close(): void;
}

export function createStores(path: string): Stores {
  const db = openDatabase(path);
  return {
    db,
    profiles: profileStore(db),
    requests: requestStore(db),
    cache: cacheStore(db),
    hidden: hiddenItems(db),
    errors: errorLog(db),
    nowPlaying: nowPlayingStore(db),
    close: () => db.close(),
  };
}

export { DatabaseUnavailableError, migrations, migrate, openDatabase } from './database.js';
export { lastRequestedAt } from './requests.js';
export type { RequestUpdate } from './requests.js';
