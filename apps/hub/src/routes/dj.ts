/**
 * POST /dj/intro (F85, ADR 0036): the talking DJ's words for the song about to play. Always
 * answers with something to say: the model's intro when it is on and within the budget, else the
 * template. Its own per-person limit on top of the per-address one, as `/ask` has.
 */
import type { FastifyInstance } from 'fastify';

import { DjIntroRequest } from '@renaissance/core/dj';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { IntroService } from '../dj/intro.js';
import { perProfileLimit } from './ask.js';

export async function djRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; intros: IntroService; perMinute: number },
): Promise<void> {
  app.post(
    '/dj/intro',
    {
      preHandler: [requireProfile(deps.authenticator), perProfileLimit(deps.perMinute)],
      bodyLimit: 8 * 1024,
    },
    async (request, reply) => {
      const parsed = DjIntroRequest.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      return deps.intros.intro(request.profile!.id, parsed.data);
    },
  );
}
