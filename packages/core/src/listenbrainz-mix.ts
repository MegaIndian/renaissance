/**
 * `@renaissance/core/listenbrainz-mix` (F49): the "From ListenBrainz" mix's shapes, its pure steps
 * and the hub call, as their own entry so the web shell, which imports the main entry, never
 * carries them.
 */
import type { HubClient } from './hub-client';
import { LbMixAnswer } from './lb-mix';

export * from './lb-mix';

export function listenBrainzMixClient(hub: Pick<HubClient, 'send'>) {
  return {
    /** The profile's mix; only the signed-in profile's own (the hub refuses any other). */
    mix: (profile: string) =>
      hub.send(LbMixAnswer, 'GET', `/profiles/${encodeURIComponent(profile)}/listenbrainz-mix`),
  };
}
export type ListenBrainzMixClient = ReturnType<typeof listenBrainzMixClient>;
