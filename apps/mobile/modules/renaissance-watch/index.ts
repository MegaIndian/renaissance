/**
 * The phone's side of the Apple Watch remote (F54, ADR 0028): WatchConnectivity on iOS. On a platform
 * without it (Android, web, Jest) `RenaissanceWatch` is null and the bridge does nothing.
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

export interface RenaissanceWatchModule {
  /** Hand the watch the latest state; the module fetches the artwork and drops repeats. */
  setState(state: Record<string, unknown>): void;
  status(): WatchLinkStatus;
  addListener(event: 'onCommand', listener: (message: unknown) => void): { remove(): void };
  addListener(event: 'onStatus', listener: (status: WatchLinkStatus) => void): { remove(): void };
}

export const RenaissanceWatch =
  requireOptionalNativeModule<RenaissanceWatchModule>('RenaissanceWatch');
