/**
 * Kid-safe (F73): whether the active profile hides songs with an adult parental rating. Set by
 * `profiles.ts` when the profile changes; read where songs reach a screen or the player (the library
 * view in `library.ts`, the server reads in `queries.ts`, the play and queue actions).
 */
import { createStore } from '@renaissance/core';
import { kidSafe } from '@renaissance/core/profiles';

export const kidSafeStore = createStore<boolean>(false);

/** The songs the active profile may see and play. */
export function visibleSongs<T extends { rating?: string | undefined }>(items: readonly T[]): T[] {
  return kidSafe(items, kidSafeStore.get()) as T[];
}
