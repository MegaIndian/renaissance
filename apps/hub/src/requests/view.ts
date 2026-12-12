/**
 * What one profile is shown of a request on its own list, its own stream and its own answers
 * (F87). The asker's name stays (the search box says "Mom asked first" to someone asking for the
 * same song), but the other profiles who joined the request are left out: a viewer learns only
 * that they themselves are watching. The whole house (admins, `?scope=house`) gets the full row.
 */
import type { MusicRequest } from '@renaissance/core';

export function viewedBy(viewer: string, request: MusicRequest): MusicRequest {
  if (!request.watchers) return request;
  const { watchers, ...rest } = request;
  return watchers.includes(viewer) ? { ...rest, watchers: [viewer] } : rest;
}
