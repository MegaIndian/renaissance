/**
 * Requests as the routes and the search box see them (F61): create (with the "already on the
 * server" short-circuit and a guard against the same song twice), list the caller's, cancel,
 * retry. The pipeline runner does the fetching. Who sees what goes through `RequestAccess` and
 * the "already here" entry through `CollectionSink` (contracts.ts).
 */
import type { AlreadyHere, MusicRequest, NewRequest, Profile } from '@renaissance/core';
import type {
  RequestBatch,
  RequestBatchResult,
  RequestSource,
} from '@renaissance/core/request-batch';

import { ownerAccess, transientCollection } from '../contracts.js';
import type { CollectionSink, RequestAccess } from '../contracts.js';
import type { Stores } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import { ACTIVE_STATUSES } from '../fetch/pipeline.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import { normalize } from '../text.js';
import type { ImportPlaylists } from './playlists.js';
import { forViewer } from './viewer.js';

/** Library lookups a batch runs at once: Jellyfin answers a handful in parallel without strain. */
export const LOOKUPS_AT_ONCE = 4;

/** `fn` over every item, at most `limit` at a time; answers in the items' order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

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
  // An ISRC names one recording: the same one is the same song whatever the words say.
  if (a.kind === 'track' && a.isrc && b.isrc && a.isrc === b.isrc) return true;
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
  /** Moves a queued background request ahead of the other background ones (a person asked). */
  promote?: (id: string) => void;
  /** Called when an album request is cancelled, so Lidarr stops looking; returns a detail line. */
  abandon?: (request: MusicRequest) => Promise<string | undefined>;
  /** Where an import's songs go when they are Ready, and a song already here goes at once (F62). */
  playlists?: ImportPlaylists;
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

  type Found = Awaited<ReturnType<JellyfinLibrary['find']>>;

  /** Is it on the server already? A lookup that fails counts as no. */
  function lookup(input: NewRequest): Promise<Found> {
    const findInput: Parameters<JellyfinLibrary['find']>[0] = {
      kind: input.kind,
      title: input.title,
      artist: input.artist,
    };
    if (input.recordingId) findInput.recordingId = input.recordingId;
    if (input.releaseGroupId) findInput.releaseGroupId = input.releaseGroupId;
    return library.find(findInput).catch(() => undefined);
  }

  /**
   * What a create does once the lookup has answered: synchronous from here on, so a batch decides
   * its songs one after another and a song named twice in it is a duplicate of the first.
   */
  function decide(
    profile: Profile,
    input: NewRequest,
    found: Found,
    options: { origin?: 'discover'; source?: RequestSource },
  ): CreateResult {
    const discover = options.origin === 'discover';
    const source = options.source;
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
        source: source ? 'import' : 'add',
      });
      if (source?.playlistId && input.kind === 'track')
        void deps.playlists?.addNow(
          { profile: profile.id, playlistId: source.playlistId },
          found.item.Id,
        );
      return { kind: 'already', already: { alreadyHere: true, item } };
    }
    const link = (id: string): void => {
      if (source) stores.requests.linkImport(id, profile.id, source, new Date(now()));
    };
    const duplicate = activeDuplicate(input);
    if (duplicate && discover) return { kind: 'duplicate', request: duplicate };
    if (duplicate?.origin === 'discover') {
      // A person asks for a song Discover is already fetching: it becomes their ask, ahead of
      // the other background songs.
      stores.requests.setOrigin(duplicate.id, null);
      deps.promote?.(duplicate.id);
      if (duplicate.requestedBy === profile.id) {
        link(duplicate.id);
        const mine = stores.requests.get(duplicate.id) ?? duplicate;
        bus.publish(profile.id, { type: 'request', request: mine });
        return { kind: 'duplicate', request: mine };
      }
    }
    if (duplicate) {
      link(duplicate.id);
      const watched = stores.requests.watch(duplicate.id, profile.id) ?? duplicate;
      // The asker hears it too when an import now waits on their request (its "From import" line).
      if (watched.requestedBy !== profile.id || source)
        bus.publish(profile.id, { type: 'request', request: watched });
      return { kind: 'duplicate', request: watched };
    }
    const created = stores.requests.create(
      input,
      profile.id,
      new Date(now()),
      discover ? 'discover' : null,
    );
    link(created.id);
    const request = source ? (stores.requests.get(created.id) ?? created) : created;
    bus.publish(profile.id, { type: 'request', request });
    deps.enqueue(request.id, discover ? { background: true } : undefined);
    return { kind: 'request', request };
  }

  return {
    async create(
      profile: Profile,
      input: NewRequest,
      options: { origin?: 'discover' } = {},
    ): Promise<CreateResult> {
      const result = decide(profile, input, await lookup(input), options);
      return result.kind === 'already'
        ? result
        : { ...result, request: forViewer(result.request, profile.id) };
    },

    /**
     * An import's missing songs in one call (F62). The server is asked about every song first, a
     * few at a time; then each is decided in the order sent, so the queue takes them in CSV order
     * and a song named twice is asked for once. Each request is tagged with the import, and Ready
     * puts it into the import's playlist.
     */
    async createBatch(profile: Profile, batch: RequestBatch): Promise<RequestBatchResult[]> {
      const found = await mapLimit(batch.items, LOOKUPS_AT_ONCE, lookup);
      return batch.items.map((input, i): RequestBatchResult => {
        const result = decide(profile, input, found[i], { source: batch.source });
        if (result.kind === 'already') return { kind: 'already', item: result.already.item };
        const request = forViewer(result.request, profile.id);
        if (result.kind === 'duplicate') return { kind: 'onItsWay', request };
        return { kind: 'requested', request };
      });
    },

    /** The caller's own requests and the ones they watch, newest first. */
    list(profile: Profile): MusicRequest[] {
      return stores.requests.listMine(profile.id).map((r) => forViewer(r, profile.id));
    },

    get(profile: Profile, id: string): MusicRequest | undefined {
      const req = stores.requests.get(id);
      return req && access.canSee(profile, req) ? forViewer(req, profile.id) : undefined;
    },

    /** A watcher only sees a request; stopping or retrying it is `RequestAccess.canManage`. */
    owns(profile: Profile, req: MusicRequest): boolean {
      return access.canManage(profile, req);
    },

    /** Runs a failed request again; one that already downloaded its file resumes at the import. */
    retry(profile: Profile, id: string): MusicRequest | 'not_found' | 'not_failed' {
      const req = this.get(profile, id);
      if (!req || !this.owns(profile, req)) return 'not_found';
      if (req.status !== 'failed') return 'not_failed';
      const next = stores.requests.update(id, {
        status: 'requested',
        detail: `Retried by ${profile.name}`,
      })!;
      // The watchers' streams see the retry too, not only the asker's.
      for (const who of [next.requestedBy, ...(next.watchers ?? [])])
        bus.publish(who, { type: 'request', request: next });
      deps.enqueue(next.id);
      return forViewer(next, profile.id);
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
      return forViewer(next, profile.id);
    },
  };
}
export type RequestService = ReturnType<typeof createRequestService>;
