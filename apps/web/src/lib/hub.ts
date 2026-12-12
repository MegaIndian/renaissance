/**
 * The hub for the one search box (F61, ADR 0007 point 4). The hub client is built from the
 * signed-in session: the app sends the Jellyfin token it already holds and the hub turns it into a
 * profile, so there is nothing else to sign in to. Adding a catalogue row is one call; the row then
 * follows its request through the event stream ("on its way", then "Ready"). The person never sees
 * Lidarr or slskd: only these words.
 */
import {
  HubClientError,
  createCollectionCache,
  createHubClient,
  createStore,
  newerRequest,
  normalize,
  plusAction,
} from '@renaissance/core';
import type { Track } from '@renaissance/core';
import type {
  CatalogueAlbum,
  CatalogueSearch,
  CatalogueSong,
  CollectionIndex,
  HubClient,
  HubEvent,
  MusicRequest,
  NewRequest,
} from '@renaissance/core';
import type { TFunction } from 'i18next';

import { playNext, playNow } from './actions';
import { expandedIndex, libraryThrough } from './collection-index';
import { libraryStore, refreshLibrary } from './library';
import { getPlayer, unlockAudio } from './player';
import { setErrorSender } from './errors';
import { playSample, setPreviewHub, stopPreview } from './preview';
import { swallow } from './log';
import { sessionStore } from './session';
import type { SessionState } from './session';
import { toast } from './toast';

/** The hub's address: `VITE_HUB_URL`, else this host on the hub's default port. */
export function hubUrl(): string {
  const fromEnv = import.meta.env['VITE_HUB_URL'] as string | undefined;
  if (fromEnv) return fromEnv;
  return `${window.location.protocol}//${window.location.hostname}:8787`;
}

/**
 * `off`: signed out. `ready`: the hub answered. `unreachable`: no hub at the address (the box is
 * the library search alone). `unauthorized`: the hub refused this Jellyfin token.
 */
export type HubStatus = 'off' | 'ready' | 'unreachable' | 'unauthorized';

export interface HubState {
  client: HubClient | null;
  status: HubStatus;
  /** The signed-in Jellyfin user id; the hub's profile id is the same. */
  userId: string | null;
}

export const hubStore = createStore<HubState>({ client: null, status: 'off', userId: null });
// The error log and fresh sample links go through whichever hub client is signed in.
hubStore.subscribe(({ client }) => {
  setErrorSender(client ? (report) => client.reportErrors(report) : null);
  setPreviewHub(client ? client.url : null);
});

/** Requests this profile can see, by id, as the hub last reported them. */
export const requestsStore = createStore<ReadonlyMap<string, MusicRequest>>(new Map());

/**
 * This profile's collection (F86) as the hub last reported it, plus what this device added since;
 * `index` is `null` until the hub answered (no "+" on library items until then).
 */
export const collectionStore = createCollectionCache();

/**
 * Reads the collection again; a failure keeps what was known. An answer that arrives after a
 * sign-out or a profile switch is dropped, and one that crossed an add or a removal on this device
 * is read again, so neither puts back what is no longer true.
 */
export async function loadCollection(client: HubClient, tries = 2): Promise<void> {
  const before = collectionStore.get();
  try {
    const items = await client.collection();
    if (hubStore.get().client !== client) return;
    if (collectionStore.get() !== before) {
      if (tries > 1) await loadCollection(client, tries - 1);
      return;
    }
    collectionStore.load(items);
  } catch {
    /* an older hub without /collection, or the hub away: the rows offer no instant add */
  }
}

/** A full catalogue answer that arrived on the stream after the typeahead could not wait for it. */
export const lateCatalogueStore = createStore<CatalogueSearch | null>(null);

/** What tapping a catalogue row did, by row id, until a request takes over the wording. */
export type AddState =
  | { kind: 'adding' }
  | { kind: 'requested'; requestId: string }
  /** Someone in the house is already fetching it; this profile now watches that request. */
  | { kind: 'watching'; requestId: string; name: string; mine: boolean }
  /** Already on the server: nothing to fetch, added at once. */
  | { kind: 'already'; mine?: true }
  | { kind: 'failed'; code?: string };

export const addsStore = createStore<ReadonlyMap<string, AddState>>(new Map());

/** A catalogue row, as the box and the search page show it. */
export type CatalogueRow =
  { kind: 'song'; item: CatalogueSong } | { kind: 'album'; item: CatalogueAlbum };

