import type { DatabaseSync } from 'node:sqlite';

import { cacheStore } from './cache.js';
import { openDatabase } from './database.js';
import { errorLog } from './errors.js';
import { hiddenItems } from '../discover/hidden.js';
import { profileStore } from './profiles.js';
import { requestStore } from './requests.js';
import { ruleStore } from './rules.js';
import { usageStore } from './usage.js';

/**
 * The household database's stores. The schema (database.ts) also holds the collection table; its
 * store arrives with F86.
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
  /** Standing preferences in a person's words (F80); the Ask bar's `set_rule` writes them. */
  rules: ReturnType<typeof ruleStore>;
  /** Model tokens and cost per profile per day, for the budget (F76). */
  usage: ReturnType<typeof usageStore>;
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
    rules: ruleStore(db),
    usage: usageStore(db),
    close: () => db.close(),
  };
}

export { DatabaseUnavailableError, migrations, migrate, openDatabase } from './database.js';
export { lastRequestedAt } from './requests.js';
export type { RequestUpdate } from './requests.js';
