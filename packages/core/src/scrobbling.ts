/**
 * `@renaissance/core/scrobble` (F60): the scrobble rule, its shapes and the hub calls, as their own
 * entry so the web shell, which imports the main entry, never carries them.
 */
export * from './scrobble';
export { scrobbleClient } from './scrobble-client';
export type { ScrobbleClient } from './scrobble-client';