export function rowTitle(row: CatalogueRow): string {
  return row.item.title;
}

/** The request the hub needs for a row: every id the catalogue gave, so nothing is looked up twice. */
export function newRequestFor(row: CatalogueRow): NewRequest {
  if (row.kind === 'album') {
    const a = row.item;
    const input: NewRequest = { kind: 'album', title: a.title, artist: a.artist };
    if (a.releaseGroupId) input.releaseGroupId = a.releaseGroupId;
    if (a.artistId) input.artistId = a.artistId;
    return input;
  }
  const s = row.item;
  const input: NewRequest = { kind: 'track', title: s.title, artist: s.artist };
  if (s.album) input.album = s.album;
  if (s.recordingId) input.recordingId = s.recordingId;
  if (s.releaseGroupId) input.releaseGroupId = s.releaseGroupId;
  if (s.releaseId) input.releaseId = s.releaseId;
  if (s.artistId) input.artistId = s.artistId;
  if (s.duration !== undefined) input.duration = s.duration;
  return input;
}

const ACTIVE = new Set(['requested', 'finding', 'downloading', 'importing']);

/** The request a row stands for: the one its tap made, else one for the same song (after a reload). */
export function requestForRow(
  row: CatalogueRow,
  adds: ReadonlyMap<string, AddState>,
  requests: ReadonlyMap<string, MusicRequest>,
): MusicRequest | undefined {
  const added = adds.get(row.item.id);
  if (added && (added.kind === 'requested' || added.kind === 'watching'))
    return requests.get(added.requestId);
  if (added) return undefined;
  const kind = row.kind === 'album' ? 'album' : 'track';
  const title = normalize(row.item.title);
  const artist = normalize(row.item.artist);
  let best: MusicRequest | undefined;
  for (const r of requests.values()) {
    if (r.kind !== kind || r.status === 'cancelled') continue;
    const sameId =
      row.kind === 'song'
        ? !!row.item.recordingId && r.recordingId === row.item.recordingId
        : !!row.item.releaseGroupId && r.releaseGroupId === row.item.releaseGroupId;
    const sameWords = normalize(r.title) === title && normalize(r.artist) === artist;
    if (!sameId && !sameWords) continue;
    // A live request wins over an old failed one for the same song.
    if (!best || (ACTIVE.has(r.status) && !ACTIVE.has(best.status))) best = r;
  }
  return best;
}

/**
 * What the row says about itself, in one short phrase (DESIGN.md rule 9): nothing before a tap,
 * then adding, on its way (with the step and a percentage or song count), Ready, already here, or
 * why it could not be added.
 */
export type RowStatus =
  | { kind: 'none' }
  | { kind: 'adding' }
  | { kind: 'onItsWay'; request: MusicRequest; watching?: { name: string; mine: boolean } }
  | { kind: 'ready'; request?: MusicRequest }
  /** On the server; `mine` when it is in this profile's collection too (F86). */
  | { kind: 'already'; mine?: boolean }
  | { kind: 'failed'; request?: MusicRequest; code?: string };

export function rowStatus(
  row: CatalogueRow,
  adds: ReadonlyMap<string, AddState>,
  requests: ReadonlyMap<string, MusicRequest>,
  index: CollectionIndex | null = expandedIndex(collectionStore.get().index),
): RowStatus {
  const through = libraryThrough(row.item.libraryId);
  const added = adds.get(row.item.id);
  if (added?.kind === 'adding') return { kind: 'adding' };
  // Taken out of the collection since (on another screen): the row offers its "+" again.
  const removed =
    added?.kind === 'already' && plusAction(row.item.libraryId, index, through) === 'add';
  if (added?.kind === 'already' && !removed) return { kind: 'already', mine: !!added.mine };
  if (added?.kind === 'failed')
    return added.code ? { kind: 'failed', code: added.code } : { kind: 'failed' };
  const request = requestForRow(row, adds, requests);
  if (!request) {
    // One "+" (F86): on the server and not this profile's is an instant add; not on the server is
    // a request; the collection still unknown keeps the plain "in your library".
    const plus = plusAction(row.item.libraryId, index, through);
    if (plus === 'mine') return { kind: 'already', mine: true };
    if (plus === 'unknown') return { kind: 'already' };
    return { kind: 'none' };
  }
  if (request.status === 'ready') return { kind: 'ready', request };
  if (request.status === 'failed') return { kind: 'failed', request };
  if (request.status === 'cancelled') return { kind: 'none' };
  const watching = added?.kind === 'watching' ? { name: added.name, mine: added.mine } : undefined;
  return watching ? { kind: 'onItsWay', request, watching } : { kind: 'onItsWay', request };
}

