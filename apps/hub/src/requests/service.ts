/**
 * Requests as the routes and the search box see them (F61, F63): create (with the "already on
 * the server" short-circuit and a guard against the same song twice), list the caller's (or, for an
 * admin, the whole house's), cancel, retry a failed or cancelled one. The pipeline runner does the fetching. Who sees what goes through `RequestAccess` and
 * the "already here" entry through `CollectionSink` (contracts.ts).
 */
import type { AlreadyHere, MusicRequest, NewRequest, Profile } from '@renaissance/core';

import { ownerAccess, transientCollection } from '../contracts.js';
import type { CollectionSink, RequestAccess } from '../contracts.js';
import type { Stores } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { ACTIVE_STATUSES } from '../fetch/pipeline.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import { normalize } from '../text.js';

/** Whose requests a list is: the caller's, or (admins only) every profile's. */
export type RequestScope = 'mine' | 'house';

export type CreateResult =
  | { kind: 'request'; request: MusicRequest }
  /**
   * The same song or album is already being fetched (by anyone in the house); the caller is now a
   * watcher of that request, so Ready and the item reach them too.
   */
  | { kind: 'duplicate'; request: MusicRequest }
  | { kind: 'already'; already: AlreadyHere };

/** The same recording or release group, or the same title and artist when there are no ids. */
export function sameItem(a: NewRequest, b: MusicRequest): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'track' && a.recordingId && b.recordingId) return a.recordingId === b.recordingId;
  if (a.kind === 'album' && a.releaseGroupId && b.releaseGroupId)
    return a.releaseGroupId === b.releaseGroupId;
  return normalize(a.title) === normalize(b.title) && normalize(a.artist) === normalize(b.artist);
}

