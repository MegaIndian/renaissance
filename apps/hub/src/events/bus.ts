/**
 * The push channel (F61, F63): request status changes and "Ready" go to the profile that asked, to
 * the profiles watching the request, and to admins following the whole house; a late catalogue
 * answer goes to the typist alone. In memory; a reconnecting app lists `/requests` to catch up.
 * A profile's own stream never names the other profiles watching a request (F87, `viewedBy`).
 */
import type { HubEvent } from '@renaissance/core';

import { viewedBy } from '../requests/view.js';

export type Listener = (event: HubEvent) => void;

export function createEventBus() {
  const mine = new Map<string, Set<Listener>>();
  const house = new Set<Listener>();
  /**
   * One change is published once per asker and watcher (a `request`, then a `ready`, for each);
   * the house streams get it once. The last few changes are remembered, not only the last one.
   */
  const recentHouse: string[] = [];
  return {
    /** Every request change in the house (an admin's "Whole house"); the route checks the role. */
    subscribeHouse(listener: Listener): () => void {
      house.add(listener);
      return () => void house.delete(listener);
    },
    subscribe(profile: string, listener: Listener): () => void {
      const set = mine.get(profile) ?? new Set<Listener>();
      set.add(listener);
      mine.set(profile, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) mine.delete(profile);
      };
    },
    publish(profile: string, event: HubEvent): void {
      const listeners = mine.get(profile);
      if (listeners) {
        const own =
          event.type === 'request' || event.type === 'ready'
            ? { ...event, request: viewedBy(profile, event.request) }
            : event;
        for (const l of listeners) l(own);
      }
      if (event.type !== 'request' && event.type !== 'ready') return;
      const r = event.request;
      // Discover's background songs were not asked for: the house list leaves them out, so does
      // its stream (a person asking for one clears its origin first).
      if (r.origin) return;
      const key = [event.type, r.id, r.status, r.updatedAt, r.origin, r.watchers?.join()].join('|');
      if (recentHouse.includes(key)) return;
      recentHouse.push(key);
      if (recentHouse.length > 16) recentHouse.shift();
      for (const l of house) l(event);
    },
    /** Keepalives for every open stream. */
    ping(now = new Date()): void {
      const event: HubEvent = { type: 'ping', at: now.toISOString() };
      for (const set of mine.values()) for (const l of set) l(event);
      for (const l of house) l(event);
    },
    size(): number {
      let n = 0;
      for (const set of mine.values()) n += set.size;
      return n + house.size;
    },
  };
}
export type EventBus = ReturnType<typeof createEventBus>;