/** The phrase for a row's status; empty when there is nothing to say. */
export function rowStatusText(status: RowStatus, t: TFunction): string {
  switch (status.kind) {
    case 'none':
      return '';
    case 'adding':
      return t('catalogue.adding');
    case 'already':
      return status.mine ? t('catalogue.mine') : t('catalogue.already');
    case 'ready':
      return t('catalogue.ready');
    case 'failed':
      return status.code === 'offline' || status.code === 'http_error'
        ? t('catalogue.hubAway')
        : status.request?.reason === 'not_configured'
          ? t('catalogue.notConfigured')
          : t('catalogue.failed');
    case 'onItsWay': {
      const p = status.request.progress;
      const step =
        status.request.status === 'downloading' && p && p.total > 0
          ? p.unit === 'percent'
            ? t('catalogue.downloadingPercent', { percent: Math.round((p.done / p.total) * 100) })
            : t('catalogue.downloadingSongs', { done: p.done, total: p.total })
          : t(`catalogue.step.${status.request.status}`);
      const who = status.watching
        ? status.watching.mine
          ? t('catalogue.alreadyAskedMine')
          : t('catalogue.alreadyAsked', { name: status.watching.name })
        : '';
      return [t('catalogue.onItsWay'), step, who].filter(Boolean).join(' · ');
    }
  }
}

function setAdd(id: string, state: AddState | null): void {
  addsStore.set((current) => {
    const next = new Map(current);
    if (state) next.set(id, state);
    else next.delete(id);
    return next;
  });
}

/** Stores a request unless the store already holds a newer copy of it (`newerRequest`). */
export function putNewer(
  map: ReadonlyMap<string, MusicRequest>,
  request: MusicRequest,
): ReadonlyMap<string, MusicRequest> {
  const kept = newerRequest(map.get(request.id), request);
  return kept === map.get(request.id) ? map : new Map(map).set(request.id, kept);
}

function putRequest(request: MusicRequest): void {
  requestsStore.set((current) => putNewer(current, request));
}

/**
 * One tap: the row's catalogue entry goes to the hub. The row says what happened; the toast says
 * it too, with an Undo while nothing has been downloaded (DESIGN.md rule 10).
 */
/**
 * Requests this tab added, by id: when one is Ready its song plays at once (nothing playing) or
 * goes next in the queue, so a tap on + ends with the song playing, not with a search for it.
 */
const playWhenReady = new Set<string>();

/** A title without "(feat. …)" and edition brackets, for matching a library song to a request. */
function baseTitle(title: string): string {
  return normalize(
    title
      .replace(/\s*[([]?\s*(?:feat|ft|featuring|with)\.?\s+[^)\]]*[)\]]?/gi, ' ')
      .replace(/\s*[([][^)\]]*[)\]]/g, ' '),
  );
}

/** The newest library song with this title by this artist, if the library has it. */
export function findLibraryTrack(title: string, artist: string): Track | undefined {
  const want = baseTitle(title);
  const who = normalize(
    artist.split(/\s*(?:,|&|\bfeat\.?|\bft\.?|\bfeaturing\b)\s*/i)[0] ?? artist,
  );
  const matches = libraryStore.get().snapshot.tracks.filter((track) => {
    if (baseTitle(track.title) !== want) return false;
    const names = [track.artistName, track.albumArtistName ?? ''].map(normalize);
    return names.some((n) => n.length > 0 && (n.includes(who) || who.includes(n)));
  });
  return matches.sort((a, b) => (b.dateAdded ?? '').localeCompare(a.dateAdded ?? ''))[0];
}

/**
 * Plays the song now when nothing is playing, else puts it next in the queue. A paused queue is
 * kept: the song goes in after the current one and starts there.
 */
function playOrQueue(track: Track, t: TFunction): void {
  stopPreview();
  const player = getPlayer();
  const { status, queue } = player.snapshot;
  if (status === 'playing') playNext([track], t);
  else if (queue.index < 0) playNow([track]);
  else {
    player.playNext([track]);
    player.jumpTo(queue.index + 1);
  }
}

