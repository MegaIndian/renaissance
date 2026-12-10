/**
 * What the user is listening to, across devices. `GET /now-playing`: the last state any device
 * kept (204 when none). `POST /now-playing`: this device takes the session; the user's other open
 * devices hear of it on `/events` (they pause and line up). `POST /now-playing/position`: the
 * second and play state from the device that holds the session; 409 from any other.
 */
import type { FastifyInstance } from 'fastify';

import { NowPlayingInput, NowPlayingPosition } from '@renaissance/core';
import type { NowPlaying } from '@renaissance/core';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { NowPlayingStore, StoredNowPlaying } from '../db/now-playing.js';
import type { EventBus } from '../events/bus.js';

function withAge(state: StoredNowPlaying, now = Date.now()): NowPlaying {
  return { ...state, age: Math.max(0, now - Date.parse(state.at)) };
}

export async function nowPlayingRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; nowPlaying: NowPlayingStore; bus: EventBus },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.get('/now-playing', { preHandler: guard }, async (request, reply) => {
    const state = deps.nowPlaying.get(request.profile!.id);
    if (!state) return reply.code(204).send();
    return withAge(state);
  });

  // A whole-library shuffle is about a megabyte of song ids.
  app.post(
    '/now-playing',
    { preHandler: guard, bodyLimit: 2 * 1024 * 1024 },
    async (request, reply) => {
      const parsed = NowPlayingInput.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      const profile = request.profile!.id;
      const stored = deps.nowPlaying.set(profile, parsed.data);
      deps.bus.publish(profile, { type: 'now-playing', state: withAge(stored) });
      return reply.code(204).send();
    },
  );

  app.post(
    '/now-playing/position',
    { preHandler: guard, bodyLimit: 4 * 1024 },
    async (request, reply) => {
      const parsed = NowPlayingPosition.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      const profile = request.profile!.id;
      const moved = deps.nowPlaying.move(profile, parsed.data);
      if (!moved) return reply.code(409).send({ error: 'taken_over' });
      deps.bus.publish(profile, {
        type: 'now-playing-position',
        device: parsed.data.device,
        position: parsed.data.position,
        playing: parsed.data.playing,
      });
      return reply.code(204).send();
    },
  );
}
