import type { DatabaseSync } from 'node:sqlite';

import { cacheStore } from './cache.js';
import { collectionStore } from './collection.js';
import { openDatabase } from './database.js';
import { errorLog } from './errors.js';
import { hiddenItems } from '../discover/hidden.js';
import { profileStore } from './profiles.js';
import { requestStore } from './requests.js';

/**
 * The household database's stores. The schema (database.ts) also holds the rules and usage
 * tables; their stores arrive with F80 and F76.
 */
export interface Stores {
  db: DatabaseSync;
  profiles: ReturnType<typeof profileStore>;
  requests: ReturnType<typeof requestStore>;
  /** Per-profile collections (F86). */
  collection: ReturnType<typeof collectionStore>;
  cache: ReturnType<typeof cacheStore>;
  /** Artists turned down on Discover (F88). */
  hidden: ReturnType<typeof hiddenItems>;
  /** Problems the player reported and the hub's own warnings and errors. */
  errors: ReturnType<typeof errorLog>;
  close(): void;
}

export function createStores(path: string): Stores {
  const db = openDatabase(path);
  return {
    db,
    profiles: profileStore(db),
    requests: requestStore(db),
    collection: collectionStore(db),
    cache: cacheStore(db),
    hidden: hiddenItems(db),
    errors: errorLog(db),
    close: () => db.close(),
  };
}

export { DatabaseUnavailableError, migrations, migrate, openDatabase } from './database.js';
export { PLACEHOLDER_PREFIX } from './collection.js';
export type { CollectionStore } from './collection.js';
export { lastRequestedAt } from './requests.js';
export type { RequestUpdate } from './requests.js';
