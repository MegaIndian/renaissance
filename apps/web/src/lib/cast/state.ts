import { createStore } from '@renaissance/core';

/** Casting as the button shows it: off, choosing or connecting to a TV, or on with its name. */
export interface CastState {
  status: 'off' | 'connecting' | 'on';
  device: string | null;
}

export const castStore = createStore<CastState>({ status: 'off', device: null });
