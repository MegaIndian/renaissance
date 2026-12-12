/**
 * CarPlay (F52, ADR 0026): the library, recently played and mixes as CarPlay lists, built from the
 * same library snapshot, session and Player the phone uses, so a tap in the car plays through the
 * phone's queue. Core's `car` module decides the rows and pages; this file keeps the lists on the car
 * screen current and answers taps. Without the native module (Android, web, tests without a fake)
 * it does nothing.
 */
import { current, findArtist, sortItems } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import {
  albumRow,
  albumTracks,
  artistAlbums,
  artistRow,
  carAlbums,
  carArtists,
  carPage,
  carPlaylists,
  libraryRows,
  mixArtists,
  mixRows,
  pagedRows,
  parseCarRowId,
  playlistRow,
  recentlyPlayed,
  trackRow,
} from '@renaissance/core/car';
import type { CarLabel, CarRow } from '@renaissance/core/car';

import { RenaissanceCarPlay } from '../../modules/renaissance-carplay';
import type {
  CarState,
  NativeCarList,
  NativeCarRow,
  RenaissanceCarPlayModule,
} from '../../modules/renaissance-carplay';
import { i18n } from './i18n';
import { libraryStore } from './library';
import { debug } from './log';
import { artworkUrl, getPlayer } from './player';
import { sessionStore } from './session';

/** Rows per list at most, whatever the car allows, so a page's artwork loads quickly. */
const ROW_CAP = 100;
/** How many recently played songs and mixes the tabs show. */
const RECENT_LIMIT = 24;
const MIX_LIMIT = 8;
/** Artwork size asked of the server for a row (CarPlay shows rows at up to about 90 pt). */
const ART_SIZE = 180;

/** One list the car shows: what it lists, how a row looks, and what a song row plays. */
interface CarList<T = unknown> {
  id: string;
  title(): string;
  symbol?: string;
  items(): readonly T[];
  row(item: T, index: number): CarRow;
  /** A song row was tapped: play from it (the index is into `items()`). */
  play?(items: readonly T[], index: number): void;
  empty?(): { title: string; detail?: string };
  offset: number;
}

const label: CarLabel = (key, options) => (options ? i18n.t(key, options) : i18n.t(key));

function toNative(row: CarRow): NativeCarRow {
  const { imageId, ...rest } = row;
  const url = imageId ? artworkUrl({ imageId }, ART_SIZE) : null;
  return url ? { ...rest, imageUrl: url } : rest;
}

function playingId(): string | null {
  return current(getPlayer().snapshot.queue)?.id ?? null;
}

function playTracks(items: readonly Track[], index: number): void {
  getPlayer().playTracks([...items], index);
}

function snapshot() {
  return libraryStore.get().snapshot;
}

function library() {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) throw new Error('signed out');
  return adapter.library(session);
}

export class CarPlayController {
  private maxRows = 12;
  private connected = false;
  private tabs: CarList[] = [];
  /** Lists pushed over the tabs, by id. */
  private pushed = new Map<string, CarList>();
  private recent: Track[] = [];
  private lastPlaying: string | null = null;
  /** Server and user the lists were built for; another sign-in rebuilds them. */
  private user: string | null = null;
  private subscriptions: (() => void)[] = [];
  /** What follows the stores while a car is connected. */
  private connectionSubscriptions: (() => void)[] = [];

  constructor(private readonly native: RenaissanceCarPlayModule) {}

  start(): void {
    const n = this.native;
    const listeners = [
      n.addListener('onConnect', (state) => this.onConnect(state)),
      n.addListener('onDisconnect', () => this.onDisconnect()),
      n.addListener('onSelect', ({ listId, rowId }) => {
        void this.onSelect(listId, rowId)
          .catch((error: unknown) => debug('carplay select failed', error))
          .finally(() => void n.finishSelect(listId, rowId));
      }),
      n.addListener('onPop', ({ listId }) => this.pushed.delete(listId)),
      n.addListener('onUpNext', () => this.showUpNext()),
    ];
    this.subscriptions.push(() => listeners.forEach((l) => l.remove()));
    void n
      .state()
      .then((state) => {
        if (state.connected) this.onConnect(state);
      })
      .catch((error: unknown) => debug('carplay state failed', error));
  }

  stop(): void {
    this.onDisconnect();
    this.subscriptions.forEach((unsubscribe) => unsubscribe());
    this.subscriptions = [];
  }

