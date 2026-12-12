/**
 * /edit (F19), admins only: open a song, album or artist for editing, save with the stamp it was
 * opened with, the album's multi-song edit, covers to pick and set, and Undo. A member gets 403 on
 * every route, `/edit/access` included, which is how the apps learn whether to show "Edit info".
 */
import { BulkSet, EditFields, EditKind } from '@renaissance/core/edit';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import type { Authenticator } from '../auth/authenticator.js';
import { requireAdmin, requireProfile } from '../auth/plugin.js';
import { EditError } from '../edit/service.js';
import type { EditService } from '../edit/service.js';

const STATUS: Record<EditError['code'], number> = {
  not_found: 404,
  changed: 409,
  invalid: 400,
  undo_gone: 410,
  undo_changed: 409,
  bad_cover: 400,
  too_big: 413,
};

/** Jellyfin ids are 32 hex characters; the stand-ins use short words. */
const ID = /^[A-Za-z0-9-]{1,64}$/;
const UNDO_ID = /^[0-9a-f-]{36}$/;

const SaveBody = z.object({ kind: EditKind, stamp: z.string().min(1).max(16), fields: EditFields });
const BulkBody = z.object({
  albumStamp: z.string().min(1).max(16),
  stamps: z.record(z.string(), z.string().max(16)),
  set: BulkSet,
  order: z.array(z.string()).max(2_000).optional(),
});
const CoverBody = z.union([
  z.object({ stamp: z.string().min(1).max(16), url: z.string().max(2_048) }),
  z.object({
    stamp: z.string().min(1).max(16),
    image: z.object({ type: z.string().max(64), data: z.string() }),
  }),
]);

export async function editRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; edit: EditService; configured: boolean },
): Promise<void> {
  const guard = [requireProfile(deps.authenticator), requireAdmin];

  const run = async <T>(reply: FastifyReply, work: () => Promise<T>) => {
    if (!deps.configured) {
      return reply.code(503).send({
        error: 'jellyfin_not_configured',
        message: 'Set JELLYFIN_URL and JELLYFIN_API_KEY so the hub can write to the library.',
      });
    }
    try {
      return await work();
    } catch (error) {
      if (error instanceof EditError)
        return reply
          .code(STATUS[error.code])
          .send({ error: error.code, ...(error.field ? { field: error.field } : {}) });
      throw error;
    }
  };
  const badRequest = (reply: FastifyReply) => reply.code(400).send({ error: 'invalid' });

  // Without a Jellyfin key nothing can be saved: the apps keep the entries hidden.
  app.get('/edit/access', { preHandler: guard }, async (_request, reply) =>
    run(reply, async () => ({ admin: true })),
  );

  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>(
    '/edit/items/:id',
    { preHandler: guard },
    async (request, reply) => {
      const kind = EditKind.safeParse(request.query.kind);
      if (!ID.test(request.params.id) || !kind.success) return badRequest(reply);
      return run(reply, () => deps.edit.open(request.params.id, kind.data));
    },
  );

  app.post<{ Params: { id: string } }>(
    '/edit/items/:id',
    { preHandler: guard },
    async (request, reply) => {
      const body = SaveBody.safeParse(request.body);
      if (!ID.test(request.params.id) || !body.success) return badRequest(reply);
      const { kind, stamp, fields } = body.data;
      return run(reply, () =>
        deps.edit.save(request.params.id, kind, stamp, fields, request.profile!.name),
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    '/edit/albums/:id',
    { preHandler: guard },
    async (request, reply) => {
      if (!ID.test(request.params.id)) return badRequest(reply);
      return run(reply, () => deps.edit.openAlbum(request.params.id));
    },
  );

  app.post<{ Params: { id: string } }>(
    '/edit/albums/:id/songs',
    { preHandler: guard },
    async (request, reply) => {
      const body = BulkBody.safeParse(request.body);
      if (!ID.test(request.params.id) || !body.success) return badRequest(reply);
      return run(reply, () => deps.edit.bulk(request.params.id, body.data, request.profile!.name));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/edit/albums/:id/covers',
    { preHandler: guard },
    async (request, reply) => {
      if (!ID.test(request.params.id)) return badRequest(reply);
      return run(reply, () => deps.edit.covers(request.params.id));
    },
  );

  // A cover upload is the picture as base64: 5 MB of image is about 6.7 MB of text.
  app.post<{ Params: { id: string } }>(
    '/edit/albums/:id/cover',
    { preHandler: guard, bodyLimit: 8 * 1024 * 1024 },
    async (request, reply) => {
      const body = CoverBody.safeParse(request.body);
      if (!ID.test(request.params.id) || !body.success) return badRequest(reply);
      const { stamp, ...input } = body.data;
      return run(reply, () =>
        deps.edit.setCover(request.params.id, stamp, input, request.profile!.name),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    '/edit/undo/:id',
    { preHandler: guard },
    async (request, reply) => {
      if (!UNDO_ID.test(request.params.id)) return reply.code(410).send({ error: 'undo_gone' });
      return run(reply, () => deps.edit.undo(request.params.id, request.profile!.name));
    },
  );
}
