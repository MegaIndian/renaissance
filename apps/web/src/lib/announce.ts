/**
 * One polite live region for what changes without the user's eyes on it (F68): the song that just
 * started, the volume a shortcut set. Toasts have their own region (`Toast`). The same sentence twice
 * in a row is still read, because the store carries a counter beside it.
 */
import { createStore } from '@renaissance/core';

export interface Announcement {
  id: number;
  message: string;
}

export const announcementStore = createStore<Announcement | null>(null);

let counter = 0;

export function announce(message: string): void {
  if (!message) return;
  announcementStore.set({ id: ++counter, message });
}
