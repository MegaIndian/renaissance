/**
 * The hub's scrobbling routes (F60), on top of `HubClient.send`, in a module of their own so the
 * shapes load with the screens that use them (Settings, the player's scrobble feed).
 */
import { z } from 'zod';

import type { HubClient } from './hub-client';
import { LastfmConnectAnswer, ListenAnswer, ScrobbleStatus } from './scrobble';
import type {
  ListenInput,
  NowPlayingInput,
  ScrobbleService,
  ScrobbleSettingsInput,
} from './scrobble';

export function scrobbleClient(hub: Pick<HubClient, 'send'>) {
  return {
    /** The profile's connections, last scrobble and queue. */
    status: () => hub.send(ScrobbleStatus, 'GET', '/scrobble'),
    setEnabled: (input: ScrobbleSettingsInput) =>
      hub.send(ScrobbleStatus, 'POST', '/scrobble/settings', input),
    /** The Last.fm page to send the browser to; Last.fm comes back to `callback`. */
    lastfmConnect: (callback: string) =>
      hub.send(LastfmConnectAnswer, 'POST', '/scrobble/lastfm/connect', { callback }),
    lastfmSession: (token: string, state: string) =>
      hub.send(ScrobbleStatus, 'POST', '/scrobble/lastfm/session', { token, state }),
    /** The ListenBrainz user token, sent once; the hub keeps it and never answers it back. */
    listenBrainzConnect: (token: string) =>
      hub.send(ScrobbleStatus, 'POST', '/scrobble/listenbrainz', { token }),
    disconnect: (service: ScrobbleService) =>
      hub.send(ScrobbleStatus, 'DELETE', `/scrobble/${service}`),
    nowPlaying: (input: NowPlayingInput) =>
      hub.send(z.undefined(), 'POST', '/scrobble/now-playing', input),
    listen: (input: ListenInput) => hub.send(ListenAnswer, 'POST', '/scrobble/listen', input),
  };
}
export type ScrobbleClient = ReturnType<typeof scrobbleClient>;
