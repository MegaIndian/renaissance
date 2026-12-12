/**
 * The Requests tab's "Whole house" (F63): who this profile is on the hub (`GET /me`, read once per
 * hub client), and while an admin has the house in view, every profile's requests with their own
 * event stream. Kept apart from `requestsStore`, so the search box never takes someone else's
 * request for this profile's. The hub checks the role on every house call; the role here only
 * decides whether the switch is shown.
 */
import { HubClientError, createStore } from '@renaissance/core';
import type { HubClient, MusicRequest, Profile } from '@renaissance/core';

import { EVENTS_RETRY_MS, putNewer } from './hub';
import { swallow } from './log';

export const meStore = createStore<{ client: HubClient | null; profile: Profile | null }>({
  client: null,
  profile: null,
});

/**
 * Reads the profile for this client once. A failure leaves it unknown (no switch) and forgets the
 * client, so the next time the hub is ready it is read again.
 */
export function loadMe(client: HubClient): void {
  if (meStore.get().client === client) return;
  meStore.set({ client, profile: null });
  void client
    .me()
    .then((profile) => {
      if (meStore.get().client === client) meStore.set({ client, profile });
    })
    .catch((error: unknown) => {
      if (meStore.get().client === client) meStore.set({ client: null, profile: null });
      swallow('hub profile')(error);
    });
}

/** The hub refused (signed out, or no longer an admin): asking again would only be refused again. */
function refused(error: unknown): boolean {
  return error instanceof HubClientError && (error.status === 401 || error.status === 403);
}

export interface HouseState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  requests: ReadonlyMap<string, MusicRequest>;
}

export const houseStore = createStore<HouseState>({ status: 'idle', requests: new Map() });

export function putHouseRequest(request: MusicRequest): void {
  houseStore.set((s) => {
    const requests = putNewer(s.requests, request);
    return requests === s.requests ? s : { ...s, requests };
  });
}

/**
 * Lists the whole house and follows its stream until the returned stop is called; after a drop the
 * list is read again and the stream reopened, as for the caller's own requests. `onReady` hears
 * each request the house stream shows turning Ready, once, (F87: an admin in Whole house is told about
 * everyone's; the caller's own stream tells everyone else only about theirs).
 */
export function followHouse(
  client: HubClient,
  onReady?: (request: MusicRequest) => void,
): () => void {
  let stopped = false;
  let stopEvents: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const again = (): void => {
    if (!stopped) timer = setTimeout(start, EVENTS_RETRY_MS);
  };
  function start(): void {
    if (houseStore.get().status !== 'ready')
      houseStore.set((s) => ({ ...s, status: s.status === 'failed' ? 'failed' : 'loading' }));
    client.requests('house').then(
      (list) => {
        if (stopped) return;
        houseStore.set({ status: 'ready', requests: new Map(list.map((r) => [r.id, r])) });
        stopEvents?.();
        stopEvents = client.events(
          (event) => {
            // Discover's background songs were not asked for: the house leaves them out.
            if ((event.type !== 'request' && event.type !== 'ready') || event.request.origin)
              return;
            const before = houseStore.get().requests.get(event.request.id);
            putHouseRequest(event.request);
            // The `request` copy of the change comes before the `ready` one: the first says it.
            if (event.request.status === 'ready' && before?.status !== 'ready')
              onReady?.(event.request);
          },
          (error) => {
            stopEvents = null;
            if (refused(error)) houseStore.set((s) => ({ ...s, status: 'failed' }));
            else again();
          },
          'house',
        );
      },
      (error: unknown) => {
        if (stopped) return;
        houseStore.set((s) => ({ ...s, status: 'failed' }));
        if (!refused(error)) again();
      },
    );
  }
  start();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    stopEvents?.();
  };
}

/**
 * Whether this profile asked for the request or joined it: its own stream already says "Ready", so
 * the whole house's must not say it twice.
 */
export function askedBy(request: MusicRequest, userId: string | null): boolean {
  return !!userId && (request.requestedBy === userId || !!request.watchers?.includes(userId));
}

export type RequestScope = 'mine' | 'house';

const SCOPE_KEY = 'renaissance.requests.scope';

/** The Mine / Whole house choice this profile made last on this device; Mine when none. */
export function savedScope(userId: string | null): RequestScope {
  if (!userId) return 'mine';
  try {
    return localStorage.getItem(`${SCOPE_KEY}.${userId}`) === 'house' ? 'house' : 'mine';
  } catch {
    return 'mine';
  }
}

/** Remembers the choice for this profile, so a reload opens the same list. */
export function saveScope(userId: string | null, scope: RequestScope): void {
  if (!userId) return;
  try {
    localStorage.setItem(`${SCOPE_KEY}.${userId}`, scope);
  } catch {
    /* private window: the choice lasts the visit */
  }
}

/** Tests: forget the profile and the house. */
export function resetHouseForTests(): void {
  meStore.set({ client: null, profile: null });
  houseStore.set({ status: 'idle', requests: new Map() });
}
