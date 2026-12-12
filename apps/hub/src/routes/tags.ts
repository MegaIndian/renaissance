/**
 * /tags (F77): the mood and energy of every library song tagged so far, website tags first and the
 * model's guesses under them (ADR 0018). /tags/status (admins): counts and the fill-in's last run.
 */
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireAdmin, requireProfile } from '../auth/plugin.js';
import type { EnrichJob } from '../enrich/job.js';

export async function tagRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; enrich: EnrichJob },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  app.get('/tags', { preHandler: guard }, async () => deps.enrich.merged());
  app.get('/tags/status', { preHandler: [guard, requireAdmin] }, async () => deps.enrich.status());
}
