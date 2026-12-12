/**
 * What one profile may read of a request (F62): the imports that asked for it are per profile, so a
 * playlist name another member gave their import never reaches anyone else's Requests tab.
 */
import type { HubEvent, MusicRequest } from '@renaissance/core';

export function forViewer(request: MusicRequest, profile: string): MusicRequest {
  if (!request.imports) return request;
  const mine = request.imports.filter((i) => i.profile === profile);
  if (mine.length === request.imports.length) return request;
  const { imports: _all, ...rest } = request;
  return mine.length > 0 ? { ...rest, imports: mine } : rest;
}

/** An event as `profile` receives it on their stream. */
export function eventForViewer(event: HubEvent, profile: string): HubEvent {
  if (event.type !== 'request' && event.type !== 'ready') return event;
  return { ...event, request: forViewer(event.request, profile) };
}