  private onConnect(state: CarState): void {
    if (this.connected) return;
    this.connected = true;
    this.maxRows = Math.max(3, Math.min(ROW_CAP, state.maxItems || 12));
    this.tabs = this.makeTabs();
    this.pushed.clear();
    const signed = sessionStore.get().session;
    this.user = signed ? `${signed.server.id}:${signed.userId}` : null;
    void this.native.configureNowPlaying(label('carplay.upNext'));
    void this.native.setTabs(this.tabs.map((list) => this.render(list)));
    const refresh = () => this.refresh();
    const unsubscribe = [
      libraryStore.subscribe(refresh),
      sessionStore.subscribe((state) => {
        const user = state.session ? `${state.session.server.id}:${state.session.userId}` : null;
        if (user === this.user) return;
        this.user = user;
        this.recent = [];
        void this.loadRecent();
        refresh();
      }),
      getPlayer().subscribe(() => {
        const now = playingId();
        if (now === this.lastPlaying) return;
        this.lastPlaying = now;
        void this.loadRecent();
        refresh();
      }),
    ];
    const onLanguage = () => {
      void this.native.configureNowPlaying(label('carplay.upNext'));
      void this.native.setTabs(this.tabs.map((list) => this.render(list)));
      refresh();
    };
    i18n.on('languageChanged', onLanguage);
    this.connectionSubscriptions = [...unsubscribe, () => i18n.off('languageChanged', onLanguage)];
    void this.loadRecent();
  }

  private onDisconnect(): void {
    this.connected = false;
    this.connectionSubscriptions.forEach((unsubscribe) => unsubscribe());
    this.connectionSubscriptions = [];
    this.pushed.clear();
  }

  /** Every list on the car screen again, from the stores as they are now. */
  refresh(): void {
    if (!this.connected) return;
    for (const list of [...this.tabs, ...this.pushed.values()]) {
      void this.native.updateList(this.render(list));
    }
  }

  private render<T>(list: CarList<T>): NativeCarList {
    const page = carPage(list.items(), list.offset, this.maxRows);
    list.offset = page.offset;
    const empty = list.items().length === 0 ? list.empty?.() : undefined;
    return {
      id: list.id,
      title: list.title(),
      ...(list.symbol ? { symbol: list.symbol } : {}),
      rows: pagedRows(page, list.row, label).map(toNative),
      ...(empty ? { emptyTitle: empty.title } : {}),
      ...(empty?.detail ? { emptyDetail: empty.detail } : {}),
    };
  }

  private signedIn(): boolean {
    return sessionStore.get().status === 'signedIn';
  }

  /** What an empty list says: sign in on the phone first, or the list's own words. */
  private emptyOr(title: string, detail?: string) {
    return () =>
      this.signedIn()
        ? { title, ...(detail ? { detail } : {}) }
        : { title: label('carplay.signedOut'), detail: label('carplay.signedOutBody') };
  }

  private makeTabs(): CarList[] {
    const recent: CarList<Track> = {
      id: 'tab:recent',
      title: () => label('carplay.recent'),
      symbol: 'clock',
      items: () => (this.signedIn() ? this.recentTracks() : []),
      row: (track, i) => trackRow(track, i, label, playingId()),
      play: playTracks,
      empty: this.emptyOr(label('carplay.emptyRecent')),
      offset: 0,
    };
    const libraryTab: CarList<CarRow> = {
      id: 'tab:library',
      title: () => label('carplay.library'),
      symbol: 'music.note.house',
      items: () => (this.signedIn() ? libraryRows(label) : []),
      row: (row) => row,
      empty: this.emptyOr(label('carplay.empty')),
      offset: 0,
    };
    const mixes: CarList<CarRow> = {
      id: 'tab:mixes',
      title: () => label('carplay.mixes'),
      symbol: 'dot.radiowaves.left.and.right',
      items: () => {
        if (!this.signedIn()) return [];
        const snap = snapshot();
        return mixRows(mixArtists(snap, MIX_LIMIT), label, snap.tracks.length > 0);
      },
      row: (row) => row,
      empty: this.emptyOr(label('carplay.empty')),
      offset: 0,
    };
    return [libraryTab, recent, mixes] as CarList[];
  }

  /** The server's recently played when it knows at least as many as the cache, as on Home. */
  private recentTracks(): Track[] {
    const cached = recentlyPlayed(libraryStore.get().snapshot.tracks, RECENT_LIMIT);
    return this.recent.length >= cached.length ? this.recent : cached;
  }

  private async loadRecent(): Promise<void> {
    if (!this.signedIn()) return;
    try {
      this.recent = await library().recentlyPlayed(RECENT_LIMIT);
      this.refresh();
    } catch (error) {
      debug('carplay recently played failed', error);
    }
  }

