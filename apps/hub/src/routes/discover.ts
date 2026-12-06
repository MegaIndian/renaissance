/**
 * /discover (F88): `POST /discover` answers songs like the profile's own, new releases and the chart;
 * `POST /discover/hide` keeps a song out for good.
 */
import type { FastifyInstance } from 'fastify';

import { DiscoverHide, DiscoverInput } from '@renaissance/core';
import type { DiscoverInput as DiscoverInputT } from '@renaissance/core';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { DiscoverService } from '../discover/service.js';

export async function discoverRoutes(
  app: FastifyInstance,
  deps: {
    authenticator: Authenticator;
    discover: DiscoverService;
    /** Keeps the profile's seeds for the weekly refresh. */
    remember?: (profile: string, input: DiscoverInputT) => void;
  },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  // Every song the library has rides along (about 40 bytes each), so the body may pass 1 MB.
  app.post(
    '/discover',
    { preHandler: guard, bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      const parsed = DiscoverInput.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      // A vibe or a one-off is a detour, not the profile's lasting taste: the weekly refresh keeps
      // its own seeds.
      if (!parsed.data.transient && !parsed.data.vibe)
        deps.remember?.(request.profile!.id, parsed.data);
      return deps.discover.build(request.profile!.id, parsed.data);
    },
  );

  app.post('/discover/hide', { preHandler: guard }, async (request, reply) => {
    const parsed = DiscoverHide.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    deps.discover.hide(request.profile!.id, parsed.data.id, parsed.data.name);
    return reply.code(204).send();
  });
}
