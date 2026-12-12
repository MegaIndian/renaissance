/**
 * Is the player bar controlling another Jellyfin app (F57, ADR 0030)? The control itself lives in a
 * lazy chunk (`components/remote`); the bar reads only this flag to swap in the remote bar.
 */
import { createStore } from '@renaissance/core';

export const remoteModeStore = createStore(false);