async function playWhenListed(request: MusicRequest, t: TFunction): Promise<void> {
  await refreshLibrary().catch(swallow('library refresh after Ready'));
  const name = request.matched ?? { title: request.title, artist: request.artist };
  let track = findLibraryTrack(name.title, name.artist);
  if (!track) {
    // The refresh joined one that started before the song was listed: one more finds it.
    await refreshLibrary().catch(swallow('library refresh after Ready'));
    track = findLibraryTrack(name.title, name.artist);
  }
  if (track) playOrQueue(track, t);
}

/** While a song downloads, its 30-second preview plays, unless the player is already playing. */
function previewWhileFetching(row: CatalogueRow): void {
  if (row.kind !== 'song' || !row.item.preview) return;
  if (getPlayer().snapshot.status === 'playing') return;
  void playSample(row.item);
}

/**
 * The "+" on a library row of the search box (F86): files the song or album, which the server
 * already has, in this profile's collection at once, with Undo. A song then plays (or goes next),
 * as the catalogue's instant add does. Shell strings only: the search box is in the shell.
 */
export async function addLibraryItem(
  id: string,
  title: string,
  t: TFunction,
  track?: Track,
): Promise<void> {
  const client = hubStore.get().client;
  if (!client) {
    toast(t('catalogue.toastFailed', { title }), { tone: 'danger' });
    return;
  }
  // Still inside the tap: iPhone Safari refuses sound that starts after the round trip.
  if (track) unlockAudio();
  try {
    const entry = await client.addToCollection(id);
    collectionStore.put(entry);
    if (track) playOrQueue(track, t);
    toast(t('catalogue.toastAddedMine', { title }), {
      undo: () =>
        void client
          .removeFromCollection(entry.id)
          .then(() => collectionStore.drop(entry.item))
          .catch(() => toast(t('catalogue.toastUndoFailed'), { tone: 'danger' })),
    });
  } catch {
    toast(t('catalogue.toastFailed', { title }), { tone: 'danger' });
  }
}

export async function addRow(row: CatalogueRow, t: TFunction): Promise<AddState> {
  const { client, userId } = hubStore.get();
  if (!client) {
    const failed: AddState = { kind: 'failed', code: 'offline' };
    setAdd(row.item.id, failed);
    return failed;
  }
  const id = row.item.id;
  const title = rowTitle(row);
  setAdd(id, { kind: 'adding' });
  // Still inside the tap: start the preview and ready the player's audio now, since iPhone Safari
  // refuses sound that starts after the request's round trip.
  unlockAudio();
  previewWhileFetching(row);
  let state: AddState;
  try {
    const libraryId = row.item.libraryId;
    const held = expandedIndex(collectionStore.get().index);
    if (libraryId && plusAction(libraryId, held, libraryThrough(libraryId)) === 'add') {
      // On the server already: filed in this profile's collection at once, nothing fetched.
      const entry = await client.addToCollection(libraryId).catch((error: unknown) => {
        if (error instanceof HubClientError && error.code === 'not_in_library') return null;
        throw error;
      });
      if (entry) {
        collectionStore.put(entry);
        state = { kind: 'already', mine: true };
        setAdd(id, state);
        // Filed and on the server: a song plays (or goes next), as a tap on it did before.
        const track =
          row.kind === 'song'
            ? (libraryStore.get().snapshot.tracks.find((tr) => tr.id === libraryId) ??
              findLibraryTrack(title, row.item.artist))
            : undefined;
        if (track) playOrQueue(track, t);
        else stopPreview();
        toast(t('catalogue.toastAddedMine', { title }), {
          undo: () =>
            void client
              .removeFromCollection(entry.id)
              .then(() => {
                collectionStore.drop(entry.item);
                setAdd(id, null);
              })
              .catch(() => toast(t('catalogue.toastUndoFailed'), { tone: 'danger' })),
        });
        return state;
      }
    }
    const result = await client.createRequest(newRequestFor(row));
    if ('alreadyHere' in result) {
      // The hub found it on the server and filed it in this profile's collection.
      if (result.item.id > 0) collectionStore.put(result.item);
      state = { kind: 'already', mine: true };
      // Already on the server: the + plays it (or queues it next), there is nothing to wait for.
      const track = findLibraryTrack(title, row.item.artist);
      if (track) playOrQueue(track, t);
      else {
        stopPreview();
        toast(t('catalogue.toastAlready', { title }));
      }
    } else if ('alreadyRequested' in result) {
      putRequest(result.request);
      state = {
        kind: 'watching',
        requestId: result.request.id,
        name: result.request.requestedByName,
        mine: result.request.requestedBy === userId,
      };
      playWhenReady.add(result.request.id);
      toast(t('catalogue.toastWatching', { title }));
    } else {
      putRequest(result);
      state = { kind: 'requested', requestId: result.id };
      playWhenReady.add(result.id);
      toast(t('catalogue.toastRequested', { title }), {
        undo: () => void cancelRow(row, result.id, t),
      });
    }
  } catch (error) {
    stopPreview();
    state =
      error instanceof HubClientError
        ? { kind: 'failed', code: error.code }
        : { kind: 'failed', code: 'offline' };
    toast(t('catalogue.toastFailed', { title }), { tone: 'danger' });
  }
  setAdd(id, state);
  return state;
}

