/**
 * The error log. `POST /log`: the player reports what went wrong (a sample or song that would not
 * play, a failed call, a crash). `GET /log`: the newest rows, the player's and the hub's own, read in
 * the player's Settings.
 */
import type { FastifyInstance } from 'fastify';

import { ClientErrorReport } from '@renaissance/core';

import type { Authenticator } from '../auth/authenticator.js';
import { requireProfile } from '../auth/plugin.js';
import type { ErrorLog } from '../db/errors.js';
import type { Logger } from '../log.js';

export async function logRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; errors: ErrorLog; log: Logger },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.post('/log', { preHandler: guard, bodyLimit: 64 * 1024 }, async (request, reply) => {
    const parsed = ClientErrorReport.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const { entries, page, build, agent } = parsed.data;
    const who = request.profile!.name;
    for (const entry of entries) {
      const detail = {
        ...entry.detail,
        ...(page ? { page } : {}),
        ...(build ? { build } : {}),
        ...(agent ? { agent } : {}),
      };
      deps.errors.add({
        source: 'web',
        level: 'error',
        kind: entry.kind,
        message: entry.message,
        who,
        detail,
        at: entry.at,
      });
      // Also in the container's own log, so `docker logs` shows it next to the hub's lines.
      deps.log.info({ source: 'web', who, kind: entry.kind, detail: entry.detail }, entry.message);
    }
    return reply.code(204).send();
  });

  app.get<{ Querystring: { limit?: string } }>('/log', { preHandler: guard }, async (request) => {
    const limit = Number(request.query.limit ?? 200);
    return deps.errors.list(Number.isFinite(limit) ? limit : 200);
  });
}
