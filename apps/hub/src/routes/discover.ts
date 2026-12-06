/**
 * /discover (F88): `POST /discover` answers similar artists not in the library, new releases from
 * the profile's artists and the chart; `POST /discover/hide` keeps an artist out for good.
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

  app.post('/discover', { preHandler: guard }, async (request, reply) => {
    const parsed = DiscoverInput.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    deps.remember?.(request.profile!.id, parsed.data);
    return deps.discover.build(request.profile!.id, parsed.data);
  });

  app.post('/discover/hide', { preHandler: guard }, async (request, reply) => {
    const parsed = DiscoverHide.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    deps.discover.hide(request.profile!.id, parsed.data.artistId, parsed.data.name);
    return reply.code(204).send();
  });
}