/** The undo of an add: stops the request if nothing has been downloaded yet, and says which. */
export async function cancelRow(row: CatalogueRow, requestId: string, t: TFunction): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  const title = rowTitle(row);
  try {
    putRequest(await client.cancelRequest(requestId));
    setAdd(row.item.id, null);
    toast(t('catalogue.toastCancelled', { title }));
  } catch (error) {
    const tooLate = error instanceof HubClientError && error.code === 'too_late';
    toast(tooLate ? t('catalogue.toastTooLate', { title }) : t('catalogue.toastUndoFailed'), {
      tone: tooLate ? 'info' : 'danger',
    });
  }
}

/**
 * The Requests tab's list: newest first, and one row per song or album (asking again after a
 * failure or a cancel leaves the old request behind; the newest one stands). A cancelled request
 * stays, so it can be tried again (F63). `perPerson` (the whole house) keeps one row per song for
 * each person who asked, so two people's requests for the same song stay two rows.
 */
export function requestList(
  requests: ReadonlyMap<string, MusicRequest>,
  { perPerson = false }: { perPerson?: boolean } = {},
): MusicRequest[] {
  const seen = new Set<string>();
  return (
    [...requests.values()]
      // Songs Discover fetched in the background were not asked for: they stay off the tab.
      .filter((r) => !r.origin)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .filter((r) => {
        const key = `${perPerson ? `${r.requestedBy}:` : ''}${r.kind}:${normalize(r.title)}:${normalize(r.artist)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
  );
}

/** The library song a Ready request brought in, if the library lists it yet. */
export function requestTrack(request: MusicRequest): Track | undefined {
  if (request.status !== 'ready') return undefined;
  const name = request.matched ?? { title: request.title, artist: request.artist };
  return (
    findLibraryTrack(name.title, name.artist) ?? findLibraryTrack(request.title, request.artist)
  );
}

/** Plays a Ready request's song now, or next when something is playing. */
export function playRequest(request: MusicRequest, t: TFunction): boolean {
  unlockAudio();
  const track = requestTrack(request);
  if (!track) return false;
  playOrQueue(track, t);
  return true;
}

/**
 * Tries a failed or cancelled request again; Ready plays it like a fresh add. `put` is where the
 * answer goes (the whole house's list keeps its own).
 */
export async function retryRequest(
  request: MusicRequest,
  t: TFunction,
  put: (request: MusicRequest) => void = putRequest,
): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  unlockAudio();
  try {
    const next = await client.retryRequest(request.id);
    put(next);
    // It plays when Ready only for the person who asked (an admin may retry someone else's). The
    // hub may hand back the same song already on its way again (asked for after a cancel).
    if (request.requestedBy === hubStore.get().userId) playWhenReady.add(next.id);
    toast(t('catalogue.toastRequested', { title: request.title }));
  } catch {
    toast(t('catalogue.toastFailed', { title: request.title }), { tone: 'danger' });
  }
}

/** Stops a request that has not downloaded anything yet. */
export async function cancelRequest(
  request: MusicRequest,
  t: TFunction,
  put: (request: MusicRequest) => void = putRequest,
): Promise<void> {
  const { client } = hubStore.get();
  if (!client) return;
  try {
    put(await client.cancelRequest(request.id));
    toast(t('catalogue.toastCancelled', { title: request.title }));
  } catch (error) {
    const tooLate = error instanceof HubClientError && error.code === 'too_late';
    toast(
      tooLate
        ? t('catalogue.toastTooLate', { title: request.title })
        : t('catalogue.toastUndoFailed'),
      { tone: tooLate ? 'info' : 'danger' },
    );
  }
}

/** What the stream says: request changes update the rows; Ready also refreshes the library. */
export function applyEvent(event: HubEvent, t: TFunction): void {
  if (event.type === 'catalogue') {
    lateCatalogueStore.set(event.result);
    return;
  }
  if (event.type !== 'request' && event.type !== 'ready') return;
  const previous = requestsStore.get().get(event.request.id);
  putRequest(event.request);
  const becameReady =
    event.request.status === 'ready' && (event.type === 'ready' || previous?.status !== 'ready');
  if (becameReady && previous?.status !== 'ready') {
    // The hub filed it in the collection of everyone who asked for it.
    const client = hubStore.get().client;
    if (client) void loadCollection(client);
    toast(
      t('catalogue.toastReady', { title: event.request.matched?.title ?? event.request.title }),
    );
    // The new song is on the server: the library picks it up now, not at the next refresh, and a
    // song this tab asked for plays (or goes next in the queue).
    if (event.request.kind === 'track' && playWhenReady.delete(event.request.id))
      void playWhenListed(event.request, t);
    else void refreshLibrary().catch(swallow('library refresh after Ready'));
  }
}

let stopEvents: (() => void) | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let currentKey: string | null = null;

/** Reconnect delay after the stream drops; the list is read again on every connect. */
export const EVENTS_RETRY_MS = 5_000;

function connect(client: HubClient, t: TFunction, key: string): void {
  stopEvents?.();
  stopEvents = client.events(
    (event) => applyEvent(event, t),
    () => {
      if (currentKey !== key) return;
      retry = setTimeout(() => {
        if (currentKey === key) void start(client, t, key);
      }, EVENTS_RETRY_MS);
    },
  );
}

async function start(client: HubClient, t: TFunction, key: string): Promise<void> {
  try {
    const list = await client.requests();
    if (currentKey !== key) return;
    requestsStore.set(new Map(list.map((r) => [r.id, r])));
    hubStore.set((s) => ({ ...s, status: 'ready' }));
    void loadCollection(client);
    connect(client, t, key);
  } catch (error) {
    if (currentKey !== key) return;
    const unauthorized = error instanceof HubClientError && error.status === 401;
    hubStore.set((s) => ({ ...s, status: unauthorized ? 'unauthorized' : 'unreachable' }));
    if (!unauthorized) {
      retry = setTimeout(() => {
        if (currentKey === key) void start(client, t, key);
      }, EVENTS_RETRY_MS);
    }
  }
}

/** Marks the hub reachable again when a call through it succeeds (the typeahead, an add). */
export function hubAnswered(): void {
  if (hubStore.get().client && hubStore.get().status !== 'ready')
    hubStore.set((s) => ({ ...s, status: 'ready' }));
}

function follow(state: SessionState, t: TFunction): void {
  const session = state.status === 'signedIn' ? state.session : null;
  const key = session ? `${session.server.id}:${session.userId}:${session.token}` : null;
  if (key === currentKey) return;
  currentKey = key;
  if (retry) clearTimeout(retry);
  stopEvents?.();
  stopEvents = null;
  addsStore.set(new Map());
  requestsStore.set(new Map());
  collectionStore.clear();
  lateCatalogueStore.set(null);
  if (!session || !key) {
    hubStore.set({ client: null, status: 'off', userId: null });
    return;
  }
  const client = createHubClient({ url: hubUrl(), token: session.token });
  // Usable at once: the typeahead does not wait for the list or the stream.
  hubStore.set({ client, status: 'ready', userId: session.userId });
  void start(client, t, key);
}

/** Follows the session for the life of the app; returns a stop function (tests). */
export function startHub(t: TFunction): () => void {
  follow(sessionStore.get(), t);
  const unsubscribe = sessionStore.subscribe((state) => follow(state, t));
  return () => {
    unsubscribe();
    follow({ ...sessionStore.get(), status: 'signedOut', session: null }, t);
  };
}

/** Tests: a client without a session or a network; with `t`, its event stream is opened too. */
export function setHubForTests(client: HubClient | null, userId = 'u1', t?: TFunction): void {
  currentKey = null;
  stopEvents?.();
  stopEvents = null;
  addsStore.set(new Map());
  requestsStore.set(new Map());
  collectionStore.clear();
  lateCatalogueStore.set(null);
  hubStore.set(
    client ? { client, status: 'ready', userId } : { client: null, status: 'off', userId: null },
  );
  if (client && t) {
    currentKey = `test:${userId}`;
    connect(client, t, currentKey);
  }
}