  private find(listId: string): CarList | undefined {
    return this.tabs.find((l) => l.id === listId) ?? this.pushed.get(listId);
  }

  private push<T>(list: CarList<T>): Promise<void> {
    this.pushed.set(list.id, list as CarList);
    return this.native.pushList(this.render(list));
  }

  async onSelect(listId: string, rowId: string): Promise<void> {
    const list = this.find(listId);
    const action = parseCarRowId(rowId);
    if (!list || !action) return;
    const snap = snapshot();
    switch (action.kind) {
      case 'page':
        list.offset = action.offset;
        return this.native.updateList(this.render(list));
      case 'track': {
        const items = list.items();
        if (!list.play || action.index >= items.length) return;
        list.play(items, action.index);
        return this.native.showNowPlaying();
      }
      case 'artists':
        return this.push(
          this.simpleList(
            'artists',
            label('carplay.artists'),
            () => carArtists(snapshot()),
            artistRow,
          ),
        );
      case 'albums':
        return this.push(
          this.simpleList(
            'albums',
            label('carplay.albums'),
            () => carAlbums(snapshot().albums),
            albumRow,
          ),
        );
      case 'playlists':
        return this.push(
          this.simpleList(
            'playlists',
            label('carplay.playlists'),
            () => carPlaylists(snapshot().playlists),
            playlistRow,
          ),
        );
      case 'artist': {
        const artist = findArtist([...snap.albumArtists, ...snap.artists], action.id);
        if (!artist) return;
        return this.push(
          this.simpleList(
            `artist:${action.id}`,
            artist.name || label('library.unknownArtist'),
            () => {
              const s = snapshot();
              return artistAlbums(artist, s.albums, s.tracks);
            },
            albumRow,
          ),
        );
      }
      case 'album': {
        const album = snap.albums.find((a) => a.id === action.id);
        let tracks = albumTracks(action.id, snap.tracks);
        // The server knows songs a first sync has not cached yet.
        const fromServer = await library()
          .albumTracks(action.id)
          .catch(() => null);
        if (fromServer && fromServer.length >= tracks.length) tracks = fromServer;
        return this.push(
          this.trackList(`album:${action.id}`, album?.title || label('library.untitled'), tracks),
        );
      }
      case 'playlist': {
        const playlist = snap.playlists.find((p) => p.id === action.id);
        const tracks = await library().playlistTracks(action.id);
        return this.push(
          this.trackList(
            `playlist:${action.id}`,
            playlist?.name || label('library.untitled'),
            tracks,
          ),
        );
      }
      case 'shuffleAll': {
        if (!snap.tracks.length) return;
        playTracks(sortItems(snap.tracks, 'random', 'asc', Date.now()), 0);
        return this.native.showNowPlaying();
      }
      case 'mix': {
        const tracks = await library().instantMix(action.id, 50);
        if (!tracks.length) return;
        playTracks(tracks, 0);
        return this.native.showNowPlaying();
      }
    }
  }

  private simpleList<T>(
    id: string,
    title: string,
    items: () => readonly T[],
    toRow: (item: T, label: CarLabel) => CarRow,
  ): CarList<T> {
    return {
      id,
      title: () => title,
      items,
      row: (item) => toRow(item, label),
      empty: () => ({ title: label('carplay.empty') }),
      offset: 0,
    };
  }

  private trackList(id: string, title: string, tracks: readonly Track[]): CarList<Track> {
    return {
      id,
      title: () => title,
      items: () => tracks,
      row: (track, i) => trackRow(track, i, label, playingId()),
      play: playTracks,
      empty: () => ({ title: label('carplay.empty') }),
      offset: 0,
    };
  }

  /** CarPlay's Up next button: the queue from the song after this one; a tap jumps there. */
  private showUpNext(): void {
    const player = getPlayer();
    const list: CarList<Track> = {
      id: 'upNext',
      title: () => label('carplay.upNext'),
      items: () => player.snapshot.queue.items,
      row: (track, i) => trackRow(track, i, label, playingId()),
      play: (_items, index) => player.jumpTo(index),
      empty: () => ({ title: label('carplay.empty') }),
      offset: Math.max(0, player.snapshot.queue.index),
    };
    void this.push(list);
  }
}

let controller: CarPlayController | null = null;

/** Start listening for a car once per process; safe to call when the module is absent. */
export function startCarPlay(native: RenaissanceCarPlayModule | null = RenaissanceCarPlay): void {
  if (controller || !native) return;
  controller = new CarPlayController(native);
  controller.start();
}

/** For tests. */
export function stopCarPlayForTests(): void {
  controller?.stop();
  controller = null;
}
