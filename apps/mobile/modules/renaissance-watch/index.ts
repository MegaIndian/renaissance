/**
 * The phone's side of the Apple Watch remote (F54, ADR 0028) and of songs on the watch (F55, ADR
 * 0040): WatchConnectivity on iOS. On a platform without it (Android, web, Jest) `RenaissanceWatch`
 * is null and the bridge does nothing.
 */
import { requireOptionalNativeModule } from 'expo';

export interface WatchLinkStatus {
  /** WatchConnectivity exists here (an iPhone, not an iPad). */
  supported: boolean;
  /** A watch is paired with this phone. */
  paired: boolean;
  /** The Renaissance watch app is installed on it. */
  installed: boolean;
  /** The watch app is open and can hear the phone right now. */
  reachable: boolean;
}

/** How "Send to watch" is getting on (F55): songs in this round, delivered, given up on. */
export interface WatchSendProgress {
  total: number;
  sent: number;
  failed: number;
}

/** One song for the watch: a token-free address and what the watch shows and reports. */
export interface WatchSendSong {
  trackId: string;
  url: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  /** An opaque id per server and user, kept on the phone; the watch hands it back with each play. */
  account: string;
}

export interface WatchSendRequest {
  collection: {
    id: string;
    kind: 'song' | 'album' | 'playlist';
    title: string;
    subtitle: string;
    trackIds: string[];
  };
  songs: WatchSendSong[];
  /** The Authorization header for the downloads (empty with no songs); held in memory, never sent on. */
  authorization: string;
}

export interface RenaissanceWatchModule {
  /** Hand the watch the latest state; the module fetches the artwork and drops repeats. */
  setState(state: Record<string, unknown>): void;
  status(): WatchLinkStatus;
  /**
   * Send the collection's list and queue its songs: how many were added (0: all already on their
   * way, or none to download), or -1 when no watch app can be reached.
   */
  send(request: WatchSendRequest): number;
  cancelSends(): void;
  sendProgress(): WatchSendProgress;
  /** What the watch last said it holds (its summary), or null before it has said. */
  watchLibrary(): unknown;
  /** The watch's plays up to `id` are safe on the phone: the watch may drop them. */
  ackPlays(id: number): void;
  addListener(event: 'onCommand', listener: (message: unknown) => void): { remove(): void };
  addListener(event: 'onStatus', listener: (status: WatchLinkStatus) => void): { remove(): void };
  addListener(
    event: 'onSendProgress',
    listener: (progress: WatchSendProgress) => void,
  ): { remove(): void };
  addListener(event: 'onWatchLibrary', listener: (summary: unknown) => void): { remove(): void };
  addListener(
    event: 'onPlays',
    listener: (message: { plays: unknown }) => void,
  ): {
    remove(): void;
  };
}

export const RenaissanceWatch =
  requireOptionalNativeModule<RenaissanceWatchModule>('RenaissanceWatch');
