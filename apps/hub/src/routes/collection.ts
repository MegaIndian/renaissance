/**
 * /collection (F86): what each profile counts as "mine". `GET` answers the caller's own, or
 * `?scope=house` (admins only, by the token's role) every profile's; `POST` files an item the server
 * already has, at once; `DELETE /collection/:id` takes one of the caller's own rows out. The files
 * stay on the server either way: only the membership is the hub's. `GET /collection/added-by`
 * names who brought each item onto the server (F87).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { NewCollectionEntry } from '@renaissance/core';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { CollectionService } from '../collection/service.js';
import { ScopeQuery } from './requests.js';

const Id = z.coerce.number().int().positive();

export async function collectionRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; collection: CollectionService },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.get('/collection', { preHandler: guard }, async (request, reply) => {
    const query = ScopeQuery.safeParse(request.query);
    if (!query.success)
      return reply.code(400).send({ error: 'invalid_request', issues: query.error.issues });
    if (query.data.scope === 'house' && request.profile!.role !== 'admin')
      return reply
        .code(403)
        .send({ error: 'forbidden', message: "Only an admin sees the whole house's collections." });
    return deps.collection.list(request.profile!, query.data.scope);
  });

  // Who brought each item onto the server (F87): "added by" on albums and songs in advanced mode.
  app.get('/collection/added-by', { preHandler: guard }, async (request) =>
    deps.collection.addedBy(request.profile!, request.callerToken!),
  );

  app.post('/collection', { preHandler: guard }, async (request, reply) => {
    const parsed = NewCollectionEntry.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const result = await deps.collection.add(
      request.profile!,
      request.callerToken!,
      parsed.data.item,
    );
    if (result.kind === 'not_in_library') {
      return reply.code(404).send({
        error: 'not_in_library',
        message: 'The server does not have this item; ask for it with POST /requests.',
      });
    }
    if (result.kind === 'not_music') {
      return reply.code(400).send({
        error: 'not_music',
        message: 'Only songs, albums and artists go in a collection.',
      });
    }
    return reply.code(result.kind === 'added' ? 201 : 200).send(result.item);
  });

  app.delete<{ Params: { id: string } }>(
    '/collection/:id',
    { preHandler: guard },
    async (request, reply) => {
      const id = Id.safeParse(request.params.id);
      if (!id.success) return reply.code(400).send({ error: 'invalid_request' });
      // Only the caller's own rows: someone else's id answers as if it did not exist.
      const removed = deps.collection.remove(request.profile!, id.data);
      if (!removed) return reply.code(404).send({ error: 'not_found' });
      return removed;
    },
  );
}
