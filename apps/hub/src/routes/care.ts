/**
 * /care (F83), admins only: what the library check found, a scan on demand, and Apply, Undo, Ignore
 * and Show again for each finding, with the log. A member gets 403 on every route.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';

import type { Authenticator } from '../auth/authenticator.js';
import { requireAdmin, requireProfile } from '../auth/plugin.js';
import { CareError } from '../care/service.js';
import type { CareService } from '../care/service.js';

const STATUS: Record<CareError['code'], number> = {
  not_found: 404,
  not_open: 409,
  not_applied: 409,
  not_ignored: 409,
  no_fix: 409,
  stale: 409,
  changed: 409,
  busy: 409,
  not_configured: 503,
};

/** A finding id as core makes them: the kind and eight hex characters. */
const ID = /^[a-z-]{4,40}-[0-9a-f]{8}$/;

export async function careRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; care: CareService; configured: boolean },
): Promise<void> {
  const guard = [requireProfile(deps.authenticator), requireAdmin];

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof CareError)
      return reply.code(STATUS[error.code]).send({ error: error.code });
    throw error;
  };
  const notConfigured = (reply: FastifyReply) =>
    reply.code(503).send({
      error: 'jellyfin_not_configured',
      message: 'Set JELLYFIN_URL and JELLYFIN_API_KEY so the hub can read the library.',
    });

  app.get('/care', { preHandler: guard }, async () => ({
    scan: deps.care.status(),
    findings: deps.care.list(),
  }));

  app.get('/care/summary', { preHandler: guard }, async () => ({
    open: deps.care.openCount(),
    scan: deps.care.status(),
  }));

  app.post('/care/scan', { preHandler: guard }, async (request, reply) => {
    if (!deps.configured) return notConfigured(reply);
    void deps.care.run(request.profile!.name).catch(() => undefined);
    return reply.code(202).send({ scan: deps.care.status() });
  });

  app.get<{ Querystring: { limit?: string } }>(
    '/care/log',
    { preHandler: guard },
    async (request) => {
      const limit = Number(request.query.limit ?? 100);
      return deps.care.log(Number.isFinite(limit) ? limit : 100);
    },
  );

  for (const action of ['apply', 'undo', 'ignore', 'restore'] as const) {
    app.post<{ Params: { id: string } }>(
      `/care/findings/:id/${action}`,
      { preHandler: guard },
      async (request, reply) => {
        const { id } = request.params;
        if (!ID.test(id)) return reply.code(404).send({ error: 'not_found' });
        if ((action === 'apply' || action === 'undo') && !deps.configured)
          return notConfigured(reply);
        try {
          return await deps.care[action](id, request.profile!.name);
        } catch (error) {
          return fail(reply, error);
        }
      },
    );
  }
}
