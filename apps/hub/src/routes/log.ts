/**
 * The error log. `POST /log`: the player reports what went wrong (a sample or song that would not
 * play, a failed call, a crash). `GET /log`: the newest rows, the player's and the hub's own, read in
 * the player's Settings. Entries a device chose to share (F71) are also forwarded, scrubbed, when
 * the hub has an error service set; `GET /log/reporting` says whether it has and where.
 */
import type { FastifyInstance } from 'fastify';

import { ClientErrorReport } from '@renaissance/core';

import type { Authenticator } from '../auth/authenticator.js';
import { requireAdmin, requireProfile } from '../auth/plugin.js';
import type { ErrorLog } from '../db/errors.js';
import type { Logger } from '../log.js';
import type { CrashForwarder } from '../report/forward.js';
import type { Breadcrumb } from '../report/scrub.js';

export async function logRoutes(
  app: FastifyInstance,
  deps: { authenticator: Authenticator; errors: ErrorLog; log: Logger; forwarder?: CrashForwarder },
): Promise<void> {
  const guard = requireProfile(deps.authenticator);

  app.post('/log', { preHandler: guard, bodyLimit: 64 * 1024 }, async (request, reply) => {
    const parsed = ClientErrorReport.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    const { entries, page, build, agent } = parsed.data;
    const who = request.profile!.name;
    // Earlier shared problems in the same report ride along as breadcrumbs.
    const crumbs: Breadcrumb[] = [];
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
      // Also a line in the container's own log, without the client's text (rows hold the detail;
      // request bodies are never logged, SECURITY.md).
      deps.log.info({ source: 'web', who, kind: entry.kind }, 'player reported a problem');
      // Only what the device agreed to share when it happened; never `who`.
      if (entry.share && deps.forwarder) {
        deps.forwarder.capture({
          source: 'web',
          level: 'error',
          kind: entry.kind,
          message: entry.message,
          ...(entry.detail ? { detail: entry.detail } : {}),
          at: entry.at,
          playing: entry.share === 'playing',
          ...(page ? { page } : {}),
          ...(build ? { release: build } : {}),
          headers: agent ? { 'user-agent': agent } : {},
          breadcrumbs: [...crumbs],
        });
        crumbs.push({
          timestamp: entry.at,
          category: entry.kind,
          message: entry.message,
          level: 'error',
          ...(entry.detail ? { data: entry.detail } : {}),
        });
      }
    }
    return reply.code(204).send();
  });

  // Any profile: the Settings question says where shared reports go before the person answers.
  app.get('/log/reporting', { preHandler: guard }, async () =>
    deps.forwarder ? { forwarding: true, host: deps.forwarder.host } : { forwarding: false },
  );

  // Admins only: rows name who played what and carry server paths (security review 2026-12-06).
  app.get<{ Querystring: { limit?: string } }>(
    '/log',
    { preHandler: [guard, requireAdmin] },
    async (request) => {
      const limit = Number(request.query.limit ?? 200);
      return deps.errors.list(Number.isFinite(limit) ? limit : 200);
    },
  );
}
