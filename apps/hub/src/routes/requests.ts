/**
 * /requests (F61): the caller's own; create with the "already on the server" short-circuit and the
 * duplicate guard, one song or an import's batch (F62); cancel while nothing has been downloaded;
 * retry a failed one.
 */
import type { FastifyInstance } from 'fastify';

import { NewRequest } from '@renaissance/core';
import { RequestBatch } from '@renaissance/core/request-batch';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { RequestService } from '../requests/service.js';

export async function requestRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; requests: RequestService },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.get('/requests', { preHandler: guard }, async (request) =>
    deps.requests.list(request.profile!),
  );

  app.get<{ Params: { id: string } }>(
    '/requests/:id',
    { preHandler: guard },
    async (request, reply) => {
      const item = deps.requests.get(request.profile!, request.params.id);
      if (!item) return reply.code(404).send({ error: 'not_found' });
      return item;
    },
  );

  app.post('/requests', { preHandler: guard }, async (request, reply) => {
    const parsed = NewRequest.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const result = await deps.requests.create(request.profile!, parsed.data);
    if (result.kind === 'already') return reply.code(200).send(result.already);
    // The same song is already on its way (for anyone in the house): the caller now watches it.
    if (result.kind === 'duplicate')
      return reply.code(200).send({ alreadyRequested: true, request: result.request });
    return reply.code(201).send(result.request);
  });

  /**
   * An import's missing songs in one call (F62): up to 100, answered row by row in the order sent
   * (`requested`, `onItsWay` for one already asked for, `already` for one the server has).
   */
  app.post('/requests/batch', { preHandler: guard }, async (request, reply) => {
    const parsed = RequestBatch.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const results = await deps.requests.createBatch(request.profile!, parsed.data);
    return reply.code(200).send({ results });
  });

  app.post<{ Params: { id: string } }>(
    '/requests/:id/retry',
    { preHandler: guard },
    async (request, reply) => {
      const result = deps.requests.retry(request.profile!, request.params.id);
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' });
      if (result === 'not_failed') {
        return reply
          .code(409)
          .send({ error: 'not_failed', message: 'Only a failed request can be retried.' });
      }
      return reply.code(202).send(result);
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/requests/:id',
    { preHandler: guard },
    async (request, reply) => {
      const result = await deps.requests.cancel(request.profile!, request.params.id);
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' });
      if (result === 'too_late') {
        return reply.code(409).send({
          error: 'too_late',
          message: 'The download has started; it cannot be cancelled.',
        });
      }
      if (result === 'not_active') {
        return reply.code(409).send({
          error: 'not_active',
          message: 'The request has already finished; there is nothing to cancel.',
        });
      }
      return result;
    },
  );
}
