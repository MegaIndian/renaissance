/**
 * /rules (F80 seam): a person's standing preferences, as the Ask bar's `set_rule` wrote them. Only
 * the caller's own are listed or removed; removing one is how a `set_rule` card is undone.
 */
import type { FastifyInstance } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { Stores } from '../db/index.js';

export async function ruleRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; stores: Stores },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);
  app.get('/rules', { preHandler: guard }, async (request) =>
    deps.stores.rules.list(request.profile!.id),
  );
  app.delete<{ Params: { id: string } }>(
    '/rules/:id',
    { preHandler: guard },
    async (request, reply) => {
      if (!/^\d{1,12}$/.test(request.params.id))
        return reply.code(404).send({ error: 'not_found' });
      const removed = deps.stores.rules.remove(Number(request.params.id), request.profile!.id);
      if (!removed) return reply.code(404).send({ error: 'not_found' });
      return removed;
    },
  );
}
