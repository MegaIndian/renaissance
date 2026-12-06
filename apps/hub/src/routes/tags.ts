/** /tags (F77): the mood and energy of every library song tagged so far. */
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { TagService } from '../tags/service.js';

export async function tagRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; tags: TagService },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  app.get('/tags', { preHandler: guard }, async () => deps.tags.answer());
}