export function createRequestService(deps: {
  stores: Stores;
  /** Where an item already on the server is filed (F86 seam; default: not stored). */
  collection?: CollectionSink;
  access?: RequestAccess;
  library: JellyfinLibrary;
  bus: EventBus;
  enqueue: (id: string, options?: { background?: boolean }) => void;
  /** True while the pipeline is still running this request (a cancel it has not reached yet). */
  isRunning?: (id: string) => boolean;
  /** Moves a queued background request ahead of the other background ones (a person asked). */
  promote?: (id: string) => void;
  /** Called when an album request is cancelled, so Lidarr stops looking; returns a detail line. */
  abandon?: (request: MusicRequest) => Promise<string | undefined>;
  /** The clock a new request's createdAt comes from; tests pass the same one as discoverJobs. */
  now?: () => number;
}) {
  const { stores, library, bus } = deps;
  const now = deps.now ?? Date.now;
  const access = deps.access ?? ownerAccess;
  const collection = deps.collection ?? transientCollection();

  function activeDuplicate(input: NewRequest): MusicRequest | undefined {
    for (const status of ACTIVE_STATUSES) {
      const found = stores.requests.listByStatus(status).find((r) => sameItem(input, r));
      if (found) return found;
    }
    return undefined;
  }

  return {
    async create(
      profile: Profile,
      input: NewRequest,
      options: { origin?: 'discover' } = {},
    ): Promise<CreateResult> {
      const discover = options.origin === 'discover';
      const findInput: Parameters<JellyfinLibrary['find']>[0] = {
        kind: input.kind,
        title: input.title,
        artist: input.artist,
      };
      if (input.recordingId) findInput.recordingId = input.recordingId;
      if (input.releaseGroupId) findInput.releaseGroupId = input.releaseGroupId;
      const found = await library.find(findInput).catch(() => undefined);
      if (found && discover) {
        // Discover never files anything in a collection: the song was not asked for.
        const item = {
          id: 0,
          profile: profile.id,
          item: found.item.Id,
          kind: input.kind,
          title: found.item.Name,
          artist: found.hit.artist ?? input.artist,
          addedBy: profile.id,
          addedAt: new Date().toISOString(),
          source: 'add' as const,
        };
        return { kind: 'already', already: { alreadyHere: true, item } };
      }
      if (found) {
        // A person adding a song Discover fetched keeps it: the 14-day clean-up leaves it alone.
        for (const r of stores.requests.listByOrigin('discover'))
          if (sameItem(input, r)) stores.requests.setOrigin(r.id, 'discover-kept');
        const item = collection.add({
          profile: profile.id,
          item: found.item.Id,
          kind: input.kind,
          title: found.item.Name,
          artist: found.hit.artist ?? input.artist,
          ...(found.hit.album ? { album: found.hit.album } : {}),
          addedBy: profile.id,
          source: 'add',
        });
        return { kind: 'already', already: { alreadyHere: true, item } };
      }
      const duplicate = activeDuplicate(input);
      if (duplicate && discover) return { kind: 'duplicate', request: duplicate };
      if (duplicate?.origin === 'discover') {
        // A person asks for a song Discover is already fetching: it becomes their ask, ahead of
        // the other background songs.
        const mine = stores.requests.setOrigin(duplicate.id, null) ?? duplicate;
        deps.promote?.(duplicate.id);
        if (mine.requestedBy === profile.id) {
          bus.publish(profile.id, { type: 'request', request: mine });
          return { kind: 'duplicate', request: mine };
        }
      }
      if (duplicate) {
        const watched = stores.requests.watch(duplicate.id, profile.id) ?? duplicate;
        if (watched.requestedBy !== profile.id)
          bus.publish(profile.id, { type: 'request', request: watched });
        return { kind: 'duplicate', request: watched };
      }
      const request = stores.requests.create(
        input,
        profile.id,
        new Date(now()),
        discover ? 'discover' : null,
      );
      bus.publish(profile.id, { type: 'request', request });
      deps.enqueue(request.id, discover ? { background: true } : undefined);
      return { kind: 'request', request };
    },

    /**
     * The caller's own requests and the ones they watch, newest first; `house` is every profile's,
     * for an admin only. The role is the token's: a member asking for the house gets their own.
     */
    list(profile: Profile, scope: RequestScope = 'mine'): MusicRequest[] {
      return scope === 'house' && profile.role === 'admin'
        ? stores.requests.listHouse()
        : stores.requests.listMine(profile.id);
    },

    get(profile: Profile, id: string): MusicRequest | undefined {
      const req = stores.requests.get(id);
      return req && access.canSee(profile, req) ? req : undefined;
    },

    /** A watcher only sees a request; stopping or retrying it is `RequestAccess.canManage`. */
    owns(profile: Profile, req: MusicRequest): boolean {
      return access.canManage(profile, req);
    },

    /**
     * Runs a failed or cancelled request again; one that already downloaded its file resumes at the
     * import. When the same song is already on its way again (asked for after the cancel), the
     * caller watches that one instead of starting a second fetch.
     */
    retry(
      profile: Profile,
      id: string,
    ): MusicRequest | 'not_found' | 'not_failed' | 'still_stopping' {
      const req = this.get(profile, id);
      if (!req || !this.owns(profile, req)) return 'not_found';
      if (req.status !== 'failed' && req.status !== 'cancelled') return 'not_failed';
      // Cancelled mid-search: the old run stops at its next check; running again before that would
      // let it carry on (it only stops on `cancelled`) next to the new run.
      if (deps.isRunning?.(id)) return 'still_stopping';
      const duplicate = activeDuplicate(req);
      if (duplicate && duplicate.id !== req.id) {
        // The people this request was for (an admin may be retrying it for them) watch the one
        // already on its way, and hear about it. One Discover is fetching becomes an ask, so Ready
        // files it for them and the clean-up leaves it alone.
        let watched = duplicate;
        if (duplicate.origin === 'discover') {
          watched = stores.requests.setOrigin(duplicate.id, null) ?? duplicate;
          deps.promote?.(duplicate.id);
        }
        for (const who of [req.requestedBy, ...(req.watchers ?? [])])
          watched = stores.requests.watch(duplicate.id, who) ?? watched;
        for (const who of [req.requestedBy, ...(req.watchers ?? [])])
          if (who !== watched.requestedBy) bus.publish(who, { type: 'request', request: watched });
        return watched;
      }
      const next = stores.requests.update(id, {
        status: 'requested',
        detail: `Retried by ${profile.name}`,
      })!;
      // The watchers' streams see the retry too, not only the asker's.
      for (const who of [next.requestedBy, ...(next.watchers ?? [])])
        bus.publish(who, { type: 'request', request: next });
      deps.enqueue(next.id);
      return next;
    },

    /**
     * Stops a request that has not started downloading; the undo of a request action. The row
     * becomes `cancelled` (its own status: nothing failed), and an album is unmonitored in Lidarr.
     * The write is conditional: a poll or a step that finished while Lidarr was being told wins,
     * and the answer is `too_late`.
     */
    async cancel(
      profile: Profile,
      id: string,
    ): Promise<MusicRequest | 'not_found' | 'too_late' | 'not_active'> {
      const req = this.get(profile, id);
      if (!req || !this.owns(profile, req)) return 'not_found';
      // Cancelling twice is fine (the undo button pressed again); a finished one has nothing to stop.
      if (req.status === 'cancelled') return req;
      if (req.status === 'ready' || req.status === 'failed') return 'not_active';
      if (req.status !== 'requested' && req.status !== 'finding') return 'too_late';
      const note = req.kind === 'album' ? await deps.abandon?.(req) : undefined;
      const next = stores.requests.cancel(
        id,
        `Cancelled by ${profile.name}${note ? `; ${note}` : ''}`,
      );
      if (!next) {
        const now = stores.requests.get(id);
        if (!now) return 'not_found';
        return now.status === 'ready' || now.status === 'failed' ? 'not_active' : 'too_late';
      }
      for (const who of [next.requestedBy, ...(next.watchers ?? [])])
        bus.publish(who, { type: 'request', request: next });
      return next;
    },
  };
}
export type RequestService = ReturnType<typeof createRequestService>;
